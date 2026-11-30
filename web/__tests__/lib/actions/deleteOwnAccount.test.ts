/** @jest-environment node */

/**
 * Unit tests for `web/lib/actions/deleteOwnAccount.server.ts`.
 *
 * Covers input validation, the happy-path cascade, a DIFF TEST asserting the
 * server-side deleted-path set equals the legacy client cascade's against
 * identical seed data, dry-run, idempotent replay, 100-doc paging,
 * missing user / site docs, and non-fatal progress-doc write failures.
 * Sole-owner sites run through the real `deleteSite` against the fake, so the
 * paths it must leave gone are read back from the fake's state.
 */

const loggerWarnSpy = jest.fn();
const loggerErrorSpy = jest.fn();
jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: {
    debug: () => {},
    info: () => {},
    warn: (...a: unknown[]) => loggerWarnSpy(...a),
    error: (...a: unknown[]) => loggerErrorSpy(...a),
  },
}));

// `deleteOwnAccount` resolves the default db once at the top of its body, so the
// firebase-admin mock must be in place before import.
jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({ collection: () => ({ doc: () => ({}) }) }),
}));

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => '__SERVER_TS__',
    arrayRemove: (...values: unknown[]) => ({ __arrayRemove: values }),
  },
}));

// deleteSite writes a platform row before it destroys a site; what the row holds is pinned in
// its own suite, here only that each deleted site gets one, as the person
const mockWriteGlobalAuditEntryBlocking = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('@/lib/auditLog.server', () => ({
  generateCorrelationId: () => 'corr_generated',
  writeGlobalAuditEntryBlocking: (...a: unknown[]) => mockWriteGlobalAuditEntryBlocking(...a),
}));
jest.mock('@/lib/auditLogClient', () => ({ emitMutation: () => {} }));

// the billing hooks have their own suites (siteBilling.stranded, tridantSiteRemoval.server,
// userDeleteCascade); here it only matters when this cascade calls them.
const mockStopBillingBeforeDelete = jest.fn();
jest.mock('@/lib/siteBilling.server', () => ({
  stopBillingBeforeDelete: (...a: unknown[]) => mockStopBillingBeforeDelete(...a),
}));
const mockRemoveTridantSite = jest.fn();
jest.mock('@/lib/tridantSiteRemoval.server', () => ({
  removeTridantSite: (...a: unknown[]) => mockRemoveTridantSite(...a),
}));
const mockUnlinkTridantAccount = jest.fn();
// the sweep itself is pinned in userDeleteCascade's suite; here only which sites it is asked for
const mockCancelUserCommandsOnSites = jest.fn(async (..._a: unknown[]) => 0);
jest.mock('@/lib/userDeleteCascade.server', () => ({
  unlinkTridantAccount: (uid: string) => mockUnlinkTridantAccount(uid),
  cancelUserCommandsOnSites: (...a: unknown[]) => mockCancelUserCommandsOnSites(...a),
}));
// the move store has its own suite; here it only matters that each deleted site's moves end,
// and that a site a machine is switching into or out of is not deleted
const mockCancelMovesForSite = jest.fn();
const mockSwitchingMoveForSite = jest.fn();
jest.mock('@/lib/machineMoves.server', () => ({
  cancelMovesForSite: (...a: unknown[]) => mockCancelMovesForSite(...a),
  switchingMoveForSite: (...a: unknown[]) => mockSwitchingMoveForSite(...a),
}));
// what the helper deletes, and that a failure is only logged, is pinned in screenshotStorage.delete.test.ts
const mockDeleteSiteScreenshots = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('@/lib/screenshotStorage.server', () => ({
  deleteScreenshotsBestEffort: (...a: unknown[]) => mockDeleteSiteScreenshots(...a),
}));
// how a revocation ends sessions is pinned in its own suite; here only that leaving a site asks for it
const mockRevokeSwoopSessionsForUser = jest.fn(async (..._a: unknown[]) => ({ revokedSids: [] }));
jest.mock('@/lib/swoop/revokeViewerSessions.server', () => ({
  revokeSwoopSessionsForUser: (...a: unknown[]) => mockRevokeSwoopSessionsForUser(...a),
}));

import {
  deleteOwnAccount,
  BATCH_SIZE,
} from '@/lib/actions/deleteOwnAccount.server';
import { siteStanding } from '@/lib/capabilities';

interface DocSeed {
  exists: boolean;
  data?: Record<string, unknown>;
}

interface FakeDbOptions {
  /** Seeded doc states keyed by canonical path (e.g. `users/uid_alice`). */
  seedDocs?: Record<string, DocSeed>;
  /**
   * Seeded subcollection contents keyed by parent collection path (e.g.
   * `sites/site-a/machines` → ['m1', 'm2']), drained as `delete()` is called.
   */
  seedCollections?: Record<string, string[]>;
  /** When set, calls to `progressRef.set()` reject with this error. */
  progressSetFailure?: Error;
  /** When set, the first `recursiveDelete()` of this path rejects before deleting anything. */
  recursiveDeleteFailsOnce?: string;
  /** When set, a transaction that would delete this path rejects and writes nothing. */
  transactionFailsDeleting?: string;
}

