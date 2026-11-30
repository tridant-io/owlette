/** @jest-environment node */

const mockEmitMutation = jest.fn();
const mockDeleteCascade = jest.fn();

jest.mock('@/lib/auditLogClient', () => ({
  emitMutation: (...args: unknown[]) => mockEmitMutation(...args),
}));

jest.mock('@/lib/userDeleteCascade.server', () => ({
  performUserDeleteCascade: (...args: unknown[]) => mockDeleteCascade(...args),
  cancelUserCommandsOnSites: jest.fn(async () => 0),
}));

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

// the resolver has its own suite; here it only matters what createSite does with the answer.
const mockSiteCreation = jest.fn();
const mockPlansEnforced = jest.fn();
const mockTridantConfigured = jest.fn();
jest.mock('@/lib/plan.server', () => ({
  ...jest.requireActual('@/lib/plan.server'),
  siteCreation: (uid: string) => mockSiteCreation(uid),
  plansEnforced: () => mockPlansEnforced(),
  tridantConfigured: () => mockTridantConfigured(),
}));

// the billing hooks of createSite and deleteSite; tridant's side has its own suites.
const mockRegisterSite = jest.fn();
jest.mock('@/lib/planTrial.server', () => ({
  registerSite: (...args: unknown[]) => mockRegisterSite(...args),
}));

// every argument, so a payer sent on a stop before delete shows.
const mockStopSite = jest.fn();
jest.mock('@/lib/tridantBilling.server', () => ({
  stopSite: (...args: unknown[]) => mockStopSite(...args),
}));

const mockRemoveTridantSite = jest.fn();
jest.mock('@/lib/tridantSiteRemoval.server', () => ({
  removeTridantSite: (...args: unknown[]) => mockRemoveTridantSite(...args),
}));

// the images live in Storage; what the helper deletes, and that a failure is only
// logged, is pinned in screenshotStorage.delete.test.ts
const mockDeleteSiteScreenshots = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('@/lib/screenshotStorage.server', () => ({
  deleteScreenshotsBestEffort: (...args: unknown[]) => mockDeleteSiteScreenshots(...args),
}));

// what tridant bills for a site with no billing pointer: none, unless a test says so.
const mockGetSiteEntitlements = jest.fn(async (_siteId: string): Promise<unknown> => ({ ok: true, billing: null }));
jest.mock('@/lib/tridantEntitlements.server', () => ({
  getSiteEntitlements: (siteId: string) => mockGetSiteEntitlements(siteId),
  invalidateSiteEntitlements: jest.fn(),
}));

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    arrayUnion: (...items: unknown[]) => ({ __op: 'arrayUnion', items }),
    arrayRemove: (...items: unknown[]) => ({ __op: 'arrayRemove', items }),
    // deleteSite writes its record to the platform audit sink before the delete,
    // and that row is server-timestamped.
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
  },
}));

import type { Firestore } from 'firebase-admin/firestore';
import logger from '@/lib/logger';
import { setUserRole } from '@/lib/actions/setUserRole.server';
import { assignSiteToUser } from '@/lib/actions/assignSiteToUser.server';
import { removeSiteFromUser } from '@/lib/actions/removeSiteFromUser.server';
import { deleteUser } from '@/lib/actions/deleteUser.server';
import { bootstrapUser } from '@/lib/actions/bootstrapUser.server';
import { createSite } from '@/lib/actions/createSite.server';
import { updateSite } from '@/lib/actions/updateSite.server';
import { deleteSite } from '@/lib/actions/deleteSite.server';

type StoredDoc = Record<string, unknown> | null;

class FakeDb {
  readonly docs = new Map<string, StoredDoc>();

  collection(path: string): FakeCollection {
    return new FakeCollection(this, path);
  }

  /**
   * Collection-group reads for `deleteUser`'s fleet-wide talon lookup. Matches
   * the last path segment, not a prefix, and exposes `ref.parent.parent.id` so
   * callers can recover the owning site.
   */
  collectionGroup(id: string): FakeCollectionGroup {
    return new FakeCollectionGroup(this, id);
  }

  /**
   * Batched multi-document read, as used by `removeSiteFromUser` to check every
   * named site for ownership in one round trip. Real `getAll` preserves argument
   * order and returns a non-existent snapshot for a missing doc rather than
   * omitting it — both are relied on by the caller's `.filter(exists)`.
   */
  async getAll(...refs: FakeDoc[]) {
    return Promise.all(refs.map((ref) => ref.get()));
  }

  /**
   * Recursive delete — the document and EVERY descendant, which is what makes
   * `deleteSite` a cascade. Firestore does not remove subcollections with their
   * parent, so a fake that deleted only the named key would let the cascade tests
   * pass while production leaked every member row and machine under the site.
   */
  async recursiveDelete(ref: FakeDoc) {
    const prefix = `${ref.path}/`;
    for (const key of [...this.docs.keys()]) {
      // null, not a key removal: that is how the rest of this fake models a
      // deleted document, and mixing the two would make assertions inconsistent
      // depending on which delete path happened to run.
      if (key === ref.path || key.startsWith(prefix)) this.docs.set(key, null);
    }
  }

  /**
   * Write batch — the talon store's all-or-nothing reassign, and createSite's
   * site-doc + owner-membership pair.
   *
   * Models the two real-Firestore behaviours a naive sequential apply misses:
   * `update` on a missing doc fails, and a failed commit writes nothing.
   * `FakeDoc.update` keeps its upsert behaviour (existing tests rely on it), so
   * the strictness lives here at the batch boundary.
   */
  batch() {
    const ops: Array<{
      ref: FakeDoc;
      patch: Record<string, unknown>;
      mode: 'set' | 'update' | 'create' | 'delete';
    }> = [];
    return {
      set: (ref: FakeDoc, patch: Record<string, unknown>) =>
        ops.push({ ref, patch, mode: 'set' }),
      update: (ref: FakeDoc, patch: Record<string, unknown>) =>
        ops.push({ ref, patch, mode: 'update' }),
      // create() differs from set(): it FAILS on an existing document. Modelling
      // that is what lets addMember's owner-overwrite refusal be tested at all.
      create: (ref: FakeDoc, patch: Record<string, unknown>) =>
        ops.push({ ref, patch, mode: 'create' }),
      delete: (ref: FakeDoc) => ops.push({ ref, patch: {}, mode: 'delete' }),
      commit: async () => {
        for (const op of ops) {
          if (op.mode === 'update') {
            const snap = await op.ref.get();
            if (!snap.exists) {
              throw new Error(`NOT_FOUND: no document to update: ${op.ref.path}`);
            }
          }
          if (op.mode === 'create') {
            const snap = await op.ref.get();
            if (snap.exists) {
              const err = new Error('Document already exists') as Error & { code: number };
              err.code = 6;
              throw err;
            }
          }
        }
        for (const op of ops) {
          if (op.mode === 'set' || op.mode === 'create') await op.ref.set(op.patch);
          else if (op.mode === 'delete') await op.ref.delete();
          else await op.ref.update(op.patch);
        }
      },
    };
  }

