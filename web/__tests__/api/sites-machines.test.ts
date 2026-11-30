/** @jest-environment node */

import { createMockRequest } from './helpers/utils';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@/lib/auditLogClient', () => ({
  emitApiKeyUsed: jest.fn(),
  emitMutation: jest.fn(),
  scopeFingerprint: jest.fn(() => 'fp'),
}));

jest.mock('@/lib/auditLog.server', () => ({
  generateCorrelationId: jest.fn(() => 'corr-test'),
  writeAuditEntry: jest.fn(),
  writeAuditEntryBlocking: jest.fn(async () => undefined),
}));

jest.mock('@/lib/rateLimit.server', () => ({
  checkRateLimit: jest.fn(async () => ({ ok: true })),
  rateLimitHeaders: jest.fn(() => ({})),
}));

jest.mock('@/lib/securityConfig.server', () => ({
  securityConfig: {
    read: jest.fn(async () => ({
      capability_enforcement: true,
      rate_limit_enforcement: true,
    })),
  },
}));

const mockResolveAuth = jest.fn();
jest.mock('@/lib/apiAuth.server', () => {
  const actual = jest.requireActual('@/lib/apiAuth.server');
  return {
    ...actual,
    resolveAuth: (...a: unknown[]) => mockResolveAuth(...a),
  };
});

jest.mock('firebase-admin/firestore', () => {
  class MockTimestamp {
    private readonly ms: number;

    constructor(ms: number) {
      this.ms = ms;
    }

    static fromDate(d: Date): MockTimestamp {
      return new MockTimestamp(d.getTime());
    }

    toDate(): Date {
      return new Date(this.ms);
    }

    toMillis(): number {
      return this.ms;
    }
  }

  return {
    FieldValue: {
      serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    },
    Timestamp: MockTimestamp,
  };
});

interface WhereClause {
  field: string;
  op: string;
  value: unknown;
}

const docStore: Record<string, Record<string, unknown> | null> = {};
const collectionDocs: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {};

function pathFor(parts: string[]): string {
  return parts.join('/');
}

function syncCollection(parts: string[], docId: string, data: Record<string, unknown> | null): void {
  const colPath = pathFor(parts.slice(0, -1));
  if (!collectionDocs[colPath]) collectionDocs[colPath] = [];
  const idx = collectionDocs[colPath].findIndex((d) => d.id === docId);
  if (data === null) {
    if (idx >= 0) collectionDocs[colPath].splice(idx, 1);
  } else if (idx >= 0) {
    collectionDocs[colPath][idx] = { id: docId, data };
  } else {
    collectionDocs[colPath].push({ id: docId, data });
  }
}

function applyPatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  return { ...existing, ...patch };
}

function makeDocRef(parts: string[]): unknown {
  const path = pathFor(parts);
  const docId = parts[parts.length - 1];
  const ref: Record<string, unknown> = {
    id: docId,
    path,
    get: jest.fn(async () => {
      const data = docStore[path];
      return {
        exists: data !== undefined && data !== null,
        id: docId,
        data: () => data ?? undefined,
      };
    }),
    set: jest.fn(async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
      const next = options?.merge ? applyPatch(docStore[path] ?? {}, data) : data;
      docStore[path] = next;
      syncCollection(parts, docId, next);
    }),
    update: jest.fn(async (patch: Record<string, unknown>) => {
      const next = applyPatch(docStore[path] ?? {}, patch);
      docStore[path] = next;
      syncCollection(parts, docId, next);
    }),
    delete: jest.fn(async () => {
      docStore[path] = null;
      syncCollection(parts, docId, null);
    }),
    collection: (name: string) => makeCollectionRef([...parts, name]),
  };
  return ref;
}