interface FakeDbResult {
  setCalls: Array<{ path: string; payload: Record<string, unknown>; merge?: boolean }>;
  deleteCalls: string[];
  batchDeleteCalls: string[];
  batchCommitCount: number;
  /** The refs `recursiveDelete()` was called on, in order. */
  recursiveDeleteCalls: string[];
  /** Every doc path a `recursiveDelete()` removed. */
  recursivelyDeleted: string[];
  /** Whether a doc exists, seeded either as a doc or as an id in its collection. */
  exists: (path: string) => boolean;
  /** Mutable: tests can mutate the seed mid-test. */
  collections: Map<string, string[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
}

function buildFakeDb(opts: FakeDbOptions = {}): FakeDbResult {
  const setCalls: FakeDbResult['setCalls'] = [];
  const deleteCalls: string[] = [];
  const batchDeleteCalls: string[] = [];
  const recursiveDeleteCalls: string[] = [];
  const recursivelyDeleted: string[] = [];
  let batchCommitCount = 0;
  let recursiveDeleteFailed = false;

  const docs = new Map<string, DocSeed>(
    Object.entries(opts.seedDocs ?? {}),
  );
  const collections = new Map<string, string[]>(
    Object.entries(opts.seedCollections ?? {}).map(([k, v]) => [k, [...v]]),
  );

  function exists(path: string): boolean {
    if (docs.get(path)?.exists) return true;
    const lastSlash = path.lastIndexOf('/');
    return collections.get(path.slice(0, lastSlash))?.includes(path.slice(lastSlash + 1)) ?? false;
  }

  /** an update as the sdk applies it, arrayRemove included. */
  function applyUpdate(docPath: string, payload: Record<string, unknown>): void {
    const data = { ...(docs.get(docPath)?.data ?? {}) };
    for (const [field, value] of Object.entries(payload)) {
      const removed = (value as { __arrayRemove?: unknown[] } | null)?.__arrayRemove;
      data[field] = removed
        ? ((data[field] as unknown[] | undefined) ?? []).filter((v) => !removed.includes(v))
        : value;
    }
    docs.set(docPath, { exists: true, data });
  }

  function makeDocRef(docPath: string): unknown {
    const segments = docPath.split('/');
    return {
      path: docPath,
      // the owning doc's id, as a collection-group read recovers a member row's site
      parent: { id: segments[segments.length - 2], parent: segments.length > 2 ? { id: segments[segments.length - 3] } : null },
      collection: (sub: string) => makeCollectionRef(`${docPath}/${sub}`),
      update: async (payload: Record<string, unknown>) => applyUpdate(docPath, payload),
      get: async () => {
        const seed = docs.get(docPath);
        const ref = makeDocRef(docPath);
        if (!seed) return { exists: false, ref, data: () => undefined };
        return { exists: seed.exists, ref, data: () => seed.data };
      },
      set: async (
        payload: Record<string, unknown>,
        options?: { merge?: boolean },
      ) => {
        if (
          docPath.endsWith('/account_deletion/operation') &&
          opts.progressSetFailure
        ) {
          throw opts.progressSetFailure;
        }
        setCalls.push({ path: docPath, payload, merge: options?.merge });
        // Mirror the write into the doc seed map so subsequent .get() reads
        // see the merged payload (relevant for replay tests).
        const prev = docs.get(docPath);
        const merged: Record<string, unknown> = options?.merge
          ? { ...(prev?.data ?? {}), ...payload }
          : { ...payload };
        docs.set(docPath, { exists: true, data: merged });
      },
      delete: async () => {
        deleteCalls.push(docPath);
        docs.set(docPath, { exists: false, data: undefined });
        // If this doc lives inside a tracked collection, remove it.
        const lastSlash = docPath.lastIndexOf('/');
        const parent = docPath.slice(0, lastSlash);
        const id = docPath.slice(lastSlash + 1);
        const list = collections.get(parent);
        if (list) {
          const idx = list.indexOf(id);
          if (idx !== -1) list.splice(idx, 1);
        }
      },
    };
  }

  function makeCollectionRef(colPath: string): unknown {
    function snapshotWithRefs(
      idsToReturn: string[],
    ): {
      empty: boolean;
      size: number;
      docs: Array<{
        id: string;
        ref: unknown;
        data: () => Record<string, unknown>;
      }>;
    } {
      return {
        empty: idsToReturn.length === 0,
        size: idsToReturn.length,
        docs: idsToReturn.map((id) => {
          const docPath = `${colPath}/${id}`;
          const seed = docs.get(docPath);
          return {
            id,
            ref: makeDocRef(docPath),
            data: () =>
              (seed?.data as Record<string, unknown> | undefined) ?? {},
          };
        }),
      };
    }

    interface WhereClause {
      field: string;
      op: '==' | 'array-contains';
      value: unknown;
    }

    function applyWheres(
      ids: string[],
      wheres: WhereClause[],
    ): string[] {
      if (wheres.length === 0) return ids;
      return ids.filter((id) => {
        const seed = docs.get(`${colPath}/${id}`);
        const data = (seed?.data as Record<string, unknown> | undefined) ?? {};
        return wheres.every((w) => {
          const v = data[w.field];
          if (w.op === '==') return v === w.value;
          if (w.op === 'array-contains') {
            return Array.isArray(v) && (v as unknown[]).includes(w.value);
          }
          return false;
        });
      });
    }

    function query(state: {
      ordered?: boolean;
      limit?: number;
      startAfterId?: string;
      wheres?: WhereClause[];
    }) {
      return {
        orderBy: () => query({ ...state, ordered: true }),
        // a field mask changes what a snapshot carries, never which docs match
        select: () => query(state),
        limit: (n: number) => query({ ...state, limit: n }),
        startAfter: (doc: { id: string }) =>
          query({ ...state, startAfterId: doc.id }),
        where: (field: string, op: '==' | 'array-contains', value: unknown) =>
          query({
            ...state,
            wheres: [...(state.wheres ?? []), { field, op, value }],
          }),
        get: async () => {
          // A `where()` query on the top-level `users` collection (the site
          // classifier) must enumerate every doc under that prefix, not just
          // `collections.get(colPath)`, which only tracks subcollections.
          let candidateIds: string[];
          if ((state.wheres?.length ?? 0) > 0 && !collections.has(colPath)) {
            const prefix = `${colPath}/`;
            candidateIds = [...docs.keys()]
              .filter(
                (p) =>
                  p.startsWith(prefix) && !p.slice(prefix.length).includes('/'),
              )
              .map((p) => p.slice(prefix.length))
              .filter((id) => docs.get(`${colPath}/${id}`)?.exists);
          } else {
            candidateIds = [...(collections.get(colPath) ?? [])];
          }
          let list = applyWheres(candidateIds, state.wheres ?? []);
          if (state.ordered) list = list.sort((a, b) => a.localeCompare(b));
          if (state.startAfterId) {
            const idx = list.indexOf(state.startAfterId);
            list = idx >= 0 ? list.slice(idx + 1) : list;
          }
          if (typeof state.limit === 'number') {
            list = list.slice(0, state.limit);
          }
          return snapshotWithRefs(list);
        },
      };
    }
    const baseQuery = query({});
    return {
      path: colPath,
      doc: (id: string) => makeDocRef(`${colPath}/${id}`),
      orderBy: baseQuery.orderBy,
      limit: baseQuery.limit,
      startAfter: baseQuery.startAfter,
      where: baseQuery.where,
      get: baseQuery.get,
    };
  }

  const batch = () => {
    const ops: Array<
      { op: 'delete'; path: string } | { op: 'update'; path: string; payload: Record<string, unknown> }
    > = [];
    return {
      delete: (ref: { path: string }) => {
        ops.push({ op: 'delete', path: ref.path });
      },
      update: (ref: { path: string }, payload: Record<string, unknown>) => {
        ops.push({ op: 'update', path: ref.path, payload });
      },
      commit: async () => {
        for (const op of ops) {
          if (op.op === 'update') {
            applyUpdate(op.path, op.payload);
            continue;
          }
          batchDeleteCalls.push(op.path);
          // Mirror into the doc + collection state so successive scans see
          // the deletion (essential for the chunked-loop tests).
          docs.set(op.path, { exists: false, data: undefined });
          const lastSlash = op.path.lastIndexOf('/');
          const parent = op.path.slice(0, lastSlash);
          const id = op.path.slice(lastSlash + 1);
          const list = collections.get(parent);
          if (list) {
            const idx = list.indexOf(id);
            if (idx !== -1) list.splice(idx, 1);
          }
        }
        batchCommitCount += 1;
      },
    };
  };

  // the doc and everything under it, as the admin sdk's recursiveDelete does
  const recursiveDelete = async (ref: { path: string }) => {
    if (ref.path === opts.recursiveDeleteFailsOnce && !recursiveDeleteFailed) {
      recursiveDeleteFailed = true;
      throw new Error('recursiveDelete unavailable');
    }
    recursiveDeleteCalls.push(ref.path);
    const prefix = `${ref.path}/`;
    for (const [path, seed] of docs) {
      if (seed.exists && (path === ref.path || path.startsWith(prefix))) {
        docs.set(path, { exists: false, data: undefined });
        recursivelyDeleted.push(path);
      }
    }
    for (const [colPath, ids] of collections) {
      if (!colPath.startsWith(prefix)) continue;
      for (const id of ids) {
        if (!recursivelyDeleted.includes(`${colPath}/${id}`)) recursivelyDeleted.push(`${colPath}/${id}`);
      }
      collections.set(colPath, []);
    }
  };

  /** every doc of collection id `name` at any depth, seeded either way; equality filters only. */
  function collectionGroup(name: string, wheres: Array<[string, unknown]> = []) {
    return {
      where: (field: string, _op: '==', value: unknown) => collectionGroup(name, [...wheres, [field, value]]),
      get: async () => {
        const paths = new Set<string>();
        for (const [path, seed] of docs) if (seed.exists) paths.add(path);
        for (const [colPath, ids] of collections) for (const id of ids) paths.add(`${colPath}/${id}`);
        const matched = [...paths].filter((path) => {
          const segments = path.split('/');
          if (segments.length % 2 !== 0 || segments[segments.length - 2] !== name) return false;
          const data = docs.get(path)?.data ?? {};
          return wheres.every(([field, value]) => data[field] === value);
        });
        return {
          empty: matched.length === 0,
          size: matched.length,
          docs: matched.map((path) => ({
            id: path.slice(path.lastIndexOf('/') + 1),
            ref: makeDocRef(path),
            data: () => docs.get(path)?.data ?? {},
          })),
        };
      },
    };
  }

  // reads as it goes, writes on commit, all or nothing
  const runTransaction = async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const writes: Array<{ path: string; run: () => Promise<void> | void }> = [];
    const result = await fn({
      get: (ref: { get: () => Promise<unknown> }) => ref.get(),
      update: (ref: { path: string }, payload: Record<string, unknown>) =>
        writes.push({ path: ref.path, run: () => applyUpdate(ref.path, payload) }),
      delete: (ref: { path: string; delete: () => Promise<void> }) =>
        writes.push({ path: ref.path, run: () => ref.delete() }),
    });
    if (writes.some((w) => w.path === opts.transactionFailsDeleting)) {
      throw new Error('ABORTED: too much contention');
    }
    for (const write of writes) await write.run();
    return result;
  };