  async runTransaction<T>(
    callback: (tx: {
      get: (ref: FakeDoc | FakeCollection) => Promise<unknown>;
      update: (ref: FakeDoc, patch: Record<string, unknown>) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    return callback({
      get: (ref) => ref.get(),
      update: (ref, patch) => ref.update(patch),
      set: (ref: FakeDoc, patch: Record<string, unknown>) => ref.set(patch),
      delete: (ref: FakeDoc) => ref.delete(),
    } as never);
  }

  seed(path: string, data: Record<string, unknown>): void {
    this.docs.set(path, { ...data });
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

interface FakeQuerySnapshot {
  /** `ref` is present because a real QueryDocumentSnapshot has one, and callers
   *  that batch-delete query results reach for it. Omitting it made a cascade
   *  look untestable when it was the fake that was incomplete. */
  docs: Array<{ id: string; data: () => Record<string, unknown>; ref: FakeDoc }>;
  empty: boolean;
}

/**
 * Minimal collection/query fake: `where` is equality-only, `limit` truncates.
 * Enough for these owner-scoped lookups without a Firestore emulator.
 */
class FakeCollection {
  constructor(
    private readonly db: FakeDb,
    private readonly path: string,
    private readonly filters: Array<[string, unknown]> = [],
    private readonly max: number | null = null,
  ) {}

  doc(id: string): FakeDoc {
    return new FakeDoc(this.db, `${this.path}/${id}`, id);
  }

  where(field: string, op: string, value: unknown): FakeCollection {
    if (op !== '==') throw new Error(`FakeCollection.where: unsupported operator ${op}`);
    return new FakeCollection(this.db, this.path, [...this.filters, [field, value]], this.max);
  }

  limit(n: number): FakeCollection {
    return new FakeCollection(this.db, this.path, this.filters, n);
  }

  /** a field mask changes what a snapshot carries, never which docs match. */
  select(): FakeCollection {
    return this;
  }

  async get(): Promise<FakeQuerySnapshot> {
    const prefix = `${this.path}/`;
    let docs = [...this.db.docs.entries()]
      .filter(([path, data]) => data !== null && path.startsWith(prefix))
      .filter(([path]) => !path.slice(prefix.length).includes('/'))
      .filter(([, data]) =>
        this.filters.every(([field, value]) => (data as Record<string, unknown>)[field] === value),
      )
      .map(([path, data]) => ({
        id: path.slice(prefix.length),
        data: () => ({ ...(data as Record<string, unknown>) }),
        ref: new FakeDoc(this.db, path, path.slice(prefix.length)),
      }));
    if (this.max !== null) docs = docs.slice(0, this.max);
    return { docs, empty: docs.length === 0 };
  }
}

/**
 * Collection-group query fake. Equality only; `orderBy` sorts on the field's
 * string form, matching the talon store's `createdBy == uid, orderBy name`.
 */
class FakeCollectionGroup {
  constructor(
    private readonly db: FakeDb,
    private readonly collectionId: string,
    private readonly filters: Array<[string, unknown]> = [],
    private readonly order: string | null = null,
  ) {}

  where(field: string, op: string, value: unknown): FakeCollectionGroup {
    if (op !== '==') throw new Error(`FakeCollectionGroup.where: unsupported operator ${op}`);
    return new FakeCollectionGroup(
      this.db,
      this.collectionId,
      [...this.filters, [field, value]],
      this.order,
    );
  }

  orderBy(field: string): FakeCollectionGroup {
    return new FakeCollectionGroup(this.db, this.collectionId, this.filters, field);
  }

  async get() {
    const docs = [...this.db.docs.entries()]
      .filter(([, data]) => data !== null)
      .filter(([path]) => {
        const segments = path.split('/');
        return segments.length >= 2 && segments[segments.length - 2] === this.collectionId;
      })
      .filter(([, data]) =>
        this.filters.every(([field, value]) => (data as Record<string, unknown>)[field] === value),
      )
      .map(([path, data]) => {
        const segments = path.split('/');
        const grandparentId =
          segments.length >= 3 ? segments[segments.length - 3] : undefined;
        return {
          id: segments[segments.length - 1],
          data: () => ({ ...(data as Record<string, unknown>) }),
          ref: { parent: { parent: grandparentId ? { id: grandparentId } : null } },
        };
      });

    if (this.order) {
      const field = this.order;
      docs.sort((a, b) => String(a.data()[field] ?? '').localeCompare(String(b.data()[field] ?? '')));
    }
    return { docs, empty: docs.length === 0 };
  }
}

class FakeDoc {
  constructor(
    private readonly db: FakeDb,
    private readonly path: string,
    readonly id: string,
  ) {}

  /** Subcollection, e.g. `sites/{siteId}` → `talons`. */
  collection(name: string): FakeCollection {
    return new FakeCollection(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<{
    exists: boolean;
    data: () => Record<string, unknown> | undefined;
    ref: FakeDoc;
  }> {
    const data = this.db.docs.get(this.path);
    return {
      exists: data !== undefined && data !== null,
      data: () => (data ? { ...data } : undefined),
      // A real DocumentSnapshot carries `ref`, and callers that read then write
      // the surviving subset reach for it. Omitting it made `deleteSite`'s
      // exists-filter look broken when it was the fake that was incomplete.
      ref: this,
    };
  }

  async set(data: Record<string, unknown>): Promise<void> {
    this.db.docs.set(this.path, { ...data });
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const current = this.db.docs.get(this.path);
    const next = current && current !== null ? { ...current } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (isFieldOp(value, 'arrayUnion')) {
        const currentArray = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        for (const item of value.items) {
          if (!currentArray.includes(item)) currentArray.push(item);
        }
        next[key] = currentArray;
      } else if (isFieldOp(value, 'arrayRemove')) {
        const currentArray = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        next[key] = currentArray.filter((item) => !value.items.includes(item));
      } else {
        next[key] = value;
      }
    }
    this.db.docs.set(this.path, next);
  }

  async delete(): Promise<void> {
    this.db.docs.set(this.path, null);
  }
}

function isFieldOp(
  value: unknown,
  op: 'arrayUnion' | 'arrayRemove',
): value is { __op: string; items: unknown[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __op?: unknown }).__op === op &&
    Array.isArray((value as { items?: unknown }).items)
  );
}

const ctx = {
  auditActor: 'user:admin',
  // `deleteUser` needs the caller for the talon store's audit context; other
  // action cores ignore the extra field.
  actor: { type: 'user' as const, userId: 'admin', role: 'superadmin' as const, siteRoles: {} },
  endpoint: '/test',
  method: 'POST',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('setUserRole', () => {
  it('updates a role and emits role-change audit metadata', async () => {
    const db = new FakeDb();
    db.seed('users/admin', { role: 'superadmin' });
    db.seed('users/alice', { role: 'member' });

    const result = await setUserRole(ctx, {
      uid: 'alice',
      role: 'admin',
      db: db.asFirestore(),
    });

    expect(result).toEqual({
      kind: 'updated',
      previousRole: 'member',
      newRole: 'admin',
    });
    expect(db.docs.get('users/alice')?.role).toBe('admin');
    expect(mockEmitMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'user_mutated',
        targetId: 'alice',
        attributes: expect.objectContaining({ from: 'member', to: 'admin' }),
      }),
    );
  });

  it('blocks demotion of the last active superadmin', async () => {
    const db = new FakeDb();
    db.seed('users/admin', { role: 'superadmin' });

    const result = await setUserRole(ctx, {
      uid: 'admin',
      role: 'member',
      db: db.asFirestore(),
    });

    expect(result).toEqual({ kind: 'last_superadmin', activeSuperadmins: 1 });
    expect(db.docs.get('users/admin')?.role).toBe('superadmin');
  });
});

describe('assignSiteToUser', () => {
  it('adds site ids via arrayUnion after validating user and sites', async () => {
    const db = new FakeDb();
    db.seed('users/alice', { sites: ['site-a'] });
    db.seed('sites/site-a', { name: 'a' });
    db.seed('sites/site-b', { name: 'b' });

    const result = await assignSiteToUser(ctx, {
      uid: 'alice',
      siteIds: ['site-a', 'site-b'],
      db: db.asFirestore(),
    });

    expect(result).toEqual({
      kind: 'updated',
      assignedSiteIds: ['site-a', 'site-b'],
    });
    expect(db.docs.get('users/alice')?.sites).toEqual(['site-a', 'site-b']);
  });

  // a superadmin adding anyone, themselves included, shows in each site's own
  // audit log, where its owner reads it, and not only in the platform's (adr 0021)
  it("writes a member_added row to the audit log of each site it adds someone to", async () => {
    const db = new FakeDb();
    db.seed('users/alice', { sites: ['site-a'] });
    db.seed('sites/site-a', { name: 'a' });
    db.seed('sites/site-b', { name: 'b' });
    db.seed('sites/site-a/members/alice', { uid: 'alice', role: 'member', status: 'active' });

    await assignSiteToUser(ctx, { uid: 'alice', siteIds: ['site-a', 'site-b'], db: db.asFirestore() });

    const siteRows = mockEmitMutation.mock.calls
      .map((call) => call[0] as { kind: string; siteId: string; targetId?: string; attributes: Record<string, unknown> })
      .filter((event) => event.kind === 'site_member_mutated');
    // alice was already on site-a: only site-b gains a member
    expect(siteRows).toEqual([
      expect.objectContaining({ siteId: 'site-b', targetId: 'alice', attributes: expect.objectContaining({ verb: 'member_added' }) }),
    ]);
  });

  it('rejects unknown sites without mutating membership', async () => {
    const db = new FakeDb();
    db.seed('users/alice', { sites: [] });
    db.seed('sites/site-a', { name: 'a' });

    const result = await assignSiteToUser(ctx, {
      uid: 'alice',
      siteIds: ['site-a', 'site-z'],
      db: db.asFirestore(),
    });

    expect(result).toEqual({ kind: 'unknown_sites', unknownSites: ['site-z'] });
    expect(db.docs.get('users/alice')?.sites).toEqual([]);
  });
});

describe('removeSiteFromUser', () => {
  it('removes site ids via arrayRemove and reports cancel sweep count', async () => {
    const db = new FakeDb();
    db.seed('users/alice', { sites: ['site-a', 'site-b', 'site-c'] });

    const result = await removeSiteFromUser(ctx, {
      uid: 'alice',
      siteIds: ['site-a', 'site-b'],
      db: db.asFirestore(),
      cancelCommands: jest.fn(async () => 2),
    });

    expect(result).toEqual({
      kind: 'updated',
      removedSiteIds: ['site-a', 'site-b'],
      cancelledCommandCount: 2,
    });
    expect(db.docs.get('users/alice')?.sites).toEqual(['site-c']);
  });
});

describe('deleteUser', () => {
  /** A db holding one soft-deletable author, one successor, and their talons. */
  function talonDb(): FakeDb {
    const db = new FakeDb();
    db.seed('users/bob', { role: 'admin', sites: ['site-a'] });
    // Bob's authority to inherit the talons is his membership on site-a. The
    // global `admin` above grants nothing on a site.
    db.seed('sites/site-a/members/bob', {
      uid: 'bob',
      role: 'admin',
      status: 'active',
      addedAt: new Date(0),
      addedBy: 'system:test',
    });
    db.seed('sites/site-a/talons/t1', {
      name: 'nightly restart',
      enabled: true,
      outputs: [{ type: 'email' }],
      createdBy: 'alice',
    });
    db.seed('sites/site-a/talons/t2', {
      name: 'morning check',
      enabled: true,
      outputs: [{ type: 'email' }],
      createdBy: 'alice',
    });
    return db;
  }

  it('delegates to the user-delete cascade and audits successful deletes', async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: ['site-a'],
      revokedKeyIds: ['key-1'],
    });

    const result = await deleteUser(ctx, {
      uid: 'alice',
      successorUid: 'bob',
      db: new FakeDb().asFirestore(),
    });

    expect(result.kind).toBe('deleted');
    expect(mockDeleteCascade).toHaveBeenCalledWith('alice', {
      successorUid: 'bob',
    });
    expect(mockEmitMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'user_mutated',
        targetId: 'alice',
        attributes: expect.objectContaining({ verb: 'soft_deleted' }),
      }),
    );
  });

  // a transferred site's own audit log names who took it over, as transfer-ownership's does (adr 0021)
  it("writes each transferred site's own audit row, naming the new owner", async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: ['site-a', 'site-b'],
      revokedKeyIds: [],
    });

    await deleteUser(ctx, { uid: 'alice', successorUid: 'bob', db: new FakeDb().asFirestore() });

    for (const siteId of ['site-a', 'site-b']) {
      expect(mockEmitMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'site_member_mutated',
          siteId,
          targetId: 'bob',
          attributes: expect.objectContaining({ verb: 'ownership_transferred', previousOwnerUid: 'alice', newOwnerUid: 'bob' }),
        }),
      );
    }
  });

  it('reports the authored-talon count without touching them by default', async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: [],
      revokedKeyIds: [],
    });
    const db = talonDb();

    const result = await deleteUser(ctx, {
      uid: 'alice',
      successorUid: 'bob',
      db: db.asFirestore(),
    });

    // The count is the warning; without `reassignTalons` nothing moves — an api
    // client that always passed `successorUid` must not suddenly find it
    // rewriting authorship.
    expect(result).toMatchObject({
      kind: 'deleted',
      authoredTalonCount: 2,
      reassignedTalonIds: [],
      talonReassignFailures: [],
    });
    expect(db.docs.get('sites/site-a/talons/t1')?.createdBy).toBe('alice');
    expect(mockEmitMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'user_mutated',
        attributes: expect.objectContaining({
          authoredTalonCount: 2,
          reassignedTalonCount: 0,
        }),
      }),
    );
  });

  it('hands the talons to the successor when asked', async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: [],
      revokedKeyIds: [],
    });
    const db = talonDb();

    const result = await deleteUser(ctx, {
      uid: 'alice',
      successorUid: 'bob',
      reassignTalons: true,
      db: db.asFirestore(),
    });

    expect(result).toMatchObject({
      kind: 'deleted',
      authoredTalonCount: 2,
      talonReassignFailures: [],
    });
    expect((result as { reassignedTalonIds: string[] }).reassignedTalonIds.sort()).toEqual([
      't1',
      't2',
    ]);
    expect(db.docs.get('sites/site-a/talons/t1')?.createdBy).toBe('bob');
    expect(db.docs.get('sites/site-a/talons/t2')?.createdBy).toBe('bob');
  });

  it('records the site when the successor cannot author there, and still deletes', async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: [],
      revokedKeyIds: [],
    });
    const db = talonDb();
    // bob admins site-a only; the site-b talon is out of reach.
    db.seed('sites/site-b/talons/t3', {
      name: 'atrium sweep',
      enabled: true,
      outputs: [{ type: 'email' }],
      createdBy: 'alice',
    });

    const result = await deleteUser(ctx, {
      uid: 'alice',
      successorUid: 'bob',
      reassignTalons: true,
      db: db.asFirestore(),
    });

    // The account is already gone, so a per-site refusal is reported, not
    // thrown — otherwise nobody learns which automations were left behind.
    expect(result).toMatchObject({ kind: 'deleted', authoredTalonCount: 3 });
    const failures = (result as { talonReassignFailures: { siteId: string }[] })
      .talonReassignFailures;
    expect(failures).toHaveLength(1);
    expect(failures[0].siteId).toBe('site-b');
    expect(db.docs.get('sites/site-b/talons/t3')?.createdBy).toBe('alice');
    expect(db.docs.get('sites/site-a/talons/t1')?.createdBy).toBe('bob');
  });

  it('takes the deleted account off every site it still has a member row on, and keeps the others', async () => {
    mockDeleteCascade.mockResolvedValue({
      kind: 'deleted',
      deletedAt: 123,
      transferredSites: ['site-c'],
      revokedKeyIds: [],
    });
    const db = talonDb();
    // the cascade has stamped the account deleted and emptied its sites[]
    db.seed('users/alice', { role: 'member', sites: [], deletedAt: 123 });
    db.seed('sites/site-a', { name: 'a', owner: 'carol' });
    db.seed('sites/site-c', { name: 'c', owner: 'bob' });
    const row = { status: 'active', addedAt: new Date(0), addedBy: 'system:test' };
    db.seed('sites/site-a/members/alice', { ...row, uid: 'alice', role: 'member' });
    // the row a transfer leaves the outgoing owner, as an admin
    db.seed('sites/site-c/members/alice', { ...row, uid: 'alice', role: 'admin' });
    db.seed('sites/site-c/members/bob', { ...row, uid: 'bob', role: 'owner' });

    const result = await deleteUser(ctx, { uid: 'alice', successorUid: 'bob', db: db.asFirestore() });

    expect(result.kind).toBe('deleted');
    expect(db.docs.get('sites/site-a/members/alice')).toBeNull();
    expect(db.docs.get('sites/site-c/members/alice')).toBeNull();
    expect(db.docs.get('sites/site-a/members/bob')).toMatchObject({ uid: 'bob', role: 'admin' });
    expect(db.docs.get('sites/site-c/members/bob')).toMatchObject({ uid: 'bob', role: 'owner' });
  });
});