function makeCollectionRef(parts: string[]): unknown {
  const path = pathFor(parts);
  const wheres: WhereClause[] = [];

  const ref: Record<string, unknown> = {
    doc: (id: string) => makeDocRef([...parts, id]),
    where: (field: string, op: string, value: unknown) => {
      wheres.push({ field, op, value });
      return ref;
    },
    get: jest.fn(async () => {
      let docs = (collectionDocs[path] || []).slice();
      for (const w of wheres) {
        docs = docs.filter((d) => {
          const fieldValue = w.field === '__name__' ? d.id : d.data[w.field];
          if (w.op === '==') return fieldValue === w.value;
          if (w.op === 'array-contains') {
            return Array.isArray(fieldValue) && fieldValue.includes(w.value);
          }
          return true;
        });
      }
      return {
        docs: docs.map((d) => ({
          id: d.id,
          exists: true,
          data: () => d.data,
          ref: makeDocRef([...parts, d.id]),
        })),
        empty: docs.length === 0,
      };
    }),
  };
  return ref;
}

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    // Batched read used by lib/sitePolicy.server.ts. Real getAll preserves
    // argument order and yields a non-existent snapshot for a missing doc,
    // so delegating to each ref's own get() matches its observable shape.
    getAll: (...refs: Array<{ get: () => Promise<unknown> }>) =>
      Promise.all(refs.map((r) => r.get())),
    collection: (name: string) => makeCollectionRef([name]),
    batch: () => {
      const ops: Array<() => Promise<void>> = [];
      return {
        delete: (ref: { delete: () => Promise<void> }) => {
          ops.push(() => ref.delete());
        },
        commit: async () => {
          for (const op of ops) await op();
        },
      };
    },
    // the removal's one commit: reads go straight through, writes land after the body
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const ops: Array<() => Promise<void>> = [];
      const result = await fn({
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        delete: (ref: { delete: () => Promise<void> }) => {
          ops.push(() => ref.delete());
        },
      });
      for (const op of ops) await op();
      return result;
    },
  }),
  getAdminAuth: () => ({
    verifyIdToken: jest.fn().mockRejectedValue(new Error('n/a')),
  }),
  getAdminStorage: () => ({ bucket: () => ({}) }),
}));

import { Timestamp } from 'firebase-admin/firestore';
import { GET as listMachinesGET } from '@/app/api/sites/[siteId]/machines/route';
import {
  DELETE as machineDELETE,
  GET as machineGET,
} from '@/app/api/sites/[siteId]/machines/[machineId]/route';
import { GET as machineDeploymentsGET } from '@/app/api/sites/[siteId]/machines/[machineId]/deployments/route';

type Scope = {
  resource: 'site' | 'machine';
  id: string;
  permissions: string[];
};

const SITE = 'site-alpha';
const MACHINE = 'mach-1';

function putDoc(path: string, data: Record<string, unknown>): void {
  const parts = path.split('/');
  docStore[path] = data;
  syncCollection(parts, parts[parts.length - 1], data);
}

function seedSite(siteId = SITE, data: Record<string, unknown> = {}): void {
  const merged = { name: siteId, owner: 'owner-uid', ...data };
  putDoc(`sites/${siteId}`, merged);
  // `sites/{siteId}.owner` WAS the ownership grant, so declaring an owner has to
  // produce the row that now carries it. Done here as well as in `seedUser`
  // because fixtures seed users and sites in either order.
  if (typeof merged.owner === 'string' && merged.owner.length > 0) {
    putDoc(`sites/${siteId}/members/${merged.owner}`, {
      uid: merged.owner,
      role: 'owner',
      status: 'active',
      addedAt: new Date(0),
      addedBy: 'system:test',
    });
  }
}

/**
 * Membership rows for a seeded fixture, as `membership.server.ts` writes them.
 *
 * Site access resolves from these and nothing else, so seeding `users/{uid}.sites`
 * alone now grants nothing. The GLOBAL role is mirrored onto each site because
 * that is what it used to confer there; superadmins get no rows, matching
 * production, where they reach every site by role instead.
 */
function seedMembershipFor(uid: string, merged: Record<string, unknown>): void {
  const globalRole = typeof merged.role === 'string' ? merged.role : 'member';
  if (globalRole === 'superadmin') return;
  const sites = Array.isArray(merged.sites) ? (merged.sites as string[]) : [];
  for (const siteId of sites) {
    // `sites/{siteId}.owner` WAS the ownership grant, so a fixture the site
    // points at becomes an owner row rather than the mirrored global role.
    const owns = (docStore[`sites/${siteId}`] as { owner?: unknown } | undefined)?.owner === uid;
    putDoc(`sites/${siteId}/members/${uid}`, {
      uid,
      role: owns ? 'owner' : globalRole === 'admin' ? 'admin' : 'member',
      status: 'active',
      addedAt: new Date(0),
      addedBy: 'system:test',
    });
  }
}