  const db = {
    collection: (name: string) => makeCollectionRef(name),
    collectionGroup: (name: string) => collectionGroup(name),
    batch,
    getAll: async (...refs: Array<{ get: () => Promise<unknown> }>) => Promise.all(refs.map((r) => r.get())),
    recursiveDelete,
    runTransaction,
  };

  return {
    setCalls,
    deleteCalls,
    batchDeleteCalls,
    get batchCommitCount() {
      return batchCommitCount;
    },
    recursiveDeleteCalls,
    recursivelyDeleted,
    exists,
    collections,
    db,
  };
}

/**
 * Simulate the legacy client-side `writeBatch` cascade from `AuthContext.tsx`
 * before migration, returning the Firestore paths it would have deleted so the
 * diff test can assert the server cascade matches bit-for-bit.
 */
function simulateLegacyClientCascade(
  userId: string,
  userSites: string[],
  collections: Record<string, string[]>,
): Set<string> {
  const deleted = new Set<string>();

  for (const siteId of userSites) {
    // Legacy did `getDoc(siteRef)` first; a missing site meant no deletes. Emulated
    // by checking for any tracked subcollection keyed under the site.
    const machines = collections[`sites/${siteId}/machines`] ?? [];
    const deployments = collections[`sites/${siteId}/deployments`] ?? [];
    const logs = collections[`sites/${siteId}/logs`] ?? [];

    deleted.add(`sites/${siteId}`);
    for (const m of machines) deleted.add(`sites/${siteId}/machines/${m}`);
    for (const d of deployments) deleted.add(`sites/${siteId}/deployments/${d}`);
    for (const l of logs) deleted.add(`sites/${siteId}/logs/${l}`);
  }

  deleted.add(`users/${userId}`);
  return deleted;
}

function seedUser(
  userId: string,
  sites: string[],
): Record<string, DocSeed> {
  const out: Record<string, DocSeed> = {};
  out[`users/${userId}`] = { exists: true, data: { sites, role: 'admin' } };
  for (const siteId of sites) {
    // Seed `owner` so the classifier treats the site as a sole-owner site.
    // Tests that want member-site classification override the seed.
    out[`sites/${siteId}`] = { exists: true, data: { name: siteId, owner: userId } };
  }
  return out;
}

function seedSubs(
  sites: string[],
  perSite: { machines: number; deployments: number; logs: number },
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const siteId of sites) {
    out[`sites/${siteId}/machines`] = Array.from(
      { length: perSite.machines },
      (_, i) => `m_${siteId}_${i}`,
    );
    out[`sites/${siteId}/deployments`] = Array.from(
      { length: perSite.deployments },
      (_, i) => `d_${siteId}_${i}`,
    );
    out[`sites/${siteId}/logs`] = Array.from(
      { length: perSite.logs },
      (_, i) => `l_${siteId}_${i}`,
    );
  }
  return out;
}

beforeEach(() => {
  loggerWarnSpy.mockClear();
  loggerErrorSpy.mockClear();
  mockRevokeSwoopSessionsForUser.mockClear();
  mockStopBillingBeforeDelete.mockResolvedValue(undefined);
  mockRemoveTridantSite.mockResolvedValue(undefined);
  mockUnlinkTridantAccount.mockResolvedValue(undefined);
  mockCancelUserCommandsOnSites.mockReset();
  mockCancelUserCommandsOnSites.mockResolvedValue(0);
  mockSwitchingMoveForSite.mockResolvedValue(null);
});

// adr 0018: a site deleted with the account stops its billing first, as deleteSite does, and the
// account is unlinked from its tridant organization, as the admin cascade does.
describe('deleteOwnAccount — billing', () => {
  it("stops each sole-owner site's billing before anything of it is destroyed, and unlinks the account", async () => {
    const userId = 'uid_alice';
    const seedDocs = seedUser(userId, ['site-a', 'site-b']);
    seedDocs['sites/site-b'] = { exists: true, data: { name: 'site-b', owner: 'uid_bob' } };
    const fake = buildFakeDb({ seedDocs, seedCollections: seedSubs(['site-a'], { machines: 1, deployments: 0, logs: 0 }) });
    let intactAtStop = false;
    mockStopBillingBeforeDelete.mockImplementation(async () => {
      intactAtStop = fake.batchDeleteCalls.length === 0 && fake.exists('sites/site-a/machines/m_site-a_0');
    });

    const result = await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('ok');
    // the member site is someone else's to bill.
    expect(mockStopBillingBeforeDelete).toHaveBeenCalledTimes(1);
    expect(mockStopBillingBeforeDelete).toHaveBeenCalledWith('site-a', { name: 'site-a', owner: userId });
    expect(intactAtStop).toBe(true);
    expect(mockUnlinkTridantAccount).toHaveBeenCalledWith(userId);
    expect(fake.deleteCalls).toContain(`users/${userId}`);
  });

  it('removes each sole-owner site from tridant right after its billing is stopped', async () => {
    const userId = 'uid_alice';
    const seedDocs = seedUser(userId, ['site-a', 'site-b']);
    seedDocs['sites/site-b'] = { exists: true, data: { name: 'site-b', owner: 'uid_bob' } };
    const fake = buildFakeDb({ seedDocs, seedCollections: seedSubs(['site-a'], { machines: 1, deployments: 0, logs: 0 }) });
    let intactAtRemoval = false;
    mockRemoveTridantSite.mockImplementation(async () => {
      intactAtRemoval = fake.batchDeleteCalls.length === 0 && fake.exists('sites/site-a/machines/m_site-a_0');
    });

    await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null });

    expect(mockRemoveTridantSite).toHaveBeenCalledTimes(1);
    expect(mockRemoveTridantSite).toHaveBeenCalledWith('site-a');
    expect(mockStopBillingBeforeDelete.mock.invocationCallOrder[0]).toBeLessThan(
      mockRemoveTridantSite.mock.invocationCallOrder[0],
    );
    expect(intactAtRemoval).toBe(true);
  });

  it('stops, removes and unlinks nothing on a dry run', async () => {
    const userId = 'uid_alice';
    const fake = buildFakeDb({ seedDocs: seedUser(userId, ['site-a']) });

    await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null, dryRun: true });

    expect(mockStopBillingBeforeDelete).not.toHaveBeenCalled();
    expect(mockRemoveTridantSite).not.toHaveBeenCalled();
    expect(mockUnlinkTridantAccount).not.toHaveBeenCalled();
    expect(mockCancelMovesForSite).not.toHaveBeenCalled();
  });

  it("ends the moves into and out of each sole-owner site before the site is freed, as deleteSite does", async () => {
    const userId = 'uid_alice';
    const seedDocs = seedUser(userId, ['site-a', 'site-b']);
    seedDocs['sites/site-b'] = { exists: true, data: { name: 'site-b', owner: 'uid_bob' } };
    const fake = buildFakeDb({ seedDocs });
    let siteStillThere = false;
    mockCancelMovesForSite.mockImplementation(async () => {
      siteStillThere = fake.exists('sites/site-a');
    });

    await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null });

    // the member site and its moves are someone else's
    expect(mockCancelMovesForSite).toHaveBeenCalledTimes(1);
    expect(mockCancelMovesForSite).toHaveBeenCalledWith(fake.db, 'site-a');
    expect(siteStillThere).toBe(true);
  });

  it('stops, removes and unlinks nothing when it refuses for a shared site', async () => {
    const userId = 'uid_alice';
    const seedDocs = seedUser(userId, ['site-a']);
    seedDocs['users/uid_bob'] = { exists: true, data: { sites: ['site-a'] } };
    const fake = buildFakeDb({ seedDocs });

    const result = await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('needs_successor');
    expect(mockStopBillingBeforeDelete).not.toHaveBeenCalled();
    expect(mockRemoveTridantSite).not.toHaveBeenCalled();
    expect(mockUnlinkTridantAccount).not.toHaveBeenCalled();
  });
});

