/**
 * @jest-environment node
 *
 * every route under `app/api/sites/[siteId]/machines/[machineId]/`, found by
 * walking the tree and reading each module's exports, called by the site's
 * owner for a machine the site does not have: each write answers 404 but the
 * few named below, none answers 5xx or with firestore's text, and none leaves
 * anything under the machine. a machine id firestore cannot hold (`__x__`, a
 * slash, 1,600 characters) answers 400 on every verb, before any read of the
 * machine. a new route that writes without looking fails here.
 *
 * the auth layer is real: only the session and firestore are faked. the fake
 * answers a write as firestore does: `update` on a missing document rejects
 * with firestore's own text, `set` with merge creates the document.
 */
import fs from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  withScope: jest.fn(),
}));

const mockDocs: Record<string, Record<string, unknown>> = {};
const mockWrites: string[] = [];
const UPSTREAM_TEXT = '5 NOT_FOUND: no entity to update';

function mockFakeDb() {
  const has = (p: string) => Object.prototype.hasOwnProperty.call(mockDocs, p);
  const snap = (p: string) => ({
    exists: has(p),
    id: p.split('/').pop(),
    ref: docRef(p),
    data: () => mockDocs[p],
    get: (field: string) => mockDocs[p]?.[field],
  });
  const write = (op: string, p: string, data?: Record<string, unknown>) => {
    if (op === 'update' && !has(p)) {
      throw new Error(`${UPSTREAM_TEXT}: app: "dev~owlette-test" path: "projects/owlette-test/databases/(default)/documents/${p}"`);
    }
    mockWrites.push(`${op} ${p}`);
    if (op === 'delete') delete mockDocs[p];
    else mockDocs[p] = { ...(mockDocs[p] ?? {}), ...(data ?? {}) };
  };
  const emptyQuery = (): Record<string, unknown> => {
    const q: Record<string, unknown> = {};
    for (const op of ['where', 'orderBy', 'limit', 'select', 'startAfter', 'offset']) q[op] = () => q;
    q.get = async () => ({ empty: true, size: 0, docs: [], forEach: () => undefined });
    q.count = () => ({ get: async () => ({ data: () => ({ count: 0 }) }) });
    return q;
  };
  let autoId = 0;
  function docRef(p: string): Record<string, unknown> {
    return {
      id: p.split('/').pop(),
      path: p,
      get: async () => snap(p),
      set: async (data: Record<string, unknown>) => write('set', p, data),
      update: async (data: Record<string, unknown>) => write('update', p, data),
      delete: async () => write('delete', p),
      create: async (data: Record<string, unknown>) => write('create', p, data),
      collection: (c: string) => collRef(`${p}/${c}`),
    };
  }
  function collRef(p: string): Record<string, unknown> {
    return {
      ...emptyQuery(),
      path: p,
      doc: (id = `auto-${autoId++}`) => docRef(`${p}/${id}`),
      add: async (data: Record<string, unknown>) => {
        const ref = docRef(`${p}/auto-${autoId++}`);
        write('create', ref.path as string, data);
        return ref;
      },
    };
  }
  const writer = () => {
    const w: Record<string, unknown> = {};
    for (const op of ['set', 'update', 'delete', 'create']) {
      w[op] = (ref: { path: string }, data?: Record<string, unknown>) => {
        write(op, ref.path, data);
        return w;
      };
    }
    return w;
  };
  return {
    collection: (c: string) => collRef(c),
    collectionGroup: () => emptyQuery(),
    doc: (p: string) => docRef(p),
    getAll: async (...refs: Array<{ path: string }>) => refs.map((r) => snap(r.path)),
    batch: () => ({ ...writer(), commit: async () => undefined }),
    bulkWriter: () => ({ ...writer(), close: async () => undefined }),
    runTransaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        ...writer(),
        get: async (r: { path: string }) => snap(r.path),
        getAll: async (...refs: Array<{ path: string }>) => refs.map((r) => snap(r.path)),
      }),
  };
}

jest.mock('@/lib/firebase-admin', () => {
  const db = mockFakeDb();
  return {
    getAdminDb: jest.fn(() => db),
    getAdminAuth: jest.fn(() => ({
      verifyIdToken: jest.fn().mockRejectedValue(new Error('not an id token')),
      getUser: jest.fn().mockRejectedValue(new Error('no user')),
    })),
    getAdminStorage: jest.fn(() => ({
      bucket: (name: string) => ({
        name,
        file: (p: string) => ({
          exists: async () => [true],
          delete: async () => mockWrites.push(`storage-delete ${p}`),
          getSignedUrl: async () => [`https://signed.example/${p}`],
        }),
        deleteFiles: async () => undefined,
      }),
    })),
  };
});

jest.mock('@/lib/securityConfig.server', () => ({
  ...jest.requireActual('@/lib/securityConfig.server'),
  securityConfig: {
    read: jest.fn(async () => ({ capability_enforcement: true, rate_limit_enforcement: false, lastReadAt: 0 })),
  },
}));