describe('bootstrapUser', () => {
  it('creates the caller user doc with member defaults', async () => {
    const db = new FakeDb();
    const now = new Date('2026-01-02T03:04:05.000Z');

    const result = await bootstrapUser(ctx, {
      uid: 'uid-1',
      email: 'user@example.com',
      displayName: 'User One',
      timezone: 'America/Los_Angeles',
      db: db.asFirestore(),
      now: () => now,
    });

    expect(result).toEqual({
      kind: 'created',
      uid: 'uid-1',
      email: 'user@example.com',
      displayName: 'User One',
      timezone: 'America/Los_Angeles',
      createdAt: now.getTime(),
    });
    expect(db.docs.get('users/uid-1')).toMatchObject({
      email: 'user@example.com',
      role: 'member',
      mfaEnrolled: false,
      requiresMfaSetup: true,
      // Seeded at creation so a new account is never "legacy", i.e. never needs
      // normalizeMfaFactors to backfill the inventory, and holds no backup codes.
      mfaFactors: { totp: false, passkeys: 0, backupCodes: 0 },
      preferences: {
        temperatureUnit: 'C',
        timezone: 'America/Los_Angeles',
      },
    });
    // The legacy `sites[]` field must NOT be seeded. toMatchObject ignores extra
    // keys, so without this explicit check the assertion above would pass either
    // way — and re-seeding it is precisely what stopped wave 6.1's "field is
    // gone" gate from ever converging.
    expect(db.docs.get('users/uid-1')).not.toHaveProperty('sites');
  });

  it('is idempotent when the user doc already exists', async () => {
    const db = new FakeDb();
    db.seed('users/uid-1', { createdAt: 456, role: 'member' });

    const result = await bootstrapUser(ctx, {
      uid: 'uid-1',
      email: 'user@example.com',
      db: db.asFirestore(),
    });

    expect(result).toEqual({ kind: 'already_exists', createdAt: 456 });
  });

  it('sanitises a spam display name before persisting', async () => {
    const db = new FakeDb();
    const now = new Date('2026-01-02T03:04:05.000Z');

    const result = await bootstrapUser(ctx, {
      uid: 'uid-spam',
      email: 'salavat@example.com',
      displayName: '15K lira bonus kapıda! https://bit.ly/trclicko 🔥 Go',
      db: db.asFirestore(),
      now: () => now,
    });

    expect(result.kind).toBe('created');
    const stored = db.docs.get('users/uid-spam') as { displayName: string };
    expect(stored.displayName).toBe('15K lira bonus kapıda! 🔥 Go');
    expect(stored.displayName).not.toContain('bit.ly');
    expect(stored.displayName).not.toMatch(/https?:/i);
  });
});