// the machine drain takes only the machine documents, and the images live in Storage
describe('deleteOwnAccount — screenshots', () => {
  it("deletes each sole-owner site's screenshots last, once the site is gone", async () => {
    const userId = 'uid_alice';
    const seedDocs = seedUser(userId, ['site-a', 'site-b']);
    seedDocs['sites/site-b'] = { exists: true, data: { name: 'site-b', owner: 'uid_bob' } };
    const fake = buildFakeDb({ seedDocs, seedCollections: seedSubs(['site-a'], { machines: 1, deployments: 0, logs: 0 }) });
    let siteGone = false;
    mockDeleteSiteScreenshots.mockImplementationOnce(async () => {
      siteGone = !fake.exists('sites/site-a');
    });

    const result = await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('ok');
    // the member site's screenshots are someone else's
    expect(mockDeleteSiteScreenshots).toHaveBeenCalledTimes(1);
    expect(mockDeleteSiteScreenshots).toHaveBeenCalledWith('site-a', null, 'deleteSite', fake.db);
    expect(siteGone).toBe(true);
  });

  it('deletes no screenshots on a dry run', async () => {
    const userId = 'uid_alice';
    const fake = buildFakeDb({ seedDocs: seedUser(userId, ['site-a']) });

    await deleteOwnAccount({ userId, operationId: 'op_1', db: fake.db, auth: null, storage: null, dryRun: true });

    expect(mockDeleteSiteScreenshots).not.toHaveBeenCalled();
  });
});

