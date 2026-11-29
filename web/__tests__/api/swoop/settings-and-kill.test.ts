/** @jest-environment node */

/**
 * Http-shape coverage for the site enablement and kill-switch endpoints:
 *
 *   PATCH /api/sites/{siteId}/swoop-settings
 *   POST  /api/sites/{siteId}/machines/{machineId}/swoop/kill
 *
 * The real `authorizedSiteHandler` runs here, so the membership and capability
 * answers are the wrapper's own. The sessions route appears once, to prove the
 * per-machine exclusion the settings document carries actually refuses a
 * session.
 */

import { createMockRequest, parseResponse } from '../helpers/utils';
import {
  mocks,
  mockDbFactory,
  docSnapshot,
  querySnapshot,
  apiKeyAuth,
  seedMember,
  seedSiteOwner,
} from '../helpers/firestore-mock';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => mockDbFactory(),
  getAdminAuth: () => ({ verifyIdToken: jest.fn().mockRejectedValue(new Error('n/a')) }),
}));

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: jest.fn(() => '__SERVER_TS__') },
  Timestamp: { fromMillis: (ms: number) => ({ toMillis: () => ms }) },
}));

jest.mock('@/lib/auditLogClient', () => ({
  emitApiKeyUsed: jest.fn(),
  emitMutation: jest.fn(),
  scopeFingerprint: jest.fn(() => 'fp'),
}));

const writeAuditEntry = jest.fn();
jest.mock('@/lib/auditLog.server', () => ({
  generateCorrelationId: jest.fn(() => 'corr-test'),
  writeAuditEntry: (...a: unknown[]) => writeAuditEntry(...a),
  writeAuditEntryBlocking: jest.fn(async () => undefined),
}));

jest.mock('@/lib/rateLimit.server', () => ({
  checkRateLimit: jest.fn(async () => ({ ok: true })),
  rateLimitHeaders: jest.fn(() => ({})),
}));

// Flipped by the break-glass test below; reset to on in `beforeEach`.
const capabilityEnforcement = { value: true };
jest.mock('@/lib/securityConfig.server', () => ({
  securityConfig: {
    read: jest.fn(async () => ({
      capability_enforcement: capabilityEnforcement.value,
      rate_limit_enforcement: true,
    })),
  },
}));

const mockResolveAuth = jest.fn();
jest.mock('@/lib/apiAuth.server', () => {
  const actual = jest.requireActual('@/lib/apiAuth.server');
  return { ...actual, resolveAuth: (...a: unknown[]) => mockResolveAuth(...a) };
});

// Nothing on these paths reads a login session: the kill route never does, and
// the only session started here is a WATCH, which never touches step-up state.
// Stubbed so the real module stays out of a route test.
const mockSession = { userId: '', expiresAt: 0 };
jest.mock('@/lib/sessionManager.server', () => ({
  getSessionFromRequest: jest.fn(async () => mockSession),
}));

jest.mock('@/lib/mfaFactors.server', () => ({
  readMfaFactors: jest.fn(async () => ({ totp: true, passkeys: 0 })),
  deriveMfaEnrolled: () => true,
}));

const mockKill = jest.fn(async () => ({ ok: true }) as { ok: boolean; reason?: string });
jest.mock('@/lib/swoop/signal.server', () => ({
  ringDoorbell: jest.fn(async () => ({ ok: true })),
  killSession: (...a: unknown[]) => mockKill(...(a as [])),
}));

jest.mock('@/lib/swoop/turn.server', () => ({
  ...jest.requireActual('@/lib/swoop/turn.server'),
  mintTurnCredentials: jest.fn(async () => ({ ok: false, reason: 'not_configured' })),
}));

const mockGetSiteEntitlements = jest.fn();
jest.mock('@/lib/tridantEntitlements.server', () => ({
  getSiteEntitlements: (siteId: string) => mockGetSiteEntitlements(siteId),
}));

import { GET, PATCH } from '@/app/api/sites/[siteId]/swoop-settings/route';
import { POST as KILL } from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/kill/route';
import { POST as START_SESSION } from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/sessions/route';
import logger from '@/lib/logger';