jest.mock('@/lib/apiAuth.server', () => {
  const actual = jest.requireActual('@/lib/apiAuth.server');
  return {
    ...actual,
    resolveAuth: jest.fn(async () => ({ userId: 'owner-uid', keyContext: null })),
    requireSession: jest.fn(async () => 'owner-uid'),
    requireSessionOrIdToken: jest.fn(async () => 'owner-uid'),
  };
});

// audit rows and the per-ip limiters are not what this pins
jest.mock('@/lib/auditLog.server', () => ({
  ...jest.requireActual('@/lib/auditLog.server'),
  writeAuditEntry: jest.fn(),
  writeAuditEntryBlocking: jest.fn(async () => undefined),
}));
jest.mock('@/lib/auditLogClient', () => ({
  emitApiKeyUsed: jest.fn(),
  emitMutation: jest.fn(),
  scopeFingerprint: jest.fn(() => 'fp'),
}));
jest.mock('@/lib/withRateLimit', () => ({
  ...jest.requireActual('@/lib/withRateLimit'),
  withRateLimit: (handler: unknown) => handler,
}));
jest.mock('@/lib/idempotency', () => ({
  ...jest.requireActual('@/lib/idempotency'),
  withIdempotency: jest.fn((_req: unknown, _ctx: unknown, _raw: unknown, fn: () => unknown) => fn()),
}));

const WEB_ROOT = path.resolve(__dirname, '..', '..');
const MACHINE_ROOT = path.join(WEB_ROOT, 'app', 'api', 'sites', '[siteId]', 'machines', '[machineId]');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const WRITE_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

const SITE_ID = 'site-a';
const MISSING = 'machine-gone';

/**
 * writes that answer something other than 404 for a machine the site does not
 * have, and why. every other write under the machine answers 404. all of them
 * still answer under 500 and write nothing under the machine but removal.
 */
const NOT_404: Readonly<Record<string, string>> = {
  // removal is idempotent: a second call finishes what a first one left behind
  'DELETE .': 'removes',
  'DELETE processes/[processId]': 'deleting a process is idempotent',
  // only the machine's own agent records these, so a person is refused first
  'POST issue-logs/upload-url': 'agent only',
  'POST screenshots/finalize': 'agent only',
  // a step-up asks for the second-factor proof before it reads anything
  'POST swoop/step-up': 'proof first',
};

/** writes that may leave something under a machine the site does not have, and why */
const WRITES_ANYWAY: Readonly<Record<string, string>> = {
  'DELETE .': 'removal deletes what is left',
  // the emergency stop runs for any machine id: it closes step-up windows first
  'POST swoop/kill': 'the emergency stop',
};

const FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, () => 'AB').join(':')}`;

/** a body each route takes, so the call reaches past its own field checks */
const BODIES: Readonly<Record<string, unknown>> = {
  'POST commands': { type: 'reboot_machine' },
  'PATCH cortex-enabled': { enabled: true },
  'PUT display-layout': { op: 'set_remote_apply', enabled: true },
  'PUT displays/modes': { displays: [{ display_id: '1d7d7cc72281ed07', scale_pct: 100 }] },
  'PATCH hoot-enabled': { enabled: true },
  'POST move': { targetSiteId: 'site-b' },
  'POST path-check': { field: 'exe_path', value: 'C:\\TouchDesigner\\show.exe' },
  'POST processes': { name: 'show', exe_path: 'C:\\TouchDesigner\\show.exe' },
  'PATCH processes/[processId]': { name: 'show 2' },
  'PATCH processes/[processId]/launch-mode': { mode: 'off' },
  'POST processes/[processId]/schedule': { mode: 'off' },
  'PUT reboot-schedule': { schedule: { enabled: false, entries: [] } },
  'POST uninstall': { software_name: 'show', uninstall_command: 'msiexec /x {0}' },
  'DELETE uninstall': { software_name: 'show' },
  'POST swoop/sessions': { fp: FINGERPRINT },
  'POST swoop/sessions/[sessionId]/end-report': { viewerId: 'viewer-0001', reason: 'peer_failed', hidden: false },
  'POST swoop/sessions/[sessionId]/kick': { viewerId: 'viewer-0001' },
  'POST swoop/sessions/[sessionId]/lease': { viewerId: 'viewer-0001', fp: FINGERPRINT },
  'POST swoop/sessions/[sessionId]/stall': {
    viewerId: 'viewer-0001',
    kind: 'decode',
    action: 'none',
    codec: null,
    stalledMs: 1000,
    hostFrames: 0,
  },
};

function walkRouteFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    // `__`-prefixed dirs are transient fixtures other suites write mid-run
    if (entry.name.startsWith('__')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkRouteFiles(full, out);
    else if (entry.name === 'route.ts') out.push(full);
  }
  return out;
}

type RouteHandler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<NextResponse>;

interface MachineRoute {
  key: string;
  route: string;
  method: (typeof METHODS)[number];
  handler: RouteHandler;
}

function machineRoutes(): MachineRoute[] {
  const out: MachineRoute[] = [];
  for (const file of walkRouteFiles(MACHINE_ROOT).sort()) {
    const route = path.relative(MACHINE_ROOT, path.dirname(file)).split(path.sep).join('/');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file) as Record<string, unknown>;
    for (const method of METHODS) {
      if (typeof mod[method] !== 'function') continue;
      out.push({ key: `${method} ${route || '.'}`, route, method, handler: mod[method] as RouteHandler });
    }
  }
  return out;
}

async function call(
  route: MachineRoute,
  machineId: string,
): Promise<{ status: number; type: string | null; body: string; problem: Record<string, unknown> }> {
  const params: Record<string, string> = { siteId: SITE_ID, machineId };
  for (const match of route.route.matchAll(/\[([A-Za-z]+)\]/g)) {
    params[match[1]] = match[1] === 'commandId' ? 'cmd_0001' : `${match[1].toLowerCase()}-0001`;
  }
  const filled = route.route.replace(/\[([A-Za-z]+)\]/g, (_, name: string) => params[name]);
  const url = `http://localhost/api/sites/${SITE_ID}/machines/${encodeURIComponent(machineId)}${filled ? `/${filled}` : ''}`;
  const hasBody = route.method !== 'GET';
  const req = new NextRequest(url, {
    method: route.method,
    headers: { 'content-type': 'application/json', 'idempotency-key': 'idem-0001' },
    ...(hasBody ? { body: JSON.stringify(BODIES[route.key] ?? {}) } : {}),
  });
  const res = await route.handler(req, { params: Promise.resolve(params) });
  const body = await res.text();
  let problem: Record<string, unknown> = {};
  try {
    problem = JSON.parse(body) as Record<string, unknown>;
  } catch {
    // not json: the assertions on status and type say so
  }
  return { status: res.status, type: res.headers.get('content-type'), body, problem };
}