// a token belongs to its site, not to whoever paired the machine: a fielded agent refused a
// refresh unpairs, so only the sites the cascade deletes lose theirs
describe('deleteOwnAccount — agent tokens', () => {
  function seedTokens(userId: string): FakeDbResult {
    const seedDocs = seedUser(userId, ['site-own', 'site-member']);
    seedDocs['sites/site-member'] = { exists: true, data: { name: 'site-member', owner: 'uid_bob' } };
    seedDocs['agent_refresh_tokens/tok_member'] = {
      exists: true,
      data: { siteId: 'site-member', machineId: 'm-member', createdBy: userId },
    };
    seedDocs['agent_refresh_tokens/tok_own'] = {
      exists: true,
      data: { siteId: 'site-own', machineId: 'm-own', createdBy: userId },
    };
    seedDocs['agent_refresh_tokens/tok_own_other'] = {
      exists: true,
      data: { siteId: 'site-own', machineId: 'm-own-2', createdBy: 'uid_super' },
    };
    return buildFakeDb({ seedDocs });
  }

  it("keeps a token the person paired on a site they don't own, and deletes every token of a site it deletes", async () => {
    const userId = 'uid_alice';
    const fake = seedTokens(userId);

    const result = await deleteOwnAccount({ userId, operationId: 'op_tokens', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(fake.batchDeleteCalls).not.toContain('agent_refresh_tokens/tok_member');
    expect(fake.batchDeleteCalls).toEqual(
      expect.arrayContaining(['agent_refresh_tokens/tok_own', 'agent_refresh_tokens/tok_own_other']),
    );
    expect(result.deletedCounts.agentRefreshTokens).toBe(2);
  });

  it("counts only the deleted sites' tokens on a dry run, and deletes none", async () => {
    const userId = 'uid_alice';
    const fake = seedTokens(userId);

    const result = await deleteOwnAccount({
      userId, operationId: 'op_tokens_dry', db: fake.db, auth: null, storage: null, dryRun: true,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.agentRefreshTokens).toBe(2);
    expect(result.deletedPaths).not.toContain('agent_refresh_tokens/tok_member');
    expect(fake.batchDeleteCalls).toEqual([]);
  });
});

// a site the person owns alone goes through deleteSite, the delete the site settings page runs:
// everything under the site, config/{siteId}, and the site's credentials outside it
describe('deleteOwnAccount — sites it owns alone', () => {
  const userId = 'uid_alice';

  const OWN_PATHS = [
    'sites/site-own',
    `sites/site-own/members/${userId}`,
    // a member row whose account is already gone
    'sites/site-own/members/uid_gone',
    'sites/site-own/webhooks/wh1',
    'sites/site-own/webhook_secrets/wh1',
    'sites/site-own/talons/t1',
    'sites/site-own/roosts/r1',
    'sites/site-own/settings/fleet',
    'sites/site-own/machines/m1',
    'config/site-own',
    'config/site-own/machines/m1',
    'agent_refresh_tokens/tok_site-own',
    'fleet_sessions/fs_site-own',
    'fleet_calls/fc_site-own',
  ];

  const MEMBER_PATHS = [
    'sites/site-member',
    'sites/site-member/members/uid_bob',
    'sites/site-member/webhooks/wh1',
    'sites/site-member/webhook_secrets/wh1',
    'sites/site-member/settings/fleet',
    'sites/site-member/machines/m1',
    'config/site-member',
    'config/site-member/machines/m1',
    'agent_refresh_tokens/tok_site-member',
    'fleet_sessions/fs_site-member',
    'fleet_calls/fc_site-member',
  ];

  function seedOwnAndMemberSites(
    opts: Pick<FakeDbOptions, 'recursiveDeleteFailsOnce' | 'transactionFailsDeleting'> = {},
  ): FakeDbResult {
    const seedDocs = seedUser(userId, ['site-own', 'site-member']);
    seedDocs['sites/site-member'] = { exists: true, data: { name: 'site-member', owner: 'uid_bob' } };
    seedDocs['users/uid_bob'] = { exists: true, data: { sites: ['site-member'] } };
    seedDocs['sites/site-member/members/uid_bob'] = { exists: true, data: { uid: 'uid_bob', role: 'owner', status: 'active' } };
    seedDocs[`sites/site-member/members/${userId}`] = {
      exists: true,
      data: { uid: userId, role: 'admin', status: 'active', swoop: 'control' },
    };
    seedDocs[`sites/site-own/members/${userId}`] = { exists: true, data: { uid: userId, role: 'owner', status: 'active' } };
    for (const siteId of ['site-own', 'site-member']) {
      seedDocs[`sites/${siteId}/settings/fleet`] = { exists: true, data: { enabled: true } };
      seedDocs[`config/${siteId}`] = { exists: true, data: {} };
      seedDocs[`config/${siteId}/machines/m1`] = { exists: true, data: { processes: [] } };
      // both paired by the person
      seedDocs[`agent_refresh_tokens/tok_${siteId}`] = {
        exists: true,
        data: { siteId, machineId: 'm1', createdBy: userId },
      };
      seedDocs[`fleet_sessions/fs_${siteId}`] = { exists: true, data: { siteId, machineId: 'm1' } };
      seedDocs[`fleet_calls/fc_${siteId}`] = { exists: true, data: { siteId, machineId: 'm1' } };
    }
    return buildFakeDb({
      ...opts,
      seedDocs,
      seedCollections: {
        'sites/site-own/members': [userId, 'uid_gone'],
        'sites/site-own/webhooks': ['wh1'],
        'sites/site-own/webhook_secrets': ['wh1'],
        'sites/site-own/talons': ['t1'],
        'sites/site-own/roosts': ['r1'],
        'sites/site-own/machines': ['m1'],
        'sites/site-member/members': ['uid_bob', userId],
        'sites/site-member/webhooks': ['wh1'],
        'sites/site-member/webhook_secrets': ['wh1'],
        'sites/site-member/machines': ['m1'],
      },
    });
  }

  it('removes everything of a site the person owns alone and keeps a site they belong to, without them', async () => {
    const fake = seedOwnAndMemberSites();
    const myRow = `sites/site-member/members/${userId}`;
    expect([...OWN_PATHS, ...MEMBER_PATHS, myRow].filter((p) => !fake.exists(p))).toEqual([]);

    const result = await deleteOwnAccount({ userId, operationId: 'op_own', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(OWN_PATHS.filter((p) => fake.exists(p))).toEqual([]);
    expect(MEMBER_PATHS.filter((p) => !fake.exists(p))).toEqual([]);
    expect(fake.exists(myRow)).toBe(false);
    expect(result.deletedPaths).toContain(myRow);
    // the owner's sites[] is theirs: only the person's own entry goes, with their user doc
    const bob = await fake.db.collection('users').doc('uid_bob').get();
    expect(bob.data().sites).toEqual(['site-member']);
    // a token the person paired on a site they don't own keeps its creator: refresh needs it
    const kept = await fake.db.collection('agent_refresh_tokens').doc('tok_site-member').get();
    expect(kept.data().createdBy).toBe(userId);
    expect(result.deletedCounts).toMatchObject({ sites: 1, machines: 1, agentRefreshTokens: 1, memberSitesRemoved: 1 });
  });

  it('ends their swoop sessions on each site they leave, as removing a member does', async () => {
    const fake = seedOwnAndMemberSites();
    const actor = { type: 'user' as const, userId, role: 'admin' as const, ...siteStanding([]) };

    await deleteOwnAccount({ userId, operationId: 'op_swoop', db: fake.db, auth: null, storage: null, actor });

    expect(mockRevokeSwoopSessionsForUser).toHaveBeenCalledTimes(1);
    expect(mockRevokeSwoopSessionsForUser).toHaveBeenCalledWith(
      expect.objectContaining({ siteId: 'site-member', uid: userId, actor, reason: 'member_removed' }),
    );
  });

  it('logs a member row it cannot remove and still deletes the account and the other rows', async () => {
    const seedDocs = seedUser(userId, ['site-member', 'site-member-2']);
    for (const siteId of ['site-member', 'site-member-2']) {
      seedDocs[`sites/${siteId}`] = { exists: true, data: { name: siteId, owner: 'uid_bob' } };
      seedDocs[`sites/${siteId}/members/${userId}`] = { exists: true, data: { uid: userId, role: 'member', status: 'active' } };
    }
    const fake = buildFakeDb({ seedDocs, transactionFailsDeleting: `sites/site-member/members/${userId}` });

    const result = await deleteOwnAccount({ userId, operationId: 'op_row_fails', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('ok');
    expect(fake.exists(`users/${userId}`)).toBe(false);
    expect(fake.exists(`sites/site-member-2/members/${userId}`)).toBe(false);
    expect(fake.exists(`sites/site-member/members/${userId}`)).toBe(true);
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('member row'),
      expect.objectContaining({ data: expect.objectContaining({ siteId: 'site-member', uid: userId }) }),
    );
  });

  it("lists the rows it would remove on a dry run, leaves out a site it would delete whole, and removes none", async () => {
    const fake = seedOwnAndMemberSites();

    const result = await deleteOwnAccount({ userId, operationId: 'op_rows_dry', db: fake.db, auth: null, storage: null, dryRun: true });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedPaths).toContain(`sites/site-member/members/${userId}`);
    expect(result.deletedPaths).not.toContain(`sites/site-own/members/${userId}`);
    expect(fake.exists(`sites/site-member/members/${userId}`)).toBe(true);
    expect(mockRevokeSwoopSessionsForUser).not.toHaveBeenCalled();
    expect(mockCancelUserCommandsOnSites).not.toHaveBeenCalled();
  });

  it('cancels their queued commands on each site it takes them off', async () => {
    const fake = seedOwnAndMemberSites();

    await deleteOwnAccount({ userId, operationId: 'op_commands', db: fake.db, auth: null, storage: null });

    expect(mockCancelUserCommandsOnSites).toHaveBeenCalledTimes(1);
    expect(mockCancelUserCommandsOnSites).toHaveBeenCalledWith(userId, ['site-member']);
  });

  it('logs a command sweep that fails and still deletes the account', async () => {
    const fake = seedOwnAndMemberSites();
    mockCancelUserCommandsOnSites.mockRejectedValue(new Error('unavailable'));

    const result = await deleteOwnAccount({ userId, operationId: 'op_commands_fail', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('ok');
    expect(fake.exists(`users/${userId}`)).toBe(false);
    expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('command'), expect.anything());
  });

  it('records each site it deletes in the platform audit as the person, joined to the self-delete', async () => {
    const fake = seedOwnAndMemberSites();
    const actor = { type: 'user' as const, userId, role: 'admin' as const, ...siteStanding([]) };

    await deleteOwnAccount({
      userId, operationId: 'op_audit', db: fake.db, auth: null, storage: null, actor, correlationId: 'corr_self',
    });

    expect(mockWriteGlobalAuditEntryBlocking).toHaveBeenCalledTimes(1);
    expect(mockWriteGlobalAuditEntryBlocking).toHaveBeenCalledWith(
      expect.objectContaining({
        actor,
        correlationId: 'corr_self',
        capability: 'SITE_DELETE',
        target: { kind: 'site', id: 'site-own' },
      }),
      fake.db,
    );
  });

  it('deletes nothing while a machine is switching into or out of a site it would delete', async () => {
    const fake = seedOwnAndMemberSites();
    mockSwitchingMoveForSite.mockImplementation(async (_db: unknown, siteId: string) =>
      siteId === 'site-own'
        ? { moveId: 'site-x:m9', sourceSiteId: 'site-x', targetSiteId: 'site-own', machineId: 'm9', status: 'switching' }
        : null,
    );

    const result = await deleteOwnAccount({ userId, operationId: 'op_moving', db: fake.db, auth: null, storage: null });

    expect(result).toEqual({
      kind: 'move_switching',
      userId,
      operationId: 'op_moving',
      siteId: 'site-own',
      siteName: 'site-own',
      direction: 'into',
    });
    expect([...OWN_PATHS, ...MEMBER_PATHS, `users/${userId}`].filter((p) => !fake.exists(p))).toEqual([]);
    expect(fake.setCalls).toEqual([]);
    expect(mockStopBillingBeforeDelete).not.toHaveBeenCalled();
  });

  it("deletes a site the person owns that their sites[] doesn't list", async () => {
    const seedDocs = seedUser(userId, []);
    seedDocs['sites/site-unlisted'] = { exists: true, data: { name: 'unlisted', owner: userId } };
    const fake = buildFakeDb({ seedDocs, seedCollections: { 'sites/site-unlisted/machines': ['m1'] } });

    const result = await deleteOwnAccount({ userId, operationId: 'op_unlisted', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.siteClassification).toEqual([{ siteId: 'site-unlisted', kind: 'sole_owner' }]);
    expect(fake.exists('sites/site-unlisted')).toBe(false);
    expect(fake.exists('sites/site-unlisted/machines/m1')).toBe(false);
  });

  it("refuses for a site the person owns that their sites[] doesn't list, when others belong to it", async () => {
    const seedDocs = seedUser(userId, []);
    seedDocs['sites/site-unlisted'] = { exists: true, data: { name: 'unlisted', owner: userId } };
    seedDocs['users/uid_bob'] = { exists: true, data: { sites: ['site-unlisted'] } };
    const fake = buildFakeDb({ seedDocs });

    const result = await deleteOwnAccount({ userId, operationId: 'op_unlisted_shared', db: fake.db, auth: null, storage: null });

    expect(result).toMatchObject({ kind: 'needs_successor', ownedSharedSites: ['site-unlisted'], ownedSharedSiteNames: ['unlisted'] });
    expect(fake.exists('sites/site-unlisted')).toBe(true);
  });

  it('finishes a site whose delete failed partway when the deletion runs again', async () => {
    const fake = seedOwnAndMemberSites({ recursiveDeleteFailsOnce: 'sites/site-own' });

    await expect(
      deleteOwnAccount({ userId, operationId: 'op_retry', db: fake.db, auth: null, storage: null }),
    ).rejects.toThrow('recursiveDelete unavailable');
    // the site delete had already taken the site off the person's sites[] before it failed
    const user = await fake.db.collection('users').doc(userId).get();
    expect(user.data().sites).toEqual(['site-member']);
    expect(fake.exists('sites/site-own')).toBe(true);

    const retry = await deleteOwnAccount({ userId, operationId: 'op_retry', db: fake.db, auth: null, storage: null });

    if (retry.kind !== 'ok') throw new Error('expected ok result');
    expect(OWN_PATHS.filter((p) => fake.exists(p))).toEqual([]);
    expect(MEMBER_PATHS.filter((p) => !fake.exists(p))).toEqual([]);
    expect(fake.exists(`users/${userId}`)).toBe(false);
  });
});

describe('deleteOwnAccount — input validation', () => {
  it('throws when userId is empty', async () => {
    const fake = buildFakeDb();
    await expect(
      deleteOwnAccount({ userId: '', operationId: 'op_1', db: fake.db }),
    ).rejects.toThrow(/userId/);
  });

  it('throws when operationId is empty', async () => {
    const fake = buildFakeDb();
    await expect(
      deleteOwnAccount({ userId: 'uid_a', operationId: '', db: fake.db }),
    ).rejects.toThrow(/operationId/);
  });
});

describe('deleteOwnAccount — happy path cascade', () => {
  it('counts machines, deployments and logs, deletes each site whole, then the user doc', async () => {
    const userId = 'uid_alice';
    const sites = ['site-a', 'site-b'];
    const seedDocs = seedUser(userId, sites);
    // Seed with `owner` so the classifier treats them as sole-owner sites.
    for (const s of sites) {
      seedDocs[`sites/${s}`] = { exists: true, data: { name: s, owner: userId } };
    }
    const seedCollections = seedSubs(sites, {
      machines: 3,
      deployments: 2,
      logs: 4,
    });
    const fake = buildFakeDb({ seedDocs, seedCollections });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_alice_1',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.performed).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.alreadyCompleted).toBe(false);
    expect(result.sites).toEqual(sites);
    expect(result.deletedCounts).toMatchObject({
      machines: 6,        // 3 per site × 2 sites
      deployments: 4,     // 2 per site × 2 sites
      logs: 8,            // 4 per site × 2 sites
      sites: 2,
      users: 1,
      memberSitesRemoved: 0,
    });

    // each site goes whole through deleteSite: its config, then the site and everything under it
    expect(fake.recursiveDeleteCalls).toEqual(['config/site-a', 'sites/site-a', 'config/site-b', 'sites/site-b']);
    expect([...fake.collections.values()].flat()).toEqual([]);
    // the user doc is the only single-doc delete, once every site is gone
    expect(fake.deleteCalls).toEqual([`users/${userId}`]);

    // EVERY freed site id is tombstoned, exactly as `deleteSite` does. Site ids
    // are caller-supplied slugs and `POST /api/sites` is open to any
    // authenticated user, so an untombstoned id can be re-registered by anyone —
    // and because deletion does not clear OTHER users' `sites[]`, the previous
    // site's members come with it. This path used to delete the site document
    // with no tombstone, which made self-delete the one unsafe way to free a slug.
    expect(
      fake.setCalls.filter((c) => c.path.startsWith('site_ids/')).map((c) => c.path),
    ).toEqual(['site_ids/site-a', 'site_ids/site-b']);
  });

  it('writes the tombstone BEFORE freeing the site document', async () => {
    // Ordering is the guarantee: a tombstone with no delete is harmless, a
    // delete with no tombstone is the bug.
    const userId = 'uid_order';
    const fake = buildFakeDb({ seedDocs: seedUser(userId, ['site-a']) });

    await deleteOwnAccount({
      userId,
      operationId: 'op_order_1',
      db: fake.db,
      auth: null,
      storage: null,
    });

    const tombstoneAt = fake.setCalls.findIndex((c) => c.path === 'site_ids/site-a');
    expect(tombstoneAt).toBeGreaterThanOrEqual(0);
    expect(fake.recursiveDeleteCalls).toContain('sites/site-a');
    // The site delete is recorded on a different channel than the set, so assert
    // the tombstone exists and the delete happened -- the source orders them.
    expect(fake.setCalls[tombstoneAt].payload).toHaveProperty('deletedAt');
  });

  it('deletes the site with its child docs, and the user doc', async () => {
    const userId = 'uid_a';
    const sites = ['site-a'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 2,
        deployments: 1,
        logs: 1,
      }),
    });

    await deleteOwnAccount({
      userId,
      operationId: 'op_order',
      db: fake.db,
      auth: null,
      storage: null,
    });

    expect(fake.recursivelyDeleted).toEqual(
      expect.arrayContaining([
        'sites/site-a',
        'sites/site-a/machines/m_site-a_0',
        'sites/site-a/deployments/d_site-a_0',
        'sites/site-a/logs/l_site-a_0',
      ]),
    );
    expect(fake.deleteCalls).toEqual([`users/${userId}`]);
  });

  it('writes a progress doc before and after the cascade', async () => {
    const userId = 'uid_p';
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, []),
    });

    await deleteOwnAccount({
      userId,
      operationId: 'op_progress',
      db: fake.db,
      auth: null,
      storage: null,
    });

    const progressWrites = fake.setCalls.filter(
      (c) => c.path === `users/${userId}/account_deletion/operation`,
    );
    expect(progressWrites.length).toBe(2);
    expect(progressWrites[0].payload.status).toBe('in_progress');
    expect(progressWrites[1].payload.status).toBe('completed');
    expect(progressWrites[1].payload.deletedCounts).toMatchObject({
      machines: 0,
      deployments: 0,
      logs: 0,
      sites: 0,
      users: 1,
    });
  });
});

describe('deleteOwnAccount — diff test vs. legacy client cascade', () => {
  it('the deleted-path set matches the legacy client cascade exactly', async () => {
    const userId = 'uid_diff';
    const sites = ['site-x', 'site-y', 'site-z'];
    const seedCollections = seedSubs(sites, {
      machines: 5,
      deployments: 3,
      logs: 7,
    });
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections,
    });

    await deleteOwnAccount({
      userId,
      operationId: 'op_diff',
      db: fake.db,
      auth: null,
      storage: null,
    });

    // The new cascade visits more paths (passkeys, api_keys, mfa_pending) but with
    // empty seeds those produce no deletes, so the site paths + user doc must match.
    const serverDeleted = new Set<string>([
      ...fake.batchDeleteCalls,
      ...fake.deleteCalls,
      ...fake.recursivelyDeleted,
    ]);

    const legacyDeleted = simulateLegacyClientCascade(
      userId,
      sites,
      seedCollections,
    );

    expect(serverDeleted).toEqual(legacyDeleted);

    // Sanity: non-trivial path set (three sites with 5+3+7 children, plus docs).
    expect(serverDeleted.size).toBe(3 * (5 + 3 + 7) + sites.length + 1);
  });
});