function seedUser(uid: string, data: Record<string, unknown> = {}): void {
  const merged = {
    email: `${uid}@example.com`,
    role: 'superadmin',
    sites: [SITE],
    ...data,
  };
  putDoc(`users/${uid}`, merged);
  seedMembershipFor(uid, merged);
}

function seedMachine(machineId = MACHINE, data: Record<string, unknown> = {}): void {
  putDoc(`sites/${SITE}/machines/${machineId}`, {
    name: machineId,
    online: true,
    lastHeartbeat: Timestamp.fromDate(new Date()),
    ...data,
  });
}

function seedRoost(roostId: string, data: Record<string, unknown>): void {
  putDoc(`sites/${SITE}/roosts/${roostId}`, data);
}

function seedTargetState(
  roostId: string,
  machineId: string,
  data: Record<string, unknown>,
): void {
  putDoc(`sites/${SITE}/roosts/${roostId}/target_state/${machineId}`, data);
}

function authedSession(uid = 'admin-uid', role = 'superadmin'): void {
  seedUser(uid, { role });
  mockResolveAuth.mockResolvedValue({ userId: uid, keyContext: null });
}

function authedKey(scopes: Scope[], uid = 'admin-uid', role = 'superadmin'): void {
  seedUser(uid, { role });
  mockResolveAuth.mockResolvedValue({
    userId: uid,
    keyContext: {
      keyId: 'key-test',
      scopes,
      environment: 'live',
      expiresAt: Date.now() + 60_000,
      isLegacy: false,
    },
  });
}

/** a session for a member whose row carries `machineIds`; absent, the whole site. */
function authedMember(uid: string, machineIds?: string[]): void {
  seedUser(uid, { role: 'member' });
  if (machineIds) {
    putDoc(`sites/${SITE}/members/${uid}`, {
      ...(docStore[`sites/${SITE}/members/${uid}`] as Record<string, unknown>),
      machineIds,
    });
  }
  mockResolveAuth.mockResolvedValue({ userId: uid, keyContext: null });
}

function siteScope(permission: string): Scope {
  return { resource: 'site', id: SITE, permissions: [permission] };
}

function machineScope(permission: string): Scope {
  return { resource: 'machine', id: MACHINE, permissions: [permission] };
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(docStore)) delete docStore[key];
  for (const key of Object.keys(collectionDocs)) delete collectionDocs[key];
});