const machineWrites = (machineId: string) => mockWrites.filter((w) => w.includes(machineId));

function seedSite(): void {
  for (const key of Object.keys(mockDocs)) delete mockDocs[key];
  mockWrites.length = 0;
  mockDocs[`sites/${SITE_ID}`] = { name: 'site a', owner: 'owner-uid' };
  mockDocs['users/owner-uid'] = { role: 'member', email: 'owner@example.test', sites: [SITE_ID] };
  mockDocs[`sites/${SITE_ID}/members/owner-uid`] = { role: 'owner', status: 'active' };
  mockDocs[`sites/${SITE_ID}/settings/swoop`] = { enabled: true };
  process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = 'bucket.example';
  // a signal url with no ring secret: a session start reaches the machine, and a kill rings nothing
  process.env.SWOOP_SIGNAL_URL = 'https://signal.example';
}

const routes = machineRoutes();
const writes = routes.filter((r) => WRITE_METHODS.includes(r.method));
const keys = new Set(routes.map((r) => r.key));

beforeEach(seedSite);

describe('machine routes answer 404 for a machine the site does not have', () => {
  it('finds the routes it guards', () => {
    expect(writes.length).toBeGreaterThan(30);
    for (const key of [...Object.keys(NOT_404), ...Object.keys(WRITES_ANYWAY), ...Object.keys(BODIES)]) {
      expect(keys.has(key)).toBe(true);
    }
  });

  it.each(writes.filter((r) => !(r.key in NOT_404)).map((r) => [r.key, r] as const))(
    '%s answers 404',
    async (_key, route) => {
      const res = await call(route, MISSING);
      expect(res.status).toBe(404);
      expect(res.type).toMatch(/^application\/problem\+json/);
    },
  );

  it.each(writes.filter((r) => !(r.key in WRITES_ANYWAY)).map((r) => [r.key, r] as const))(
    '%s writes nothing under the machine',
    async (_key, route) => {
      await call(route, MISSING);
      expect(machineWrites(MISSING)).toEqual([]);
    },
  );

  it.each(writes.map((r) => [r.key, r] as const))('%s answers in its own words', async (_key, route) => {
    const res = await call(route, MISSING);
    expect(res.status).toBeLessThan(500);
    expect(res.body).not.toContain(UPSTREAM_TEXT);
  });
});

// pairing takes any id up to 128 chars without a slash, and the agent seeds it from the hostname
describe('a machine whose id pairing took reaches its site and machine routes', () => {
  const PAIRED = 'Büro PC';

  it.each(['GET .', 'PATCH hoot-enabled', 'DELETE .'])('%s', async (key) => {
    mockDocs[`sites/${SITE_ID}/machines/${PAIRED}`] = { name: PAIRED, online: true };
    const route = routes.find((r) => r.key === key)!;
    const res = await call(route, PAIRED);
    expect(res.status).toBe(200);
  });
});

describe('a machine id firestore cannot hold answers 400 on every verb', () => {
  it.each(
    routes.flatMap((r) =>
      [['__x__', '__x__'], ['a slash', 'a/b'], ['1,600 characters', 'm'.repeat(1600)]].map(
        ([label, id]) => [r.key, label, id, r] as const,
      ),
    ),
  )('%s with %s', async (_key, _label, id, route) => {
    const res = await call(route, id);
    expect(res.status).toBe(400);
    expect(res.problem.errors).toHaveProperty('machineId');
    expect(machineWrites(id)).toEqual([]);
  });
});