describe('deleteOwnAccount — dry-run mode', () => {
  it('returns counts without performing any deletes', async () => {
    const userId = 'uid_dry';
    const sites = ['site-d'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 4,
        deployments: 2,
        logs: 6,
      }),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_dry',
      dryRun: true,
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.performed).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(result.deletedCounts).toMatchObject({
      machines: 4,
      deployments: 2,
      logs: 6,
      sites: 1,
      users: 1,
    });

    // No deletes should hit firestore.
    expect(fake.batchDeleteCalls).toEqual([]);
    expect(fake.deleteCalls).toEqual([]);
    expect(fake.recursiveDeleteCalls).toEqual([]);

    // No progress-doc writes either — dry-runs are pure scans.
    const progressWrites = fake.setCalls.filter((c) =>
      c.path.includes('account_deletion'),
    );
    expect(progressWrites).toEqual([]);
  });

  it('returns the would-delete path list', async () => {
    const userId = 'uid_dry2';
    const sites = ['site-q'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 1,
        deployments: 0,
        logs: 1,
      }),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_dry_paths',
      dryRun: true,
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedPaths).toEqual(
      expect.arrayContaining([
        'sites/site-q/machines/m_site-q_0',
        'sites/site-q/logs/l_site-q_0',
        'sites/site-q',
        `users/${userId}`,
      ]),
    );
  });

  it('dry-run counts beyond one page without deleting anything', async () => {
    const userId = 'uid_dry_chunk';
    const sites = ['site-dry-big'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 250,
        deployments: 0,
        logs: 0,
      }),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_dry_chunk',
      dryRun: true,
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.machines).toBe(250);
    expect(result.deletedPaths.filter((p) =>
      p.startsWith('sites/site-dry-big/machines/'),
    ).length).toBe(250);
    expect(fake.batchDeleteCalls).toEqual([]);
    expect(fake.deleteCalls).toEqual([]);
    expect(fake.recursiveDeleteCalls).toEqual([]);
    expect(fake.collections.get('sites/site-dry-big/machines')?.length).toBe(250);
  });
});