const SITE = 'site-a';
const MACHINE = 'machine-1';
const OFFLINE_MACHINE = 'machine-offline';
const ADMIN = 'user-admin';
const MEMBER = 'user-member';
const SID = 'sid0000000000000000000000000001';
const OTHER_SID = 'sid0000000000000000000000000002';
const FP = 'sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const DAY_SEC = 24 * 60 * 60;

/** a machine doc as a running agent keeps it: the flag, and a heartbeat in seconds */
const live = () => ({ online: true, lastHeartbeat: Math.floor(Date.now() / 1000) });

/** Documents the routes read, keyed by their full Firestore path. */
const staged = new Map<string, Record<string, unknown> | null>();

function settingsUrl(): string {
  return `http://localhost/api/sites/${SITE}/swoop-settings`;
}
function killUrl(machineId = MACHINE): string {
  return `http://localhost/api/sites/${SITE}/machines/${machineId}/swoop/kill`;
}

function siteContext() {
  return { params: Promise.resolve({ siteId: SITE }) };
}
function machineContext(machineId = MACHINE) {
  return { params: Promise.resolve({ siteId: SITE, machineId }) };
}

function signIn(userId: string): void {
  mockResolveAuth.mockResolvedValue({ userId, keyContext: null });
  mockSession.userId = userId;
  mockSession.expiresAt = Date.now() + 86_400_000;
}

/**
 * Same actor, presenting an api key instead of a session. `apiKeyAuth` grants
 * every scope on purpose: the refusal must not depend on the key being
 * under-scoped, or it proves only that the scope check works.
 */
function signInWithApiKey(userId: string): void {
  signIn(userId);
  mockResolveAuth.mockResolvedValue(apiKeyAuth(userId));
}

/** Every `commands/pending` write this test run produced. */
function commandWrites(): Array<Record<string, unknown>> {
  return mocks.set.mock.calls
    .filter(([payload]) => Object.keys(payload as object).every((k) => k.startsWith('cmd_')))
    .flatMap(([payload]) => Object.values(payload as Record<string, Record<string, unknown>>));
}

function sessionPath(sid: string): string {
  return `sites/${SITE}/machines/${MACHINE}/swoop_sessions/${sid}`;
}

/** A session document the kill route can read back and close. */
function stageSession(sid = SID, state: string = 'live'): void {
  const startedAt = Date.now();
  staged.set(sessionPath(sid), {
    sid,
    siteId: SITE,
    machineId: MACHINE,
    state,
    createdBy: `user:${ADMIN}`,
    startedAt,
    viewers: [{ viewerId: 'v1', uid: ADMIN, ctl: true, joinedAt: startedAt, leaseExpiresAt: startedAt }],
  });
}

/** Every `swoop_sessions/{sid}` write that closed a record. */
function endWrites(): Array<Record<string, unknown>> {
  return mocks.set.mock.calls
    .map(([payload]) => payload as Record<string, unknown>)
    .filter((payload) => payload.state === 'ended');
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SWOOP_SIGNAL_URL = 'https://signal-dev.example.workers.dev';
  capabilityEnforcement.value = true;
  mockKill.mockResolvedValue({ ok: true });

  staged.clear();
  staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });
  staged.set(`sites/${SITE}/machines/${MACHINE}`, live());
  staged.set(`sites/${SITE}/machines/${OFFLINE_MACHINE}`, { online: false });
  mocks.get.mockImplementation((path: string) =>
    Promise.resolve(docSnapshot(path.split('/').pop() ?? '', staged.get(path) ?? null)),
  );
  // The machines query answers with the online machine only — the filter the
  // action asks for is asserted separately.
  mocks.collectionGet.mockResolvedValue(querySnapshot([{ id: MACHINE, data: live() }]));

  seedSiteOwner(SITE);
  seedMember(SITE, ADMIN, 'admin');
  seedMember(SITE, MEMBER, 'member');
  signIn(ADMIN);
});