const OPEN = { state: 'open', unpaidSite: null };
const LOBBY = { siteId: 'lobby', name: 'Lobby' };
const CHOOSE_PLAN = { state: 'choose_plan', unpaidSite: LOBBY };
const BLOCKED = { state: 'blocked', unpaidSite: LOBBY };

describe('site CRUD actions', () => {
  const CREATE_NOW = new Date('2026-02-03T04:05:06.000Z');

  beforeEach(() => {
    mockSiteCreation.mockResolvedValue(OPEN);
    mockPlansEnforced.mockReturnValue(false);
    mockTridantConfigured.mockReturnValue(false);
    mockRegisterSite.mockResolvedValue(null);
    mockStopSite.mockResolvedValue({ ok: true, endsAt: 1793600000000 });
    mockRemoveTridantSite.mockResolvedValue(undefined);
  });

  /** Run createSite against `db` with the fixed clock and stable inputs. */
  function runCreateSite(db: FakeDb, siteId = 'site-a', onPlan?: boolean) {
    return createSite(ctx, {
      siteId,
      name: '  Main Gallery  ',
      ownerUid: 'owner-1',
      timezone: 'Asia/Tokyo',
      onPlan,
      db: db.asFirestore(),
      now: () => CREATE_NOW,
    });
  }

  it('createSite writes the site document and the creator\'s membership together', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });

    const result = await runCreateSite(db);

    expect(result).toMatchObject({
      kind: 'created',
      siteId: 'site-a',
      name: 'Main Gallery',
      owner: 'owner-1',
      timezone: 'Asia/Tokyo',
    });
    expect(db.docs.get('sites/site-a')).toMatchObject({
      name: 'Main Gallery',
      owner: 'owner-1',
      timezone: 'Asia/Tokyo',
    });
    // Regression: stamping `owner` alone left the site invisible to its creator,
    // because the client list resolves `users/{uid}.sites[]` and never queries
    // by owner. The membership assertion is the point — an owner-only write
    // passes every other assertion here.
    expect(db.docs.get('users/owner-1')?.sites).toEqual(['site-a']);

    // ...and the NEW shape, in the SAME batch. This was written as a helper in
    // wave 2 and never actually called, so site creation kept minting owners
    // with no member document. That makes the wave 3 backfill target MOVE —
    // every site created after it would need repairing again — and leaves
    // wave 4's fallback counter unable to reach the zero wave 6 waits on.
    expect(db.docs.get('sites/site-a/members/owner-1')).toMatchObject({
      uid: 'owner-1',
      role: 'owner',
      status: 'active',
    });
    // the owner pays, so the account asked about is theirs.
    expect(mockSiteCreation).toHaveBeenCalledWith('owner-1');
  });

  it.each([
    ['taken without onPlan', CHOOSE_PLAN, undefined],
    ['beside a further unpaid site, onPlan or not', BLOCKED, true],
  ] as const)('createSite refuses an owner whose free site is %s, and writes nothing', async (_case, creation, onPlan) => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: ['existing-site'] });
    mockSiteCreation.mockResolvedValue(creation);

    const result = await runCreateSite(db, 'site-a', onPlan);

    expect(result).toEqual({ kind: 'plan_limit', siteCreation: creation });
    expect(db.docs.get('sites/site-a')).toBeUndefined();
    expect(db.docs.get('sites/site-a/members/owner-1')).toBeUndefined();
    expect(db.docs.get('users/owner-1')?.sites).toEqual(['existing-site']);
    expect(mockEmitMutation).not.toHaveBeenCalled();
  });

  it('createSite creates a site on its way to a plan once the free site is taken', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: ['lobby'] });
    mockSiteCreation.mockResolvedValue(CHOOSE_PLAN);

    expect(await runCreateSite(db, 'site-a', true)).toMatchObject({ kind: 'created', siteId: 'site-a' });
    // the intent is the request's, not the site's: nothing of it is stored.
    expect(db.docs.get('sites/site-a')).not.toHaveProperty('onPlan');
  });

  it('createSite answers a taken or invalid id before asking about the plan', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });
    db.seed('sites/site-a', { name: 'taken', owner: 'someone-else' });
    mockSiteCreation.mockResolvedValue(BLOCKED);

    expect(await runCreateSite(db)).toEqual({ kind: 'already_exists' });
    expect(await runCreateSite(db, 'Not A Valid Id!')).toMatchObject({ kind: 'invalid_site_id' });
    expect(mockSiteCreation).not.toHaveBeenCalled();
  });

  it('createSite registers the new site with tridant once it exists, when tridant id is configured', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });
    mockPlansEnforced.mockReturnValue(true);
    mockTridantConfigured.mockReturnValue(true);
    let committedAtRegistration = false;
    mockRegisterSite.mockImplementation(async () => {
      committedAtRegistration = Boolean(db.docs.get('sites/site-a'));
      return { ok: true, created: true, moved: false };
    });

    await runCreateSite(db);

    expect(mockRegisterSite).toHaveBeenCalledTimes(1);
    expect(mockRegisterSite).toHaveBeenCalledWith('owner-1', 'site-a', 'Main Gallery');
    expect(committedAtRegistration).toBe(true);
  });

  it('createSite still creates the site when tridant refuses the registration', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });
    mockPlansEnforced.mockReturnValue(true);
    mockTridantConfigured.mockReturnValue(true);
    mockRegisterSite.mockResolvedValue({ ok: false, reason: 'unreachable' });

    expect(await runCreateSite(db)).toMatchObject({ kind: 'created', siteId: 'site-a' });
    expect(db.docs.get('sites/site-a')).toMatchObject({ owner: 'owner-1' });
  });

  it('createSite registers the new site while plans are still switched off, once tridant id is configured', async () => {
    // between the bulk trial start and the switch: the site must be under its owner's trial when plans go on.
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });
    mockTridantConfigured.mockReturnValue(true);

    await runCreateSite(db);

    expect(mockRegisterSite).toHaveBeenCalledWith('owner-1', 'site-a', 'Main Gallery');
  });

  it('createSite registers nothing while tridant id is not configured, or when the site is refused', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });

    await runCreateSite(db);

    mockTridantConfigured.mockReturnValue(true);
    mockSiteCreation.mockResolvedValue(BLOCKED);
    expect(await runCreateSite(db, 'site-b')).toEqual({ kind: 'plan_limit', siteCreation: BLOCKED });

    expect(mockRegisterSite).not.toHaveBeenCalled();
  });

  it('createSite preserves memberships the creator already had', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: ['existing-site'] });

    await runCreateSite(db);

    // arrayUnion, not overwrite — a second site must not drop access to the first.
    expect(db.docs.get('users/owner-1')?.sites).toEqual(['existing-site', 'site-a']);
  });

  it('createSite creates no site when the creator has no user document', async () => {
    const db = new FakeDb();

    await expect(runCreateSite(db)).rejects.toThrow();

    // The batch fails as a unit, so no orphaned site doc survives. The route's
    // assertActiveUser makes this unreachable in prod; the guard is here so a
    // future caller that skips it fails loudly instead of recreating the bug.
    expect(db.docs.get('sites/site-a')).toBeUndefined();
  });

  it('updateSite writes whitelisted fields', async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'old', timezone: 'UTC' });

    const result = await updateSite(ctx, {
      siteId: 'site-a',
      name: '  new name  ',
      timezone: 'Europe/Berlin',
      timeFormat: '24h',
      // The echoed `updated` map is string-or-boolean now; assert the boolean
      // alongside the strings rather than in a separate shape.
      schedulesFollowSiteTime: true,
      db: db.asFirestore(),
    });

    expect(result).toEqual({
      kind: 'updated',
      updated: {
        name: 'new name',
        timezone: 'Europe/Berlin',
        timeFormat: '24h',
        schedulesFollowSiteTime: true,
      },
    });
    expect(db.docs.get('sites/site-a')).toMatchObject({
      name: 'new name',
      timezone: 'Europe/Berlin',
      timeFormat: '24h',
      schedulesFollowSiteTime: true,
    });
  });

  // agents and every clock on the dashboard read the site's timezone, and one no
  // clock knows ran schedules on the wrong clock and broke the schedule editor. an
  // offset is a clock to Intl but not a zone the agent's ZoneInfo can load.
  it.each(['Not/AZone', 'Mars/Base', ' UTC', '+05:00', '-0800'])('updateSite refuses the timezone %p and writes nothing', async (timezone) => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'old', timezone: 'UTC' });

    const result = await updateSite(ctx, {
      siteId: 'site-a',
      name: 'new name',
      timezone,
      db: db.asFirestore(),
    });

    expect(result).toMatchObject({ kind: 'invalid_timezone' });
    expect((result as { reason: string }).reason).toMatch(/^timezone /);
    expect(db.docs.get('sites/site-a')).toMatchObject({ name: 'old', timezone: 'UTC' });
    expect(mockEmitMutation).not.toHaveBeenCalled();
  });

  it('createSite refuses a timezone no clock knows, before creating anything', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });

    const result = await createSite(ctx, {
      siteId: 'site-a',
      name: 'Main Gallery',
      ownerUid: 'owner-1',
      timezone: 'Mars/Base',
      db: db.asFirestore(),
      now: () => CREATE_NOW,
    });

    expect(result).toMatchObject({ kind: 'invalid_timezone' });
    expect(db.docs.get('sites/site-a')).toBeUndefined();
    expect(mockSiteCreation).not.toHaveBeenCalled();
  });

  // the agent's ZoneInfo is case-sensitive, so a zone is stored as Intl spells it; a zone
  // Intl knows under an older name keeps the name it was given, as the zone picker lists it
  it.each([
    ['europe/berlin', 'Europe/Berlin'],
    ['UTC', 'UTC'],
    ['Etc/GMT+5', 'Etc/GMT+5'],
    ['Asia/Kolkata', 'Asia/Kolkata'],
    ['Europe/Kyiv', 'Europe/Kyiv'],
  ])('updateSite and createSite store %p as %p', async (typed, stored) => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });
    db.seed('sites/site-a', { name: 'a', timezone: 'Asia/Tokyo' });

    expect(await updateSite(ctx, { siteId: 'site-a', timezone: typed, db: db.asFirestore() })).toEqual({
      kind: 'updated',
      updated: { timezone: stored },
    });
    expect(
      await createSite(ctx, {
        siteId: 'site-b',
        name: 'b',
        ownerUid: 'owner-1',
        timezone: typed,
        db: db.asFirestore(),
        now: () => CREATE_NOW,
      }),
    ).toMatchObject({ kind: 'created', timezone: stored });
    expect(db.docs.get('sites/site-a')?.timezone).toBe(stored);
    expect(db.docs.get('sites/site-b')?.timezone).toBe(stored);
  });

  it('createSite refuses an offset in place of a zone', async () => {
    const db = new FakeDb();
    db.seed('users/owner-1', { sites: [] });

    const result = await createSite(ctx, {
      siteId: 'site-a',
      name: 'Main Gallery',
      ownerUid: 'owner-1',
      timezone: '+05:00',
      db: db.asFirestore(),
      now: () => CREATE_NOW,
    });

    expect(result).toMatchObject({ kind: 'invalid_timezone' });
    expect(db.docs.get('sites/site-a')).toBeUndefined();
  });

  describe('updateSite registers a renamed site with tridant id', () => {
    const rename = (db: FakeDb, name: string) =>
      updateSite(ctx, { siteId: 'site-a', name, db: db.asFirestore() });

    it('again under its new name, once the rename is written, so invoice lines carry it', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'old', owner: 'owner-1' });
      mockTridantConfigured.mockReturnValue(true);
      let writtenFirst = false;
      mockRegisterSite.mockImplementation(async () => {
        writtenFirst = db.docs.get('sites/site-a')?.name === 'new name';
        return { ok: true, created: false, moved: false };
      });

      expect(await rename(db, '  new name  ')).toMatchObject({ kind: 'updated' });

      expect(mockRegisterSite).toHaveBeenCalledTimes(1);
      expect(mockRegisterSite).toHaveBeenCalledWith('owner-1', 'site-a', 'new name');
      expect(writtenFirst).toBe(true);
    });

    it('still renames when tridant refuses the registration', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'old', owner: 'owner-1' });
      mockTridantConfigured.mockReturnValue(true);
      mockRegisterSite.mockResolvedValue({ ok: false, reason: 'unreachable' });

      expect(await rename(db, 'new name')).toMatchObject({ kind: 'updated' });
      expect(db.docs.get('sites/site-a')).toMatchObject({ name: 'new name' });
    });

    it('not while tridant id is not configured, for an unchanged name, or for other fields', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'old', owner: 'owner-1', timezone: 'UTC' });

      await rename(db, 'new name');
      mockTridantConfigured.mockReturnValue(true);
      await rename(db, 'new name');
      await updateSite(ctx, { siteId: 'site-a', timezone: 'Europe/Berlin', db: db.asFirestore() });

      expect(mockRegisterSite).not.toHaveBeenCalled();
    });

    it('not for an ownerless site', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'old' });
      mockTridantConfigured.mockReturnValue(true);

      await rename(db, 'new name');

      expect(mockRegisterSite).not.toHaveBeenCalled();
    });
  });

  describe('updateSite schedulesFollowSiteTime', () => {
    it('enables site time when the stored timezone already covers it', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', timezone: 'America/Los_Angeles' });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        schedulesFollowSiteTime: true,
        db: db.asFirestore(),
      });

      expect(result).toEqual({
        kind: 'updated',
        updated: { schedulesFollowSiteTime: true },
      });
    });

    // NEGATIVE CONTROL for the guard above: same call, same flag, only the
    // timezone removed. If the guard is ever dropped this is the test that
    // fails, and it fails on the exact condition the guard exists for.
    it('refuses to enable site time on a site with no timezone', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a' });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        schedulesFollowSiteTime: true,
        db: db.asFirestore(),
      });

      expect(result.kind).toBe('invalid_schedule_tz_flag');
      expect(db.docs.get('sites/site-a')).not.toHaveProperty('schedulesFollowSiteTime');
      expect(mockEmitMutation).not.toHaveBeenCalled();
    });

    // a zone stored before the api checked them is no clock the agent can follow
    it.each(['   ', 'Mars/Base', '+05:00'])('refuses to enable site time when the stored timezone is %p', async (timezone) => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', timezone });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        schedulesFollowSiteTime: true,
        db: db.asFirestore(),
      });

      expect(result.kind).toBe('invalid_schedule_tz_flag');
      expect(db.docs.get('sites/site-a')).not.toHaveProperty('schedulesFollowSiteTime');
    });

    it('refuses to enable site time when the same write blanks the timezone', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', timezone: 'America/Los_Angeles' });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        timezone: '',
        schedulesFollowSiteTime: true,
        db: db.asFirestore(),
      });

      // The guard reads the post-write timezone, not the stored one, so a
      // request that clears the timezone cannot smuggle the flag past it.
      expect(result.kind).toBe('invalid_schedule_tz_flag');
      expect(db.docs.get('sites/site-a')).toMatchObject({
        timezone: 'America/Los_Angeles',
      });
    });

    // The escape hatch: a touring site declines, and it owes no timezone to do
    // so. `false` must reach the document — a truthiness check would drop it and
    // leave the site indistinguishable from one that was never asked.
    it('accepts a decline on a site with no timezone at all', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a' });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        schedulesFollowSiteTime: false,
        db: db.asFirestore(),
      });

      expect(result).toEqual({
        kind: 'updated',
        updated: { schedulesFollowSiteTime: false },
      });
      expect(db.docs.get('sites/site-a')).toMatchObject({
        schedulesFollowSiteTime: false,
      });
    });

    it('rejects a non-boolean flag before touching the document', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', timezone: 'America/Los_Angeles' });

      const result = await updateSite(ctx, {
        siteId: 'site-a',
        schedulesFollowSiteTime: 'true' as unknown as boolean,
        db: db.asFirestore(),
      });

      expect(result.kind).toBe('invalid_schedule_tz_flag');
      expect(db.docs.get('sites/site-a')).not.toHaveProperty('schedulesFollowSiteTime');
    });

    it('leaves the stored decision alone when the flag is omitted', async () => {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', timezone: 'UTC', schedulesFollowSiteTime: true });

      await updateSite(ctx, {
        siteId: 'site-a',
        name: 'renamed',
        db: db.asFirestore(),
      });

      expect(db.docs.get('sites/site-a')).toMatchObject({
        name: 'renamed',
        schedulesFollowSiteTime: true,
      });
    });
  });

  describe('createSite schedulesFollowSiteTime', () => {
    it('leaves the field off the document when the caller says nothing', async () => {
      const db = new FakeDb();
      db.seed('users/owner-1', { sites: [] });

      const result = await runCreateSite(db);

      // "Never asked" is a state the document must be able to hold: stamping
      // `false` at creation would silently answer the question for the operator.
      expect(db.docs.get('sites/site-a')).not.toHaveProperty('schedulesFollowSiteTime');
      expect(result).toMatchObject({ schedulesFollowSiteTime: false });
    });

    it('records an explicit opt-in on the new site', async () => {
      const db = new FakeDb();
      db.seed('users/owner-1', { sites: [] });

      const result = await createSite(ctx, {
        siteId: 'site-a',
        name: 'Main Gallery',
        ownerUid: 'owner-1',
        timezone: 'America/Los_Angeles',
        schedulesFollowSiteTime: true,
        db: db.asFirestore(),
        now: () => CREATE_NOW,
      });

      expect(result).toMatchObject({ kind: 'created', schedulesFollowSiteTime: true });
      expect(db.docs.get('sites/site-a')).toMatchObject({
        schedulesFollowSiteTime: true,
      });
    });

    it('records an explicit decline on the new site', async () => {
      const db = new FakeDb();
      db.seed('users/owner-1', { sites: [] });

      const result = await createSite(ctx, {
        siteId: 'site-a',
        name: 'Main Gallery',
        ownerUid: 'owner-1',
        schedulesFollowSiteTime: false,
        db: db.asFirestore(),
        now: () => CREATE_NOW,
      });

      expect(result).toMatchObject({ schedulesFollowSiteTime: false });
      expect(db.docs.get('sites/site-a')).toMatchObject({
        schedulesFollowSiteTime: false,
      });
    });
  });

  it('deleteSite cascades: subcollections, member rows and agent credentials', async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a', owner: 'alice' });
    db.seed('sites/site-a/machines/machine-1', { online: true });
    db.seed('sites/site-a/members/alice', { uid: 'alice', role: 'owner', status: 'active' });
    db.seed('sites/site-a/members/bob', { uid: 'bob', role: 'member', status: 'active' });
    db.seed('users/alice', { sites: ['site-a', 'site-z'] });
    db.seed('users/bob', { sites: ['site-a'] });
    db.seed('agent_refresh_tokens/tok-1', { siteId: 'site-a', machineId: 'machine-1' });
    db.seed('agent_refresh_tokens/tok-other', { siteId: 'site-other' });
    db.seed('fleet_sessions/hash-a', { siteId: 'site-a', machineId: 'machine-1' });
    db.seed('fleet_sessions/hash-other', { siteId: 'site-other', machineId: 'machine-1' });
    db.seed('fleet_calls/cmd_a', { siteId: 'site-a', callerMachineId: 'machine-1', machineId: 'machine-2' });
    db.seed('fleet_calls/cmd_other', { siteId: 'site-other', callerMachineId: 'machine-1', machineId: 'machine-2' });
    db.seed('config/site-a/machines/machine-1', { processes: [{ exe_path: 'C:\\show.exe' }] });
    db.seed('config/site-a/schedule_presets/sched-1', { name: 'weekdays' });
    db.seed('config/site-other/machines/machine-9', { processes: [] });

    const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
    // fleet sessions and call records (ADR 0017) live outside the site document,
    // so the cascade has to name them. only this site's go.
    expect(db.docs.get('fleet_sessions/hash-a')).toBeNull();
    expect(db.docs.get('fleet_sessions/hash-other')).toEqual({ siteId: 'site-other', machineId: 'machine-1' });
    expect(db.docs.get('fleet_calls/cmd_a')).toBeNull();
    expect(db.docs.get('fleet_calls/cmd_other')).toEqual({
      siteId: 'site-other',
      callerMachineId: 'machine-1',
      machineId: 'machine-2',
    });
    expect(db.docs.get('sites/site-a')).toBeNull();
    // process configs and presets live under config/{siteId}, outside the site doc,
    // and are customer data too; another site's are untouched.
    expect(db.docs.get('config/site-a/machines/machine-1')).toBeNull();
    expect(db.docs.get('config/site-a/schedule_presets/sched-1')).toBeNull();
    expect(db.docs.get('config/site-other/machines/machine-9')).toEqual({ processes: [] });
    // Subcollections go with it — Firestore would otherwise leave these orphaned
    // under an id nobody can reach.
    expect(db.docs.get('sites/site-a/machines/machine-1')).toBeNull();
    expect(db.docs.get('sites/site-a/members/alice')).toBeNull();

    // The credential is revoked, and only for THIS site.
    expect(db.docs.get('agent_refresh_tokens/tok-1')).toBeNull();
    expect(db.docs.get('agent_refresh_tokens/tok-other')).toEqual({ siteId: 'site-other' });

    // Every member's legacy pointer is cleared, and their other sites survive.
    // A dead id left here strands `membership_fallback` drift forever.
    expect((db.docs.get('users/alice') as { sites: string[] }).sites).toEqual(['site-z']);
    expect((db.docs.get('users/bob') as { sites: string[] }).sites).toEqual([]);

    // The tombstone still lands, so the slug cannot be re-registered.
    expect(db.docs.get('site_ids/site-a')).toBeTruthy();

    // The cascade makes the site invisible to the chunk GC, which enumerates with
    // listDocuments() and so previously still found a site that had only
    // subcollections left. Without this record the R2 prefix is unreachable forever.
    const orphan = db.docs.get('deleted_sites/site-a') as {
      r2PrefixesToReclaim: string[];
      reclaimed: boolean;
    };
    expect(orphan.r2PrefixesToReclaim).toEqual([
      'project-content/site-a',
      'project-manifests/site-a',
    ]);
    expect(orphan.reclaimed).toBe(false);
  });

  it("deleteSite removes the site's chats, conversations, follow-ups, share links and webhook deliveries, and keeps another site's", async () => {
    // top-level collections keyed by siteId: the site's own recursive delete never reaches them
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a', owner: 'alice' });
    db.seed('chats/chat-a', { siteId: 'site-a', userId: 'alice' });
    db.seed('chats/chat-a/stream/current', { siteId: 'site-a', status: 'complete' });
    db.seed('chats/chat-a/approvalRequests/call-1', { toolName: 'kill_process' });
    db.seed('chats/auto-a', { siteId: 'site-a', source: 'autonomous' });
    db.seed('chats/chat-other', { siteId: 'site-other', userId: 'alice' });
    // the chat api's conversations, with the older messages they spilled
    db.seed('chat_conversations/conv_a', { siteId: 'site-a', ownerUid: 'alice' });
    db.seed('chat_conversations/conv_a/chat_messages/msg_1', { role: 'user', content: 'restart it' });
    db.seed('chat_conversations/conv_other', { siteId: 'site-other', ownerUid: 'alice' });
    db.seed('cortex-followups/fu_a', { siteId: 'site-a', chatId: 'chat-a', userId: 'alice', status: 'scheduled' });
    db.seed('cortex-followups/fu_other', { siteId: 'site-other', chatId: 'chat-other', userId: 'alice', status: 'scheduled' });
    db.seed('chat_shares/shr_a', { siteId: 'site-a', chatId: 'chat-a', createdBy: 'alice' });
    db.seed('chat_shares/shr_bob', { siteId: 'site-a', chatId: 'chat-b', createdBy: 'bob' });
    db.seed('chat_shares/shr_other', { siteId: 'site-other', chatId: 'chat-other', createdBy: 'alice' });
    // more than one page of them
    for (let i = 0; i < 401; i += 1) {
      db.seed(`webhook_deliveries/d${i}__wh-a`, { siteId: 'site-a', subscriptionId: 'wh-a', state: 'pending' });
    }
    db.seed('webhook_deliveries/d0__wh-other', { siteId: 'site-other', subscriptionId: 'wh-other', state: 'pending' });

    await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    const left = [...db.docs.entries()]
      .filter(
        ([path, data]) =>
          data !== null && /^(chats|chat_conversations|cortex-followups|chat_shares|webhook_deliveries)\//.test(path),
      )
      .map(([path]) => path);
    expect(left.sort()).toEqual([
      'chat_conversations/conv_other',
      'chat_shares/shr_other',
      'chats/chat-other',
      'cortex-followups/fu_other',
      'webhook_deliveries/d0__wh-other',
    ]);
  });

  it("deleteSite removes the site's records outside it before the site, so a failure leaves a site to retry on", async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.seed('chats/chat-a', { siteId: 'site-a' });
    db.seed('chat_shares/shr_a', { siteId: 'site-a' });
    db.seed('webhook_deliveries/d1__wh-a', { siteId: 'site-a' });
    const real = db.recursiveDelete.bind(db);
    db.recursiveDelete = async (ref: FakeDoc) => {
      if ((ref as unknown as { path: string }).path === 'chats/chat-a') throw new Error('unavailable');
      return real(ref);
    };

    await expect(deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() })).rejects.toThrow('unavailable');
    expect(db.docs.get('sites/site-a')).toEqual({ name: 'a' });

    db.recursiveDelete = real;
    await expect(deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() })).resolves.toEqual({
      kind: 'deleted',
      siteId: 'site-a',
    });
    expect(db.docs.get('chats/chat-a')).toBeNull();
    expect(db.docs.get('chat_shares/shr_a')).toBeNull();
    expect(db.docs.get('webhook_deliveries/d1__wh-a')).toBeNull();
  });

  it('deleteSite survives a member row whose user document is gone', async () => {
    // A member row can outlive its user: a hard-deleted account, or a site whose
    // declared owner was never a real user. `update()` on a missing document
    // fails the whole batch with NOT_FOUND, which aborted the delete and left the
    // site half-dismantled. Caught by e2e, where site fixtures are owned by a
    // 'someone-else' uid that has no user document.
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a', owner: 'someone-else' });
    db.seed('sites/site-a/members/someone-else', {
      uid: 'someone-else',
      role: 'owner',
      status: 'active',
    });
    db.seed('sites/site-a/members/alice', { uid: 'alice', role: 'member', status: 'active' });
    db.seed('users/alice', { sites: ['site-a'] });

    const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
    expect(db.docs.get('sites/site-a')).toBeNull();
    // The real member is still cleaned up; the phantom one is simply skipped
    // rather than resurrected as a user document.
    expect((db.docs.get('users/alice') as { sites: string[] }).sites).toEqual([]);
    expect(db.docs.get('users/someone-else')).toBeUndefined();
  });

  it('deleteSite revokes agent credentials BEFORE removing the site', async () => {
    // Ordering is the point: a refresh token outlives the site document, so
    // revoking last leaves a window where the site is gone and an agent can still
    // mint access tokens against it.
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.seed('agent_refresh_tokens/tok-1', { siteId: 'site-a' });

    const order: string[] = [];
    const real = db.recursiveDelete.bind(db);
    db.recursiveDelete = async (ref: FakeDoc) => {
      order.push('site-deleted');
      return real(ref);
    };
    const realBatch = db.batch.bind(db);
    db.batch = () => {
      const b = realBatch();
      const commit = b.commit;
      b.commit = async () => {
        order.push('batch-committed');
        return commit();
      };
      return b;
    };

    await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    expect(order[0]).toBe('batch-committed');
    expect(order[order.length - 1]).toBe('site-deleted');
  });

  it("deleteSite deletes the site's stored screenshots last, after the cascade", async () => {
    // a failed cascade leaves the site, and its images, for the retry to find
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    const order: string[] = [];
    mockDeleteSiteScreenshots.mockImplementationOnce(async () => {
      order.push('screenshots-deleted');
    });
    const real = db.recursiveDelete.bind(db);
    db.recursiveDelete = async (ref: FakeDoc) => {
      order.push('cascade');
      return real(ref);
    };

    await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    expect(mockDeleteSiteScreenshots).toHaveBeenCalledTimes(1);
    expect(mockDeleteSiteScreenshots).toHaveBeenCalledWith('site-a', null, 'deleteSite', expect.anything());
    expect(order[order.length - 1]).toBe('screenshots-deleted');
    expect(order).toContain('cascade');
  });

  it('deleteSite deletes no screenshots when the cascade fails', async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.recursiveDelete = async () => {
      throw new Error('cascade down');
    };

    await expect(deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() })).rejects.toThrow('cascade down');
    expect(mockDeleteSiteScreenshots).not.toHaveBeenCalled();
  });

  it('deleteSite cancels every move into or out of the site, before it revokes credentials', async () => {
    // a move left behind points its agent at a site that is gone, and a pending
    // move into the site could mint it a credential after the revoke.
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.seed('agent_refresh_tokens/tok-1', { siteId: 'site-a' });
    db.seed('machine_moves/site-a:m1', { sourceSiteId: 'site-a', targetSiteId: 'site-b', machineId: 'm1' });
    db.seed('machine_moves/site-c:m2', { sourceSiteId: 'site-c', targetSiteId: 'site-a', machineId: 'm2' });
    db.seed('machine_moves/site-c:m3', { sourceSiteId: 'site-c', targetSiteId: 'site-d', machineId: 'm3' });

    const deleted: string[] = [];
    const realBatch = db.batch.bind(db);
    db.batch = () => {
      const b = realBatch();
      const realDelete = b.delete;
      b.delete = (ref: FakeDoc) => {
        deleted.push(ref.id);
        return realDelete(ref);
      };
      return b;
    };

    await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

    expect(db.docs.get('machine_moves/site-a:m1')).toBeNull();
    expect(db.docs.get('machine_moves/site-c:m2')).toBeNull();
    expect(db.docs.get('machine_moves/site-c:m3')).toEqual({
      sourceSiteId: 'site-c',
      targetSiteId: 'site-d',
      machineId: 'm3',
    });
    expect(deleted.indexOf('site-a:m1')).toBeGreaterThanOrEqual(0);
    expect(deleted.indexOf('site-a:m1')).toBeLessThan(deleted.indexOf('tok-1'));
    expect(deleted.indexOf('site-c:m2')).toBeLessThan(deleted.indexOf('tok-1'));
  });

  it.each([
    ['into', 'site-c', 'site-a'],
    ['out of', 'site-a', 'site-c'],
  ] as const)(
    'deleteSite refuses while a machine is switching %s the site, and writes nothing',
    async (direction, sourceSiteId, targetSiteId) => {
      // the agent already holds only the target's tokens: deleting either end strands it
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', owner: 'alice', billing: { tier: 'pro', payerUid: 'alice' } });
      db.seed('sites/site-a/machines/m1', { online: true });
      db.seed('agent_refresh_tokens/tok-1', { siteId: 'site-a' });
      db.seed(`machine_moves/${sourceSiteId}:m1`, {
        moveId: `${sourceSiteId}:m1`,
        sourceSiteId,
        targetSiteId,
        machineId: 'm1',
        status: 'switching',
        requestedBy: 'alice',
        requestedAt: 1,
        expiresAt: 2,
      });
      const before = new Map(db.docs);

      const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

      expect(result).toEqual({ kind: 'move_switching', direction });
      expect(db.docs).toEqual(before);
      expect(mockStopSite).not.toHaveBeenCalled();
      expect(mockRemoveTridantSite).not.toHaveBeenCalled();
      expect(mockEmitMutation).not.toHaveBeenCalled();
    },
  );

  it('deleteSite goes ahead past a switching move between two other sites', async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.seed('machine_moves/site-c:m1', {
      moveId: 'site-c:m1',
      sourceSiteId: 'site-c',
      targetSiteId: 'site-d',
      machineId: 'm1',
      status: 'switching',
      requestedBy: 'alice',
      requestedAt: 1,
      expiresAt: 2,
    });

    await expect(deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() })).resolves.toEqual({
      kind: 'deleted',
      siteId: 'site-a',
    });
    expect(db.docs.get('machine_moves/site-c:m1')).toMatchObject({ status: 'switching' });
  });

  it('deleteSite removes config/{siteId} before the site, so a failure leaves a site to retry on', async () => {
    const db = new FakeDb();
    db.seed('sites/site-a', { name: 'a' });
    db.seed('config/site-a/machines/machine-1', { processes: [] });

    const real = db.recursiveDelete.bind(db);
    let calls = 0;
    db.recursiveDelete = async (ref: FakeDoc) => {
      calls += 1;
      if (calls === 2) throw new Error('unavailable');
      return real(ref);
    };

    await expect(deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() })).rejects.toThrow(
      'unavailable',
    );
    // site-first would leave config behind with no site left to delete it through
    expect(db.docs.get('config/site-a/machines/machine-1')).toBeNull();
    expect(db.docs.get('sites/site-a')).toEqual({ name: 'a' });
  });

  describe('deleteSite billing', () => {
    const POINTER = { tier: 'pro', founders: false, payerUid: 'alice', endsAt: null, updatedAt: 1 };

    function billedSite(): FakeDb {
      const db = new FakeDb();
      db.seed('sites/site-a', { name: 'a', owner: 'alice', billing: POINTER });
      db.seed('agent_refresh_tokens/tok-1', { siteId: 'site-a' });
      return db;
    }

    beforeEach(() => {
      mockPlansEnforced.mockReturnValue(true);
    });

    it('stops billing before anything is destroyed', async () => {
      const db = billedSite();
      let intactAtStop = false;
      mockStopSite.mockImplementation(async () => {
        intactAtStop = Boolean(db.docs.get('agent_refresh_tokens/tok-1')) && Boolean(db.docs.get('sites/site-a'));
        return { ok: true, endsAt: 1793600000000 };
      });

      const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

      expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
      expect(mockStopSite).toHaveBeenCalledTimes(1);
      expect(mockStopSite).toHaveBeenCalledWith('site-a');
      expect(intactAtStop).toBe(true);
    });

    it('removes the site from tridant right after the stop, before anything is destroyed', async () => {
      const db = billedSite();
      let intactAtRemoval = false;
      mockRemoveTridantSite.mockImplementation(async () => {
        intactAtRemoval = Boolean(db.docs.get('agent_refresh_tokens/tok-1')) && Boolean(db.docs.get('sites/site-a'));
      });

      const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

      expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
      expect(mockRemoveTridantSite).toHaveBeenCalledTimes(1);
      expect(mockRemoveTridantSite).toHaveBeenCalledWith('site-a');
      expect(mockStopSite.mock.invocationCallOrder[0]).toBeLessThan(mockRemoveTridantSite.mock.invocationCallOrder[0]);
      expect(intactAtRemoval).toBe(true);
    });

    it('deletes the site when tridant cannot be reached, and logs the stop that did not land', async () => {
      const db = billedSite();
      mockStopSite.mockResolvedValue({ ok: false, reason: 'unreachable' });

      const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

      expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
      expect(db.docs.get('sites/site-a')).toBeNull();
      expect(db.docs.get('agent_refresh_tokens/tok-1')).toBeNull();
      expect(logger.error).toHaveBeenCalledWith(
        '[plan] billing not stopped for a deleted site',
        expect.objectContaining({ data: expect.objectContaining({ siteId: 'site-a', reason: 'unreachable' }) }),
      );
    });

    it('ignores a site tridant does not bill', async () => {
      const db = billedSite();
      mockStopSite.mockResolvedValue({ ok: false, reason: 'rejected', status: 404, code: 'site_not_billed' });

      const result = await deleteSite(ctx, { siteId: 'site-a', db: db.asFirestore() });

      expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('stops nothing for a site with no billing pointer that tridant does not bill', async () => {
      const unbilled = new FakeDb();
      unbilled.seed('sites/site-a', { name: 'a', owner: 'alice' });
      await deleteSite(ctx, { siteId: 'site-a', db: unbilled.asFirestore() });

      expect(mockGetSiteEntitlements).toHaveBeenCalledWith('site-a');
      expect(mockStopSite).not.toHaveBeenCalled();
    });

    // a paid checkout whose return never loaded leaves a billed site with no pointer.
    it('stops a site with no billing pointer that tridant bills', async () => {
      const unrecorded = new FakeDb();
      unrecorded.seed('sites/site-a', { name: 'a', owner: 'alice' });
      mockGetSiteEntitlements.mockResolvedValue({
        ok: true,
        billing: { periodStart: 1, periodEnd: 2, endsAt: null, cancelAtPeriodEnd: false },
      });
      mockStopSite.mockResolvedValue({ ok: true, endsAt: 2 });

      const result = await deleteSite(ctx, { siteId: 'site-a', db: unrecorded.asFirestore() });

      expect(result).toEqual({ kind: 'deleted', siteId: 'site-a' });
      expect(mockStopSite).toHaveBeenCalledWith('site-a');
    });

    it('stops a billed site even while plans are not enforced', async () => {
      mockPlansEnforced.mockReturnValue(false);
      await deleteSite(ctx, { siteId: 'site-a', db: billedSite().asFirestore() });

      expect(mockStopSite).toHaveBeenCalledWith('site-a');
    });
  });
});