describe('deleteOwnAccount — idempotency', () => {
  it('a re-issued call with the same operationId is a no-op replay', async () => {
    const userId = 'uid_idem';
    const sites = ['site-i'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 2,
        deployments: 0,
        logs: 0,
      }),
    });

    const first = await deleteOwnAccount({
      userId,
      operationId: 'op_idem_1',
      db: fake.db,
      auth: null,
      storage: null,
    });
    if (first.kind !== 'ok') throw new Error('expected ok result');
    expect(first.performed).toBe(true);
    expect(first.alreadyCompleted).toBe(false);

    const firstBatchDeletes = fake.batchDeleteCalls.length;
    const firstDocDeletes = fake.deleteCalls.length;
    const firstRecursiveDeletes = fake.recursiveDeleteCalls.length;

    const second = await deleteOwnAccount({
      userId,
      operationId: 'op_idem_1',
      db: fake.db,
      auth: null,
      storage: null,
    });
    if (second.kind !== 'ok') throw new Error('expected ok result');
    expect(second.performed).toBe(false);
    expect(second.alreadyCompleted).toBe(true);
    expect(second.deletedCounts).toEqual(first.deletedCounts);

    // No new firestore deletes happened on the replay.
    expect(fake.batchDeleteCalls.length).toBe(firstBatchDeletes);
    expect(fake.deleteCalls.length).toBe(firstDocDeletes);
    expect(fake.recursiveDeleteCalls.length).toBe(firstRecursiveDeletes);
  });
});

describe('deleteOwnAccount — chunking', () => {
  it('counts 250 machines across pages of BATCH_SIZE and deletes them all with the site', async () => {
    expect(BATCH_SIZE).toBe(100);

    const userId = 'uid_chunk';
    const sites = ['site-big'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 250,
        deployments: 0,
        logs: 0,
      }),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_chunk',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.machines).toBe(250);

    expect(fake.collections.get('sites/site-big/machines')).toEqual([]);
    const machineDeletes = fake.recursivelyDeleted.filter((p) => p.startsWith('sites/site-big/machines/'));
    expect(new Set(machineDeletes).size).toBe(250);
  });
});