describe('PATCH swoop-settings', () => {
  /**
   * This route is the switch every session route stands behind, so it refuses
   * an api key for the same reason they do. It used to admit one: the five
   * machine-scoped routes call `apiKeyRefusal`, this one never did, and it
   * declared site read/write scope — so a key held by an admin or owner could
   * turn swoop on, open it to members and set the indicator to none.
   */
  it('refuses an api key on PATCH, even an admin key', async () => {
    signInWithApiKey(ADMIN);

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('api_key_not_permitted');
    expect(commandWrites()).toHaveLength(0);
  });

  it('refuses an api key on GET — the policy says who may watch', async () => {
    signInWithApiKey(ADMIN);

    const res = await GET(createMockRequest(settingsUrl()), siteContext());

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('api_key_not_permitted');
  });

  it('a member cannot PATCH settings', async () => {
    signIn(MEMBER);

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );

    expect(res.status).toBe(403);
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'capability_missing' }),
    );
    expect(commandWrites()).toHaveLength(0);
  });

  /**
   * The break-glass switch must not hand a member this document. A member holds
   * MACHINE_REMOTE_VIEW on merit, so a bypassable enablement route is a full
   * privilege escalation on its own: turn swoop on, let members watch, exclude
   * nothing, indicator off — then start a view session that passes the exempt
   * capability check legitimately. Exempting the watch capability is only worth
   * something while the switch in front of it is exempt too.
   */
  it('a member still cannot PATCH settings with capability_enforcement off', async () => {
    capabilityEnforcement.value = false;
    signIn(MEMBER);

    const res = await PATCH(
      createMockRequest(settingsUrl(), {
        method: 'PATCH',
        body: { enabled: true, membersMayWatch: true, excludedMachineIds: [], indicator: 'none' },
      }),
      siteContext(),
    );

    expect(res.status).toBe(403);
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'capability_missing' }),
    );
    expect(mocks.set).not.toHaveBeenCalled();
    expect(commandWrites()).toHaveLength(0);
  });

  it('an admin still gets through with capability_enforcement off', async () => {
    // The other half of the carve-out: it re-runs the real check rather than
    // denying outright, so an admin is unaffected by the switch either way.
    capabilityEnforcement.value = false;

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );

    expect(res.status).toBe(200);
  });

  it('enabling sends swoop_refresh only to online machines', async () => {
    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { settings: { enabled: boolean } }).settings.enabled).toBe(true);
    expect(mocks.where).toHaveBeenCalledWith('online', '==', true);

    const commands = commandWrites();
    expect(commands).toHaveLength(1);
    expect(commands[0].type).toBe('swoop_refresh');
    expect(commands[0].machineId).toBe(MACHINE);
    // No session exists on an enablement toggle, so the type carries no sid.
    expect(commands[0]).not.toHaveProperty('sid');
  });

  it('disabling also tells connected machines to re-dial', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: true });

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: false } }),
      siteContext(),
    );

    expect(res.status).toBe(200);
    expect(commandWrites().map((c) => c.type)).toEqual(['swoop_refresh']);
  });

  it('a machine that went offline between the query and the write is skipped, not fatal', async () => {
    mocks.collectionGet.mockResolvedValue(
      querySnapshot([
        { id: MACHINE, data: live() },
        { id: OFFLINE_MACHINE, data: live() },
      ]),
    );

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { refreshed: number }).refreshed).toBe(1);
    expect(commandWrites().map((c) => c.machineId)).toEqual([MACHINE]);
  });

  // the flag query can't read a heartbeat's age, so the dashboard's reading
  // (lib/machineOnline.ts) runs on what it returns, before any refresh is tried
  it('sends no swoop_refresh to a machine whose agent died with its flag stuck online, nor an asleep one', async () => {
    const stuck = { online: true, lastHeartbeat: Math.floor(Date.now() / 1000) - 18 * DAY_SEC };
    const asleep = { ...live(), asleep: true };
    staged.set(`sites/${SITE}/machines/machine-stuck`, stuck);
    staged.set(`sites/${SITE}/machines/machine-asleep`, asleep);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    mocks.collectionGet.mockResolvedValue(
      querySnapshot([
        { id: MACHINE, data: live() },
        { id: 'machine-stuck', data: stuck },
        { id: 'machine-asleep', data: asleep },
      ]),
    );

    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { refreshed: number }).refreshed).toBe(1);
    expect(commandWrites().map((c) => c.machineId)).toEqual([MACHINE]);
    // nothing was attempted and refused, so nothing reads as a failed delivery
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not re-notify when enablement did not change', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });

    const res = await PATCH(
      createMockRequest(settingsUrl(), {
        method: 'PATCH',
        body: { enabled: false, membersMayWatch: false },
      }),
      siteContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { settings: { membersMayWatch: boolean } }).settings.membersMayWatch).toBe(
      false,
    );
    expect(commandWrites()).toHaveLength(0);
  });

  it('refuses a non-boolean enabled', async () => {
    const res = await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: 'true' } }),
      siteContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(400);
    expect(body.code).toBe('validation_failed');
  });

  it('an excluded machine is refused a session', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, {
      enabled: true,
      excludedMachineIds: [MACHINE],
    });

    const res = await START_SESSION(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}/swoop/sessions`, {
        method: 'POST',
        body: { control: false, fp: FP },
      }),
      machineContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(403);
    expect(body.code).toBe('machine_excluded');
  });
});

describe('POST swoop/kill', () => {
  // The machines query belongs to the settings route; here the only collection
  // read is the machine's unended sessions, and most cases have none.
  beforeEach(() => {
    mocks.collectionGet.mockResolvedValue(querySnapshot([]));
  });

  it('kills over the worker and does not queue a command when it lands', async () => {
    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
    expect((body.data as { via: string }).via).toBe('signal');
    expect(commandWrites()).toHaveLength(0);
  });

  /**
   * A kill the operator it cut off could undo by reconnecting on a window they
   * already held would not be a kill, so the window closes first — before
   * either stop path has had its couple of seconds.
   */
  it('closes the machine step-up windows before it stops anything', async () => {
    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    const revocation = mocks.set.mock.calls.findIndex(
      ([payload]) => typeof payload === 'object' && payload !== null && 'revokedAt' in payload,
    );
    expect(revocation).toBeGreaterThanOrEqual(0);
    expect(mocks.set.mock.invocationCallOrder[revocation]).toBeLessThan(
      mockKill.mock.invocationCallOrder[0],
    );
  });

  it('still kills when the windows cannot be closed', async () => {
    mocks.set.mockRejectedValueOnce(new Error('firestore down'));

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
  });

  /**
   * The emergency stop has to be visible in the state an operator reads. A
   * record left `pending` also keeps answering as live to the revocation sweep,
   * which then re-kills a session that ended days ago on every membership
   * change.
   */
  it('closes the record it stops, naming the kill as the reason', async () => {
    stageSession();

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(endWrites()).toEqual([
      expect.objectContaining({ state: 'ended', endReason: 'killed', viewers: [] }),
    ]);
  });

  it('closes the record before it stops anything', async () => {
    stageSession();

    await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    // An ended record is itself the slowest of the three stops — the lease
    // route will not renew one — and both fast paths can throw, so it is closed
    // first or not at all.
    const close = mocks.set.mock.calls.findIndex(
      ([payload]) => (payload as Record<string, unknown>).state === 'ended',
    );
    expect(close).toBeGreaterThanOrEqual(0);
    expect(mocks.set.mock.invocationCallOrder[close]).toBeLessThan(
      mockKill.mock.invocationCallOrder[0],
    );
  });

  it('closes every unended record on the machine when no sid is named', async () => {
    mocks.collectionGet.mockResolvedValue(
      querySnapshot([
        { id: SID, data: { state: 'live', machineId: MACHINE, startedAt: 1 } },
        { id: OTHER_SID, data: { state: 'pending', machineId: MACHINE, startedAt: 1 } },
      ]),
    );

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: {} }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(endWrites()).toHaveLength(2);
    expect(mocks.where).toHaveBeenCalledWith('state', 'in', ['pending', 'live']);
  });

  it('leaves an already-ended record alone rather than restating why it ended', async () => {
    stageSession(SID, 'ended');

    await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(endWrites()).toEqual([]);
  });

  /**
   * The store merges, so ending a sid with no document would CREATE one — a
   * kill would become a way to grow the collection a document at a time.
   */
  it('never creates a record for a sid that has none', async () => {
    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(endWrites()).toEqual([]);
  });

  it('still kills when the record cannot be closed', async () => {
    stageSession();
    mocks.set
      .mockResolvedValueOnce(undefined) // the step-up revocation
      .mockRejectedValueOnce(new Error('firestore down')); // the record

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    // Killing is the safety control: a failure to record must never withhold
    // the stop.
    expect(res.status).toBe(200);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
  });

  it('falls back to the polled command when the worker reports no session', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'no_doorbell' });

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { via: string }).via).toBe('command');
    expect(commandWrites().map((c) => c.type)).toEqual(['swoop_kill']);
  });

  it('falls back when the worker is unreachable — the fast path being down is why you are killing', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'unreachable' });

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: {} }),
      machineContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as { via: string }).via).toBe('command');
    // No sid: kill whatever is running.
    expect(commandWrites()[0]).not.toHaveProperty('sid');
  });

  it('kills an offline machine over the command path', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'no_doorbell' });

    const res = await KILL(
      createMockRequest(killUrl(OFFLINE_MACHINE), { method: 'POST', body: {} }),
      machineContext(OFFLINE_MACHINE),
    );

    expect(res.status).toBe(200);
    expect(commandWrites().map((c) => c.machineId)).toEqual([OFFLINE_MACHINE]);
  });

  it('kills while the site has swoop switched off', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(mockKill).toHaveBeenCalled();
  });

  it('kills on a plan without owlette.swoop, which refuses starting a session', async () => {
    const ENV_KEYS = ['PLAN_ENFORCEMENT', 'TRIDANT_API_URL', 'TRIDANT_LICENSE_KEY'] as const;
    const savedEnv = ENV_KEYS.map((key) => process.env[key]);
    process.env.PLAN_ENFORCEMENT = 'on';
    process.env.TRIDANT_API_URL = 'https://tridant.test';
    process.env.TRIDANT_LICENSE_KEY = 'test-key';
    mockGetSiteEntitlements.mockResolvedValue({
      ok: true,
      resolved: false,
      standing: 'expired',
      inGoodStanding: false,
      ent: { 'owlette.control': '0', 'owlette.swoop': '0' },
      epoch: 0,
    });
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: true });

    try {
      const start = await START_SESSION(
        createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}/swoop/sessions`, {
          method: 'POST',
          body: { control: false, fp: FP },
        }),
        machineContext(),
      );
      expect(start.status).toBe(402);

      const res = await KILL(
        createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
        machineContext(),
      );
      expect(res.status).toBe(200);
      expect(mockKill).toHaveBeenCalled();
    } finally {
      ENV_KEYS.forEach((key, i) => {
        if (savedEnv[i] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[i];
      });
    }
  });

  it('a member cannot kill another viewer session', async () => {
    signIn(MEMBER);

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(403);
    expect(mockKill).not.toHaveBeenCalled();
  });

  // a kill ends everyone's sessions on the machine and closes every step-up
  // window there. that administers the site's swoop, so a swoop mode never
  // reaches it.
  it('a member set to control cannot kill, and nothing is stopped or closed', async () => {
    seedMember(SITE, MEMBER, 'member', { swoop: 'control' });
    signIn(MEMBER);

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('capability_missing');
    expect(mockKill).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('positive control: an admin held to view still kills', async () => {
    seedMember(SITE, ADMIN, 'admin', { swoop: 'view' });

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(200);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
  });

  it('refuses a sid that is not an opaque id', async () => {
    const res = await KILL(
      createMockRequest(killUrl(), {
        method: 'POST',
        body: { sid: 'https://evil.example/bundle.json' },
      }),
      machineContext(),
    );

    expect(res.status).toBe(400);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('404s a machine neither path can reach', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'no_doorbell' });
    staged.set(`sites/${SITE}/machines/${MACHINE}`, null);

    const res = await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    expect(res.status).toBe(404);
  });
});