describe('GET /api/sites/{siteId}/machines', () => {
  it('returns live unpaginated machines with current roost summaries', async () => {
    seedSite();
    authedKey([siteScope('read')]);
    seedMachine('mach-b', { name: 'Beta' });
    seedMachine('mach-a', { name: 'Alpha', osFamily: 'linux', arch: 'x64', osVersion: 'Ubuntu 24.04' });
    seedRoost('roost-one', {
      name: 'Main Show',
      targets: ['mach-a'],
      currentVersionId: 'sha256:' + 'a'.repeat(64),
      versionCounter: 7,
    });

    const res = await listMachinesGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines`),
      { params: Promise.resolve({ siteId: SITE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.items).toBeUndefined();
    expect(body.next_page_token).toBeUndefined();
    expect(body.machines.map((m: { id: string }) => m.id)).toEqual(['mach-a', 'mach-b']);
    // the os fields the agent heartbeats, and null for a windows agent that
    // predates them.
    expect(body.machines[0]).toMatchObject({ osFamily: 'linux', arch: 'x64', osVersion: 'Ubuntu 24.04' });
    expect(body.machines[1]).toMatchObject({ osFamily: null, arch: null, osVersion: null });
    expect(body.machines[0].currentRoosts).toEqual([
      {
        roostId: 'roost-one',
        name: 'Main Show',
        currentVersionId: 'sha256:' + 'a'.repeat(64),
        versionCounter: 7,
      },
    ]);
  });

  // the machines section of a site's settings asks before restarting inside
  // active hours, which it can only do with the window, the guard and the
  // machine's clock.
  it('carries active hours, the agent capabilities and the machine timezone', async () => {
    seedSite();
    authedKey([siteScope('read')]);
    seedMachine('mach-a', {
      name: 'Alpha',
      activeHours: { start: 8, end: 17, source: 'policy' },
      capabilities: { keepAwake: 1, activeHoursGuard: 1 },
      machine_timezone_iana: 'Europe/Berlin',
    });
    seedMachine('mach-b', { name: 'Beta' });

    const res = await listMachinesGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines`),
      { params: Promise.resolve({ siteId: SITE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.machines[0]).toMatchObject({
      activeHours: { start: 8, end: 17, source: 'policy' },
      capabilities: { keepAwake: 1, activeHoursGuard: 1 },
      machineTimezone: 'Europe/Berlin',
    });
    // null, never absent, for an agent that reports none of them
    expect(body.machines[1]).toMatchObject({ activeHours: null, capabilities: null, machineTimezone: null });
  });

  // the row's `moving to {target}` tag and its cancel button read the move from here.
  describe('a pending move', () => {
    const EXPIRES = Date.now() + 60 * 60 * 1000;
    const putMove = (machineId: string, data: Record<string, unknown>) =>
      putDoc(`machine_moves/${SITE}:${machineId}`, {
        sourceSiteId: SITE,
        machineId,
        requestedBy: 'admin-uid',
        requestedAt: Date.now(),
        expiresAt: EXPIRES,
        ...data,
      });
    const listMachines = async () => {
      const res = await listMachinesGET(
        createMockRequest(`http://localhost/api/sites/${SITE}/machines`),
        { params: Promise.resolve({ siteId: SITE }) },
      );
      expect(res.status).toBe(200);
      return (await res.json()).machines as Array<Record<string, unknown>>;
    };

    beforeEach(() => {
      seedSite();
      authedKey([siteScope('read')]);
      seedMachine('mach-a', { name: 'Alpha' });
      seedMachine('mach-b', { name: 'Beta' });
    });

    it('carries the target, its name, the status and the expiry', async () => {
      seedSite('site-beta', { name: 'Beta Site' });
      putMove('mach-a', { targetSiteId: 'site-beta', status: 'pending' });

      const machines = await listMachines();

      expect(machines[0].pendingMove).toEqual({
        targetSiteId: 'site-beta',
        targetSiteName: 'Beta Site',
        status: 'pending',
        expiresAt: EXPIRES,
      });
      // null, never absent, for a machine that is not moving
      expect(machines[1].pendingMove).toBeNull();
    });

    it('names the target by its id when the site is gone, and carries a switching move', async () => {
      putMove('mach-b', { targetSiteId: 'site-gone', status: 'switching' });

      const machines = await listMachines();

      expect(machines[0].pendingMove).toBeNull();
      expect(machines[1].pendingMove).toEqual({
        targetSiteId: 'site-gone',
        targetSiteName: 'site-gone',
        status: 'switching',
        expiresAt: EXPIRES,
      });
    });
  });
});

describe('GET /api/sites/{siteId}/machines/{machineId}', () => {
  it('returns machine detail with metrics and processes', async () => {
    seedSite();
    authedKey([siteScope('read')]);
    seedMachine(MACHINE, {
      name: 'Lobby Player',
      hostname: 'lobby-host',
      // the heartbeat writes processes as a map under metrics, keyed by process id
      metrics: {
        cpu: 0.4,
        processes: {
          'proc-2': { name: 'Watchdog', status: 'STOPPED', pid: null, index: 1 },
          'proc-1': { name: 'Player', status: 'RUNNING', pid: 4242, index: 0 },
        },
      },
      osFamily: 'macos',
      arch: 'arm64',
      osVersion: 'macOS 26.6',
    });

    const res = await machineGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}`),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      id: MACHINE,
      siteId: SITE,
      name: 'Lobby Player',
      hostname: 'lobby-host',
      metrics: { cpu: 0.4 },
      osFamily: 'macos',
      arch: 'arm64',
      osVersion: 'macOS 26.6',
    });
    // in config order, the shape `owlette machine get` prints
    expect(body.processes).toEqual([
      { processId: 'proc-1', name: 'Player', status: 'RUNNING', pid: 4242, index: 0 },
      { processId: 'proc-2', name: 'Watchdog', status: 'STOPPED', pid: null, index: 1 },
    ]);
  });
});

// the settings tab and the api read `online` and `asleep` as the dashboard's
// pill does: an agent that died without writing online: false leaves the flag
// stuck true, and only the heartbeat age shows it is gone.
describe('online and asleep on the machines list and detail', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const heartbeat = (ageMs: number) => Timestamp.fromDate(new Date(Date.now() - ageMs));
  const listMachines = async () => {
    const res = await listMachinesGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines`),
      { params: Promise.resolve({ siteId: SITE }) },
    );
    expect(res.status).toBe(200);
    return (await res.json()).machines as Array<Record<string, unknown>>;
  };
  const detail = async (machineId: string) => {
    const res = await machineGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${machineId}`),
      { params: Promise.resolve({ siteId: SITE, machineId }) },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  beforeEach(() => {
    seedSite();
    authedKey([siteScope('read')]);
  });

  it.each([
    ['a fresh heartbeat', { online: true, lastHeartbeat: heartbeat(30_000) }, { online: true, asleep: false }],
    ['a flag stuck true and an 18-day-old heartbeat', { online: true, lastHeartbeat: heartbeat(18 * DAY_MS) }, { online: false, asleep: false }],
    ['a flag and no heartbeat', { online: true, lastHeartbeat: undefined }, { online: false, asleep: false }],
    ['a fresh heartbeat in unix seconds', { online: true, lastHeartbeat: Math.floor(Date.now() / 1000) - 30 }, { online: true, asleep: false }],
    ['a stale ISO heartbeat', { online: true, lastHeartbeat: new Date(Date.now() - DAY_MS).toISOString() }, { online: false, asleep: false }],
    ['the agent marked it asleep', { online: true, asleep: true, lastHeartbeat: heartbeat(30_000) }, { online: false, asleep: true }],
    ['online: false after asleep', { online: false, asleep: true, lastHeartbeat: heartbeat(30_000) }, { online: false, asleep: false }],
  ])('reads %s', async (_label, doc, expected) => {
    seedMachine(MACHINE, doc);

    expect((await listMachines())[0]).toMatchObject(expected);
    expect(await detail(MACHINE)).toMatchObject(expected);
  });
});

describe('GET /api/sites/{siteId}/machines/{machineId}/deployments', () => {
  it('returns current per-roost deployment state for the machine', async () => {
    seedSite();
    authedKey([siteScope('read')]);
    seedMachine();
    seedRoost('roost-one', {
      name: 'Main Show',
      targets: [MACHINE],
      currentVersionId: 'sha256:' + 'b'.repeat(64),
      previousVersionId: 'sha256:' + 'c'.repeat(64),
      versionCounter: 4,
      extractPath: 'C:/Shows/Main',
    });
    seedTargetState('roost-one', MACHINE, {
      reportedVersionId: 'sha256:' + 'b'.repeat(64),
      status: 'synced',
      reportedAt: 1_700_000_010_000,
    });

    const res = await machineDeploymentsGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}/deployments`),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ siteId: SITE, machineId: MACHINE });
    expect(body.items).toBeUndefined();
    expect(body.deployments).toEqual([
      expect.objectContaining({
        roostId: 'roost-one',
        name: 'Main Show',
        reportedStatus: 'synced',
      }),
    ]);
  });
});