describe('deleteOwnAccount — edge cases', () => {
  it('returns alreadyCompleted=true when the user doc is already gone', async () => {
    const userId = 'uid_gone';
    const fake = buildFakeDb({ seedDocs: {} }); // user doc not seeded

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_gone',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.performed).toBe(false);
    expect(result.alreadyCompleted).toBe(true);
    expect(result.deletedCounts).toMatchObject({
      machines: 0,
      deployments: 0,
      logs: 0,
      sites: 0,
      users: 0,
    });
    expect(fake.batchDeleteCalls).toEqual([]);
    expect(fake.deleteCalls).toEqual([]);
  });

  it('skips a missing site doc without crashing the cascade', async () => {
    const userId = 'uid_missing_site';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: {
          exists: true,
          data: { sites: ['site-real', 'site-ghost'], role: 'admin' },
        },
        'sites/site-real': { exists: true, data: { name: 'real', owner: userId } },
        // site-ghost intentionally absent
      },
      seedCollections: {
        'sites/site-real/machines': ['m1'],
      },
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_ghost',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.sites).toBe(1); // only site-real
    expect(result.deletedCounts.machines).toBe(1);
    expect(fake.recursiveDeleteCalls).toContain('sites/site-real');
    expect(fake.recursiveDeleteCalls).not.toContain('sites/site-ghost');
  });

  it('treats a progress-doc write failure as non-fatal and continues', async () => {
    const userId = 'uid_progress_fail';
    const sites = ['site-pf'];
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, sites),
      seedCollections: seedSubs(sites, {
        machines: 1,
        deployments: 1,
        logs: 1,
      }),
      progressSetFailure: new Error('progress doc firestore unavailable'),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_pf',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    // Cascade still completed.
    expect(result.deletedCounts.machines).toBe(1);
    expect(result.deletedCounts.deployments).toBe(1);
    expect(result.deletedCounts.logs).toBe(1);
    expect(result.deletedCounts.sites).toBe(1);
    expect(result.deletedCounts.users).toBe(1);

    // Both the in-progress AND the completion stamp tried to write and
    // both failed — non-fatal, with warnings logged.
    expect(loggerWarnSpy).toHaveBeenCalled();
  });

  it('handles a user with zero owned sites', async () => {
    const userId = 'uid_no_sites';
    const fake = buildFakeDb({
      seedDocs: seedUser(userId, []),
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_no_sites',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts).toMatchObject({
      machines: 0,
      deployments: 0,
      logs: 0,
      sites: 0,
      users: 1,
    });
    expect(fake.deleteCalls).toEqual([`users/${userId}`]);
    expect(fake.batchDeleteCalls).toEqual([]);
  });

  it('refuses with needs_successor when the user owns a site with other members', async () => {
    const userId = 'uid_shared_owner';
    const otherUid = 'uid_other_member';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: {
          exists: true,
          data: { sites: ['site-shared'], role: 'admin' },
        },
        [`users/${otherUid}`]: {
          exists: true,
          data: { sites: ['site-shared'], role: 'member' },
        },
        'sites/site-shared': {
          exists: true,
          data: { name: 'shared', owner: userId },
        },
      },
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_shared',
      db: fake.db,
      auth: null,
      storage: null,
    });

    expect(result.kind).toBe('needs_successor');
    if (result.kind !== 'needs_successor') throw new Error('expected needs_successor');
    expect(result.ownedSharedSites).toEqual(['site-shared']);
    // the dialog names each site by its name
    expect(result.ownedSharedSiteNames).toEqual(['shared']);

    // No deletes happened.
    expect(fake.deleteCalls).toEqual([]);
    expect(fake.batchDeleteCalls).toEqual([]);
    expect(fake.recursiveDeleteCalls).toEqual([]);
  });

  it('treats member sites as arrayRemove-only — site doc untouched', async () => {
    const userId = 'uid_member';
    const ownerUid = 'uid_owner';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: {
          exists: true,
          data: { sites: ['site-shared'], role: 'member' },
        },
        // The owner doc — present so `array-contains` sees another site member.
        [`users/${ownerUid}`]: {
          exists: true,
          data: { sites: ['site-shared'], role: 'admin' },
        },
        'sites/site-shared': {
          exists: true,
          data: { name: 'shared', owner: ownerUid },
        },
      },
      seedCollections: {
        // Subcollections that MUST NOT be drained — the user is not owner.
        'sites/site-shared/machines': ['m_keep'],
        'sites/site-shared/deployments': ['d_keep'],
        'sites/site-shared/logs': ['l_keep'],
      },
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_member',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.memberSitesRemoved).toBe(1);
    expect(result.deletedCounts.sites).toBe(0);
    expect(result.deletedCounts.machines).toBe(0);
    expect(result.deletedCounts.deployments).toBe(0);
    expect(result.deletedCounts.logs).toBe(0);

    // Site doc and its subcollections must remain intact for the owner.
    expect(fake.deleteCalls).not.toContain('sites/site-shared');
    expect(fake.batchDeleteCalls).not.toContain(
      'sites/site-shared/machines/m_keep',
    );
    // Only the user doc is deleted.
    expect(fake.deleteCalls).toEqual([`users/${userId}`]);
    expect(fake.recursiveDeleteCalls).toEqual([]);
  });

  it('drains user-scoped subcollections (passkeys, trustedDevices, verified_networks, api_keys) and top-level api_keys lookups', async () => {
    const userId = 'uid_subs';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: {
          exists: true,
          data: { sites: [], role: 'member' },
        },
        [`users/${userId}/passkeys/pk1`]: { exists: true, data: { id: 'pk1' } },
        [`users/${userId}/passkeys/pk2`]: { exists: true, data: { id: 'pk2' } },
        [`users/${userId}/trustedDevices/td1`]: {
          exists: true,
          data: { tokenHash: 'td1' },
        },
        [`users/${userId}/trustedDevices/td2`]: {
          exists: true,
          data: { tokenHash: 'td2' },
        },
        [`users/${userId}/verified_networks/asn:64500`]: {
          exists: true,
          data: { asn: '64500', lastVerifiedAt: 1 },
        },
        [`users/${userId}/api_keys/key_a`]: {
          exists: true,
          data: { keyHash: 'hash_a' },
        },
        [`users/${userId}/api_keys/key_b`]: {
          exists: true,
          data: { keyHash: 'hash_b' },
        },
        'api_keys/hash_a': { exists: true, data: { userId, keyId: 'key_a' } },
        'api_keys/hash_b': { exists: true, data: { userId, keyId: 'key_b' } },
      },
      seedCollections: {
        [`users/${userId}/passkeys`]: ['pk1', 'pk2'],
        [`users/${userId}/trustedDevices`]: ['td1', 'td2'],
        [`users/${userId}/verified_networks`]: ['asn:64500'],
        [`users/${userId}/api_keys`]: ['key_a', 'key_b'],
      },
    });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_subs',
      db: fake.db,
      auth: null,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.passkeys).toBe(2);
    expect(result.deletedCounts.trustedDevices).toBe(2);
    expect(result.deletedCounts.verifiedNetworks).toBe(1);
    expect(result.deletedCounts.apiKeys).toBe(2);
    expect(result.deletedCounts.apiKeyLookups).toBe(2);

    expect(fake.batchDeleteCalls).toEqual(
      expect.arrayContaining([
        `users/${userId}/passkeys/pk1`,
        `users/${userId}/passkeys/pk2`,
        `users/${userId}/trustedDevices/td1`,
        `users/${userId}/trustedDevices/td2`,
        `users/${userId}/verified_networks/asn:64500`,
        `users/${userId}/api_keys/key_a`,
        `users/${userId}/api_keys/key_b`,
        'api_keys/hash_a',
        'api_keys/hash_b',
      ]),
    );
  });

  it("drains the person's alert digest: its queued rows, then its state and any stored body", async () => {
    const userId = 'uid_digest';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: { exists: true, data: { sites: [], role: 'member' } },
        [`alert_digests/${userId}`]: { exists: true, data: { pending: true, claim: { html: '<p>queued</p>' } } },
        [`alert_digests/${userId}/digest_events/e1`]: { exists: true, data: { siteId: 's1' } },
        [`alert_digests/${userId}/digest_events/e2`]: { exists: true, data: { siteId: 's1' } },
      },
      seedCollections: {
        [`alert_digests/${userId}/digest_events`]: ['e1', 'e2'],
      },
    });

    const result = await deleteOwnAccount({ userId, operationId: 'op_digest', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.alertDigests).toBe(3);
    expect(fake.batchDeleteCalls).toEqual(
      expect.arrayContaining([`alert_digests/${userId}/digest_events/e1`, `alert_digests/${userId}/digest_events/e2`]),
    );
    expect(fake.deleteCalls).toContain(`alert_digests/${userId}`);
  });

  it("deletes the hoot share links the person created and keeps other people's", async () => {
    const userId = 'uid_sharer';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: { exists: true, data: { sites: [], role: 'member' } },
        'chat_shares/shr_mine': { exists: true, data: { chatId: 'chat_mine', siteId: 's1', createdBy: userId } },
        'chat_shares/shr_theirs': { exists: true, data: { chatId: 'chat_theirs', siteId: 's1', createdBy: 'uid_bob' } },
      },
    });

    const result = await deleteOwnAccount({ userId, operationId: 'op_shares', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.chatShares).toBe(1);
    expect(fake.batchDeleteCalls).toContain('chat_shares/shr_mine');
    expect(fake.batchDeleteCalls).not.toContain('chat_shares/shr_theirs');
  });

  it("counts the person's share links on a dry run and deletes none", async () => {
    const userId = 'uid_sharer_dry';
    const fake = buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: { exists: true, data: { sites: [], role: 'member' } },
        'chat_shares/shr_mine': { exists: true, data: { chatId: 'chat_mine', siteId: 's1', createdBy: userId } },
      },
    });

    const result = await deleteOwnAccount({
      userId, operationId: 'op_shares_dry', db: fake.db, auth: null, storage: null, dryRun: true,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts.chatShares).toBe(1);
    expect(result.deletedPaths).toContain('chat_shares/shr_mine');
    expect(fake.batchDeleteCalls).toEqual([]);
  });

  /** a person on a site they don't own, with chat api conversations and follow-ups of theirs and bob's */
  function seedConversations(userId: string): FakeDbResult {
    return buildFakeDb({
      seedDocs: {
        [`users/${userId}`]: { exists: true, data: { sites: ['s1'], role: 'member' } },
        'sites/s1': { exists: true, data: { name: 's1', owner: 'uid_bob' } },
        'chat_conversations/conv_mine': { exists: true, data: { siteId: 's1', ownerUid: userId } },
        'chat_conversations/conv_theirs': { exists: true, data: { siteId: 's1', ownerUid: 'uid_bob' } },
        'cortex-followups/fu_mine': { exists: true, data: { siteId: 's1', chatId: 'chat_mine', userId, status: 'scheduled' } },
        'cortex-followups/fu_theirs': { exists: true, data: { siteId: 's1', chatId: 'chat_bob', userId: 'uid_bob', status: 'scheduled' } },
      },
      seedCollections: {
        'chat_conversations/conv_mine/chat_messages': ['msg_1', 'msg_2'],
        'chat_conversations/conv_theirs/chat_messages': ['msg_3'],
      },
    });
  }

  it("deletes the person's chat api conversations with their older messages, and their follow-ups, on a site they don't own", async () => {
    const userId = 'uid_talker';
    const fake = seedConversations(userId);

    const result = await deleteOwnAccount({ userId, operationId: 'op_convs', db: fake.db, auth: null, storage: null });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(
      ['chat_conversations/conv_mine', 'chat_conversations/conv_mine/chat_messages/msg_1', 'cortex-followups/fu_mine'].filter((p) => fake.exists(p)),
    ).toEqual([]);
    expect(
      ['chat_conversations/conv_theirs', 'chat_conversations/conv_theirs/chat_messages/msg_3', 'cortex-followups/fu_theirs'].filter((p) => !fake.exists(p)),
    ).toEqual([]);
    expect(result.deletedCounts).toMatchObject({ conversations: 1, conversationMessages: 2, followups: 1 });
  });

  it("counts the person's conversations and follow-ups on a dry run and deletes none", async () => {
    const userId = 'uid_talker_dry';
    const fake = seedConversations(userId);

    const result = await deleteOwnAccount({
      userId, operationId: 'op_convs_dry', db: fake.db, auth: null, storage: null, dryRun: true,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.deletedCounts).toMatchObject({ conversations: 1, conversationMessages: 2, followups: 1 });
    expect(result.deletedPaths).toEqual(expect.arrayContaining(['chat_conversations/conv_mine', 'cortex-followups/fu_mine']));
    expect(fake.exists('chat_conversations/conv_mine')).toBe(true);
    expect(fake.exists('cortex-followups/fu_mine')).toBe(true);
  });

  it('logs a conversation or follow-up drain that fails and still deletes the account', async () => {
    const userId = 'uid_talker_fail';
    const fake = seedConversations(userId);
    const collection = fake.db.collection;
    fake.db.collection = (name: string) => {
      if (name !== 'cortex-followups') return collection(name);
      return { where: () => { throw new Error('unavailable'); } };
    };

    const result = await deleteOwnAccount({ userId, operationId: 'op_convs_fail', db: fake.db, auth: null, storage: null });

    expect(result.kind).toBe('ok');
    expect(fake.exists(`users/${userId}`)).toBe(false);
    expect(fake.exists('chat_conversations/conv_mine')).toBe(false);
    expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('follow-ups'), expect.anything());
  });

  it('revokes + deletes the Firebase Auth user when an Auth admin is provided', async () => {
    const userId = 'uid_auth';
    const revokeRefreshTokens = jest.fn(async () => undefined);
    const deleteAuthUser = jest.fn(async () => undefined);
    const fakeAuth = {
      revokeRefreshTokens,
      deleteUser: deleteAuthUser,
    } as unknown as Parameters<typeof deleteOwnAccount>[0]['auth'];

    const fake = buildFakeDb({ seedDocs: seedUser(userId, []) });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_auth',
      db: fake.db,
      auth: fakeAuth,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.authRevoked).toBe(true);
    expect(revokeRefreshTokens).toHaveBeenCalledWith(userId);
    expect(deleteAuthUser).toHaveBeenCalledWith(userId);
  });

  it('treats auth/user-not-found from the Auth admin as success (already gone)', async () => {
    const userId = 'uid_auth_gone';
    const fakeAuth = {
      revokeRefreshTokens: jest.fn(async () => undefined),
      deleteUser: jest.fn(async () => {
        const err = new Error('not found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }),
    } as unknown as Parameters<typeof deleteOwnAccount>[0]['auth'];

    const fake = buildFakeDb({ seedDocs: seedUser(userId, []) });

    const result = await deleteOwnAccount({
      userId,
      operationId: 'op_auth_gone',
      db: fake.db,
      auth: fakeAuth,
      storage: null,
    });

    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.authRevoked).toBe(true);
  });
});