// kill ends everyone's sessions on a machine and closes every step-up window
// there, and the settings decide swoop for the whole site. both sit on
// SWOOP_SETTINGS_MANAGE, which no machine scope reaches (ADR 0016).
describe('swoop kill and settings — a machine scope', () => {
  const OTHER_MACHINE = 'machine-2';

  /** narrows `uid`'s row to `machineIds`, as the members api writes a machine scope. */
  const limitTo = (uid: string, machineIds: string[]): void => {
    const key = `${SITE}/${uid}`;
    mocks.memberDocs.set(key, { ...mocks.memberDocs.get(key), machineIds });
  };

  const denyReasons = () =>
    (writeAuditEntry.mock.calls as [string, { outcome?: string; denyReason?: string }][])
      .filter(([, entry]) => entry.outcome === 'deny')
      .map(([, entry]) => entry.denyReason);

  // the other machine is on the site, so only the scope can refuse it
  beforeEach(() => staged.set(`sites/${SITE}/machines/${OTHER_MACHINE}`, live()));

  describe.each([
    ['a scoped admin', ADMIN, 'admin', {}],
    ['a scoped member set to control', MEMBER, 'member', { swoop: 'control' }],
  ] as const)('%s', (_who, uid, role, extra) => {
    beforeEach(() => {
      seedMember(SITE, uid, role, extra);
      limitTo(uid, [MACHINE]);
      signIn(uid);
    });

    it('cannot kill on the machine in their scope, and nothing is stopped or closed', async () => {
      stageSession();

      const res = await KILL(
        createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
        machineContext(),
      );

      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('capability_missing');
      expect(denyReasons()).toEqual(['machine_scope_site_wide']);
      expect(mockKill).not.toHaveBeenCalled();
      expect(mocks.set).not.toHaveBeenCalled();
    });

    it('gets 404 on another machine, and nothing is stopped or closed', async () => {
      const res = await KILL(
        createMockRequest(killUrl(OTHER_MACHINE), { method: 'POST', body: { sid: SID } }),
        machineContext(OTHER_MACHINE),
      );

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ detail: 'machine not found or no access' });
      expect(denyReasons()).toEqual(['machine_out_of_scope']);
      expect(mockKill).not.toHaveBeenCalled();
      expect(mocks.set).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['GET', () => GET(createMockRequest(settingsUrl()), siteContext())],
    [
      'PATCH',
      () => PATCH(createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }), siteContext()),
    ],
  ] as const)('a scoped admin cannot %s the swoop settings', async (_verb, call) => {
    limitTo(ADMIN, [MACHINE]);

    const res = await call();

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('capability_missing');
    expect(denyReasons()).toEqual(['machine_scope_site_wide']);
    expect(mocks.set).not.toHaveBeenCalled();
    expect(commandWrites()).toHaveLength(0);
  });
});