describe('DELETE /api/sites/{siteId}/machines/{machineId}', () => {
  // a superadmin removes a machine only from a site they hold a member row on (adr 0021)
  const superadminRow = () =>
    putDoc(`sites/${SITE}/members/admin-uid`, { uid: 'admin-uid', role: 'member', status: 'active' });

  it('removes the machine, config, and command maps for a superadmin caller', async () => {
    seedSite();
    authedSession();
    superadminRow();
    seedMachine();
    putDoc(`config/${SITE}/machines/${MACHINE}`, { machineId: MACHINE });
    putDoc(`sites/${SITE}/machines/${MACHINE}/commands/pending`, { cmd_a: {} });
    putDoc(`sites/${SITE}/machines/${MACHINE}/commands/completed`, { cmd_b: {} });

    const res = await machineDELETE(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}`, {
        method: 'DELETE',
        headers: { 'Idempotency-Key': 'remove-machine-1' },
      }),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.deleted).toEqual({
      machine: `sites/${SITE}/machines/${MACHINE}`,
      config: `config/${SITE}/machines/${MACHINE}`,
      pendingCommands: `sites/${SITE}/machines/${MACHINE}/commands/pending`,
      completedCommands: `sites/${SITE}/machines/${MACHINE}/commands/completed`,
    });
    expect(docStore[`sites/${SITE}/machines/${MACHINE}`]).toBeNull();
    expect(docStore[`config/${SITE}/machines/${MACHINE}`]).toBeNull();
    expect(docStore[`sites/${SITE}/machines/${MACHINE}/commands/pending`]).toBeNull();
    expect(docStore[`sites/${SITE}/machines/${MACHINE}/commands/completed`]).toBeNull();
  });

  it('requires Idempotency-Key for machine removal', async () => {
    seedSite();
    authedSession();
    superadminRow();
    seedMachine();

    const res = await machineDELETE(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('idempotency_key_required');
    expect(docStore[`sites/${SITE}/machines/${MACHINE}`]).not.toBeNull();
  });

  it('allows a site admin to remove a machine on their assigned site', async () => {
    seedSite();
    authedSession('site-admin', 'admin');
    seedMachine();

    const res = await machineDELETE(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}`, {
        method: 'DELETE',
        headers: { 'Idempotency-Key': 'remove-machine-admin-1' },
      }),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );

    expect(res.status).toBe(200);
    expect(docStore[`sites/${SITE}/machines/${MACHINE}`]).toBeNull();
  });

  it('rejects API keys without machine write scope', async () => {
    seedSite();
    authedKey([machineScope('read')]);
    superadminRow();
    seedMachine();

    const res = await machineDELETE(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ siteId: SITE, machineId: MACHINE }) },
    );
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe('scope_insufficient');
    expect(docStore[`sites/${SITE}/machines/${MACHINE}`]).not.toBeNull();
  });
});