describe('the enqueued command document', () => {
  const ENVELOPE = [
    'type',
    'siteId',
    'machineId',
    'timestamp',
    'status',
    'queuedBy',
    'createdAt',
    'expiresAt',
    'auditCorrelationId',
  ];

  it('carries exactly the contract for swoop_kill — sid and the envelope, nothing else', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'no_doorbell' });

    await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );

    const command = commandWrites()[0];
    expect(Object.keys(command).sort()).toEqual([...ENVELOPE, 'sid'].sort());
    expect(command.sid).toBe(SID);
    expect(command.queuedBy).toBe(`user:${ADMIN}`);
  });

  it('carries exactly the contract for swoop_refresh — the envelope and no sid', async () => {
    await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );

    const command = commandWrites()[0];
    // Same contract minus the sid: `swoop_refresh` names no session.
    expect(Object.keys(command).sort()).toEqual([...ENVELOPE].sort());
    expect(command.auditCorrelationId).toBe('corr-test');
  });

  it('carries no bundle, jwt, key, turn credential or url', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'no_doorbell' });

    await KILL(
      createMockRequest(killUrl(), { method: 'POST', body: { sid: SID } }),
      machineContext(),
    );
    await PATCH(
      createMockRequest(settingsUrl(), { method: 'PATCH', body: { enabled: true } }),
      siteContext(),
    );

    for (const command of commandWrites()) {
      const serialized = JSON.stringify(command);
      expect(serialized).not.toMatch(/https?:|wss?:|turn:|stun:/i);
      expect(serialized).not.toMatch(/bundle|jwt|token|secret|credential|\bkey\b/i);
    }
  });
});