describe('machine scope on the machines list, detail and deployments', () => {
  const M1 = 'm1';
  const M2 = 'm2';
  const listMachines = () =>
    listMachinesGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines`),
      { params: Promise.resolve({ siteId: SITE }) },
    );
  const detail = (machineId: string) =>
    machineGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${machineId}`),
      { params: Promise.resolve({ siteId: SITE, machineId }) },
    );
  const deployments = (machineId: string) =>
    machineDeploymentsGET(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${machineId}/deployments`),
      { params: Promise.resolve({ siteId: SITE, machineId }) },
    );

  beforeEach(() => {
    seedSite();
    seedMachine(M1, { name: 'One' });
    seedMachine(M2, { name: 'Two' });
    seedRoost('roost-both', { name: 'Show', targets: [M1, M2], currentVersionId: null, versionCounter: 1 });
  });

  it('lists only the machines in scope, each with the roosts that target it', async () => {
    authedMember('scoped', [M1]);

    const res = await listMachines();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.machines.map((m: { id: string }) => m.id)).toEqual([M1]);
    expect(body.machines[0].currentRoosts).toEqual([
      { roostId: 'roost-both', name: 'Show', currentVersionId: null, versionCounter: 1 },
    ]);
  });

  it('lists every machine for a whole-site member, as before', async () => {
    authedMember('whole');

    const body = await (await listMachines()).json();

    expect(body.machines.map((m: { id: string }) => m.id)).toEqual([M1, M2]);
  });

  it('answers detail and deployments for a machine in scope', async () => {
    authedMember('scoped', [M1]);

    const detailRes = await detail(M1);
    const deploymentsRes = await deployments(M1);

    expect(detailRes.status).toBe(200);
    expect((await detailRes.json()).id).toBe(M1);
    expect(deploymentsRes.status).toBe(200);
    expect((await deploymentsRes.json()).deployments).toEqual([
      expect.objectContaining({ roostId: 'roost-both' }),
    ]);
  });

  it('answers a machine outside the scope as one that is not there', async () => {
    authedMember('scoped', [M1]);

    for (const res of [await detail(M2), await deployments(M2)]) {
      const body = await res.json();
      expect(res.status).toBe(404);
      expect(body.detail).toBe('machine not found or no access');
    }
  });
});
