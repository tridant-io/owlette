/** @jest-environment node */

/**
 * Http-shape coverage for the user-facing swoop session endpoints:
 *
 *   POST   /api/sites/{siteId}/machines/{machineId}/swoop/sessions
 *   GET    /api/sites/{siteId}/machines/{machineId}/swoop/sessions/{sessionId}
 *   DELETE /api/sites/{siteId}/machines/{machineId}/swoop/sessions/{sessionId}
 *   POST   /api/sites/{siteId}/machines/{machineId}/swoop/sessions/{sessionId}/kick
 *
 * The real `authorizedSiteHandler` runs here — the api-key, membership and
 * capability answers are the wrapper's, and mocking it away would prove nothing
 * about the route.
 */

import { generateKeyPairSync } from 'crypto';
import { NextRequest } from 'next/server';
import { createMockRequest, parseResponse } from '../helpers/utils';
import { CORE_ENTITLEMENTS, FREE_ENTITLEMENTS, enforcePlans, stopEnforcingPlans } from '../helpers/planEnforcement';
import {
  mocks,
  mockDbFactory,
  docSnapshot,
  querySnapshot,
  seedMember,
  seedSiteOwner,
  apiKeyAuth,
  SITE_OWNER,
} from '../helpers/firestore-mock';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

type MockTxRef = { get: () => unknown; set: (...a: unknown[]) => unknown };
// transactions run one at a time, as Firestore serializes two over the same documents
let mockTxQueue: Promise<unknown> = Promise.resolve();
jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    ...mockDbFactory(),
    // the verified-network write reads then writes on the same doc mocks, and
    // its writes land, or fail, at commit
    runTransaction: (fn: (tx: unknown) => unknown) => {
      const run = mockTxQueue.then(async () => {
        const writes: unknown[] = [];
        const result = await fn({
          get: (ref: MockTxRef) => ref.get(),
          set: (ref: MockTxRef, ...a: unknown[]) => {
            writes.push(ref.set(...a));
          },
        });
        await Promise.all(writes);
        return result;
      });
      mockTxQueue = run.catch(() => undefined);
      return run;
    },
  }),
  getAdminAuth: () => ({ verifyIdToken: jest.fn().mockRejectedValue(new Error('n/a')) }),
}));

const mockSendEmail = jest.fn(async (..._a: unknown[]) => ({ error: null }));
jest.mock('@/lib/resendClient.server', () => ({
  ...jest.requireActual('@/lib/resendClient.server'),
  getResend: () => ({ emails: { send: (...a: unknown[]) => mockSendEmail(...a) } }),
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
const writeAuditEntryBlocking = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('@/lib/auditLog.server', () => ({
  generateCorrelationId: jest.fn(() => 'corr-test'),
  writeAuditEntry: (...a: unknown[]) => writeAuditEntry(...a),
  writeAuditEntryBlocking: (...a: unknown[]) => writeAuditEntryBlocking(...a),
}));

jest.mock('@/lib/rateLimit.server', () => ({
  checkRateLimit: jest.fn(async () => ({ ok: true })),
  rateLimitHeaders: jest.fn(() => ({})),
}));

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

/**
 * The login session behind the request. The window is keyed on (user, machine)
 * so a reload can reuse it, and the route reads this for the one fact that
 * gates that reuse: did THIS session pass a ceremony of its own. The predicate
 * is the real one — a stub would prove nothing about which satisfier counts —
 * and only the cookie plumbing around it is replaced.
 */
const mockLogin: {
  userId: string;
  expiresAt: number;
  mfaSatisfiedBy?: string;
  mfaCompletedAt?: number;
  mfaNetwork?: string;
} = {
  userId: '',
  expiresAt: 0,
};
const mockMarkCeremony = jest.fn(async (userId: string) => {
  if (mockLogin.userId === userId) mockLogin.mfaSatisfiedBy = 'challenge';
});
jest.mock('@/lib/sessionManager.server', () => ({
  getSessionFromRequest: jest.fn(async () => mockLogin),
  sessionPassedMfaCeremony: jest.requireActual('@/lib/sessionManager.server')
    .sessionPassedMfaCeremony,
  markSessionMfaCeremony: (...a: unknown[]) => mockMarkCeremony(...(a as [string])),
}));

const mfaFactors = { totp: false, passkeys: 0 };
jest.mock('@/lib/mfaFactors.server', () => ({
  readMfaFactors: jest.fn(async () => mfaFactors),
  deriveMfaEnrolled: (f: { totp: boolean; passkeys: number }) => f.totp || f.passkeys > 0,
}));

const mockVerifyMfaProof = jest.fn();
jest.mock('@/lib/mfaProof.server', () => {
  const actual = jest.requireActual('@/lib/mfaProof.server');
  return { ...actual, verifyMfaProof: (...a: unknown[]) => mockVerifyMfaProof(...a) };
});

const mockRing = jest.fn(async () => ({ ok: true }));
const mockKill = jest.fn(async () => ({ ok: true }));
jest.mock('@/lib/swoop/signal.server', () => ({
  ringDoorbell: (...a: unknown[]) => mockRing(...a),
  killSession: (...a: unknown[]) => mockKill(...a),
}));

jest.mock('@/lib/swoop/turn.server', () => ({
  ...jest.requireActual('@/lib/swoop/turn.server'),
  mintTurnCredentials: jest.fn(async () => ({ ok: false, reason: 'not_configured' })),
}));

// read only while a suite enforces plans (`enforcePlans`)
const mockGetSiteEntitlements = jest.fn();
jest.mock('@/lib/tridantEntitlements.server', () => ({
  getSiteEntitlements: (siteId: string) => mockGetSiteEntitlements(siteId),
}));

import { POST } from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/sessions/route';
import {
  GET,
  DELETE,
} from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/sessions/[sessionId]/route';
import { POST as KICK } from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/sessions/[sessionId]/kick/route';
import { stepUpMachineBinding } from '@/lib/swoop/policy.server';
import { mintContinuity, parseContinuity } from '@/lib/swoop/continuity.server';
import { viewerKeyForResponse } from '@/lib/swoop/keys.server';
import { STUN_ONLY, mintTurnCredentials } from '@/lib/swoop/turn.server';
import logger from '@/lib/logger';
import { ApiAuthError } from '@/lib/apiAuth.server';
import { checkRateLimit } from '@/lib/rateLimit.server';

const SITE = 'site-a';
const MACHINE = 'machine-1';
const ADMIN = 'user-admin';
const MEMBER = 'user-member';
const FP = 'sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const SID = 'sid0000000000000000000000000001';
const DAY_SEC = 24 * 60 * 60;

/** a machine doc as a running agent keeps it: the flag, and a heartbeat in seconds */
const live = () => ({ online: true, lastHeartbeat: Math.floor(Date.now() / 1000) });

/** Documents the route reads, keyed by their full Firestore path. */
const staged = new Map<string, Record<string, unknown> | null>();

function keypair(): { priv: string; pub: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16).toString('base64url'),
    pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url'),
  };
}
const KEYS = keypair();

function url(path = ''): string {
  return `http://localhost/api/sites/${SITE}/machines/${MACHINE}/swoop/sessions${path}`;
}

function routeContext(sessionId?: string) {
  return {
    params: Promise.resolve({ siteId: SITE, machineId: MACHINE, ...(sessionId ? { sessionId } : {}) }),
  };
}

/**
 * Sign in, and say how this login session came to be MFA-verified.
 * `device-trust` is the 30-day cookie: verified, `mfaCompletedAt = now`, and no
 * ceremony behind any of it. A ceremony sign-in happened an hour ago unless a
 * test says otherwise, so it is too old to stand in for the step-up.
 */
function signIn(userId: string, satisfiedBy?: 'challenge' | 'device-trust', signedInAgoMs?: number): void {
  mockResolveAuth.mockResolvedValue({ userId, keyContext: null });
  mockLogin.userId = userId;
  mockLogin.expiresAt = Date.now() + 86_400_000;
  mockLogin.mfaSatisfiedBy = satisfiedBy ?? 'challenge';
  mockLogin.mfaCompletedAt =
    Date.now() - (signedInAgoMs ?? (satisfiedBy === 'device-trust' ? 0 : 3_600_000));
  delete mockLogin.mfaNetwork;
}

/** the swoop commands this run queued, whatever the route that wrote them. */
function queuedCommands(type: string): Array<Record<string, unknown>> {
  return mocks.set.mock.calls
    .flatMap(([payload]) => Object.entries(payload as Record<string, unknown>))
    .filter(([key]) => key.startsWith('cmd_'))
    .map(([, command]) => command as Record<string, unknown>)
    .filter((command) => command.type === type);
}

const PREVIOUS_SID = 'sid0000000000000000000000000009';
const PREVIOUS_VIEWER = 'viewer00000000000000000000009';

/**
 * this tab's last control session, ended for a transient reason and written as
 * the store leaves an ended record: no viewer rows, and the tab's viewer's
 * continuity grant. returns the token the tab holds.
 */
function stageContinuedSession(): { token: string } {
  const continuity = mintContinuity(PREVIOUS_SID);
  staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${PREVIOUS_SID}`, {
    sid: PREVIOUS_SID,
    state: 'ended',
    createdBy: `user:${ADMIN}`,
    startedAt: Date.now() - 3_600_000,
    viewers: [],
    endReason: 'lease_expired',
    continuity: { [PREVIOUS_VIEWER]: { uid: ADMIN, hash: continuity.hash } },
  });
  return { token: continuity.token };
}

function continuityRequest(token: string) {
  return createMockRequest(url(), {
    method: 'POST',
    body: { control: true, fp: FP, continuity: token },
  });
}

/** every payload this run wrote with `set`, whatever the document. */
function setPayloads(): Array<Record<string, unknown>> {
  return mocks.set.mock.calls.map(([payload]) => payload as Record<string, unknown>);
}

/** whether any write this run marked a continuity grant spent. */
function continuitySpent(): boolean {
  return setPayloads().some((payload) =>
    Object.values((payload.continuity ?? {}) as Record<string, { usedAt?: unknown }>).some(
      (grant) => typeof grant.usedAt === 'number',
    ),
  );
}

const SESSIONS_PATH = `sites/${SITE}/machines/${MACHINE}/swoop_sessions/`;
const LIVE_SID = 'sid000000000000000000000000000a';
const SEATED = 'viewer0000000000000000000000a';

/**
 * a viewer's row as the store keeps it. its lease runs five minutes from its
 * last renewal, or from its join while it has not renewed (`renewedAgoMs: null`).
 */
function seat(
  uid: string,
  opts: { viewerId?: string; ctl?: boolean; joinedAgoMs?: number; renewedAgoMs?: number | null } = {},
): Record<string, unknown> {
  const now = Date.now();
  const joinedAt = now - (opts.joinedAgoMs ?? 10 * 60_000);
  const renewedAt = opts.renewedAgoMs === null ? undefined : now - (opts.renewedAgoMs ?? 60_000);
  return {
    viewerId: opts.viewerId ?? SEATED,
    uid,
    ctl: opts.ctl ?? false,
    joinedAt,
    leaseExpiresAt: (renewedAt ?? joinedAt) + 300_000,
    ...(renewedAt !== undefined ? { renewedAt } : {}),
  };
}

/** a session already on the machine: by default ten minutes old, with the admin in control and renewing. */
function stageLiveSession(data: Record<string, unknown> = {}, sid = LIVE_SID): void {
  staged.set(`${SESSIONS_PATH}${sid}`, {
    sid,
    siteId: SITE,
    machineId: MACHINE,
    state: 'pending',
    createdBy: `user:${ADMIN}`,
    startedAt: Date.now() - 10 * 60_000,
    viewers: [seat(ADMIN, { ctl: true })],
    ...data,
  });
}

/** the machine's unended sessions, as its `state in [pending, live]` query answers. */
function unendedMachineSessions() {
  return querySnapshot(
    [...staged.entries()]
      .filter(([path, data]) => path.startsWith(SESSIONS_PATH) && data !== null && data.state !== 'ended')
      .map(([path, data]) => ({ id: path.slice(SESSIONS_PATH.length), data: data! })),
  );
}

/** a viewer token's claims, read without verifying it. */
function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** A ceremony this user already ran, `openedAt` ms ago, for one machine. */
function openWindow(userId: string, machineId = MACHINE, openedAgoMs = 0): void {
  const binding = stepUpMachineBinding({ userId, siteId: SITE, machineId });
  const openedAt = Date.now() - openedAgoMs;
  staged.set(`users/${userId}/swoop_step_up/${binding}`, {
    openedAt,
    expiresAt: openedAt + 600_000,
    factorUsed: 'totp',
  });
}

beforeEach(() => {
  process.env.SWOOP_JWT_PRIVATE_KEY = KEYS.priv;
  process.env.SWOOP_JWT_PUBLIC_KEY = KEYS.pub;
  process.env.SWOOP_JWT_KID = 'kid-current';
  process.env.SWOOP_SESSION_MASTER_KEY = 'test-master-key-not-a-real-secret-0123456789';
  process.env.SWOOP_SIGNAL_URL = 'https://swoop-signal.example.workers.dev';

  capabilityEnforcement.value = true;
  mfaFactors.totp = true;
  mfaFactors.passkeys = 0;
  mockRing.mockResolvedValue({ ok: true });
  mockKill.mockResolvedValue({ ok: true });
  mockVerifyMfaProof.mockResolvedValue({ ok: true, factorUsed: 'totp' });
  writeAuditEntryBlocking.mockResolvedValue(undefined);

  staged.clear();
  staged.set(`sites/${SITE}/settings/swoop`, { enabled: true });
  staged.set(`sites/${SITE}/machines/${MACHINE}`, live());
  mocks.get.mockImplementation((path: string) =>
    Promise.resolve(docSnapshot(path.split('/').pop() ?? '', staged.get(path) ?? null)),
  );
  mocks.collectionGet.mockImplementation(async () => unendedMachineSessions());
  // a test that writes through to `staged` must not carry that into the next one
  mocks.set.mockResolvedValue(undefined);

  seedSiteOwner(SITE);
  seedMember(SITE, ADMIN, 'admin');
  seedMember(SITE, MEMBER, 'member');
  signIn(ADMIN);
});

describe('POST swoop/sessions', () => {
  it('refuses an api-key caller with 403 api_key_not_permitted', async () => {
    mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER));

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(403);
    expect(body.code).toBe('api_key_not_permitted');
  });

  it('refuses a proof-less control request with 401 step_up_required', async () => {
    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('refuses a zero-factor account rather than waving its proof through', async () => {
    mfaFactors.totp = false;
    mfaFactors.passkeys = 0;

    const res = await POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, mfaProof: { code: '123456' } },
      }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(mockVerifyMfaProof).not.toHaveBeenCalled();
  });

  it('with capability_enforcement false, a member without MACHINE_REMOTE_CONTROL still never gets control', async () => {
    capabilityEnforcement.value = false;
    signIn(MEMBER);
    openWindow(MEMBER);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    // The kill switch does not reach swoop's capabilities
    // (`BYPASS_EXEMPT_CAPABILITIES`): the control ask is answered as the watch
    // the member holds, under the watch bar, and never as control.
    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(false);
    expect(writeAuditEntryBlocking).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'allow', capability: 'MACHINE_REMOTE_VIEW', enforcementBypassed: false }),
    );
  });

  it('with capability_enforcement false, a member set to none is still refused for capability_missing', async () => {
    capabilityEnforcement.value = false;
    seedMember(SITE, MEMBER, 'member', { swoop: 'none' });
    signIn(MEMBER);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    // the wrapper answers before the handler, and the reason is on the deny
    // audit rather than in the problem body.
    expect(res.status).toBe(403);
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'capability_missing' }),
    );
  });

  it('refuses a request with no fp with 400', async () => {
    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(400);
    expect(body.code).toBe('validation_failed');
  });

  it('refuses a non-member with 404', async () => {
    signIn('user-stranger');
    mocks.userDocs.set('user-stranger', { email: 'x@example.test', role: 'member', sites: [] });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(404);
  });

  it('refuses a watch request when the site has swoop off', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(403);
    expect(body.code).toBe('swoop_disabled');
  });

  it('refuses an offline machine with 409 and never rings it', async () => {
    staged.set(`sites/${SITE}/machines/${MACHINE}`, { online: false });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(409);
    expect(body.code).toBe('machine_offline');
    expect(mockRing).not.toHaveBeenCalled();
  });

  // the dashboard's reading (lib/machineOnline.ts): an agent that died leaves the
  // flag true, and an asleep machine cannot take a session
  it.each([
    ['an agent that died with its flag stuck online', { online: true, lastHeartbeat: Math.floor(Date.now() / 1000) - 18 * DAY_SEC }],
    ['an asleep machine', { ...live(), asleep: true }],
  ])('refuses %s with the offline 409 and never rings it', async (_label, machine) => {
    staged.set(`sites/${SITE}/machines/${MACHINE}`, machine);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(409);
    expect(body).toMatchObject({
      code: 'machine_offline',
      detail: 'this machine is offline; swoop cannot reach it until it reconnects.',
    });
    expect(mockRing).not.toHaveBeenCalled();
  });

  // the page's backstop for a machine that left the site: from its own tray, or a stale link.
  it('refuses a machine that is not in the site with 404 machine_not_found, and never rings it', async () => {
    staged.delete(`sites/${SITE}/machines/${MACHINE}`);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(404);
    expect(body.code).toBe('machine_not_found');
    expect(mockRing).not.toHaveBeenCalled();
  });

  it('reads the request body exactly once and never through a clone', async () => {
    // production saw "could not read request body" now and then: the route
    // peeked at `control` on a clone and the handler read the original again,
    // two reads of one streamed body. a request that refuses to be cloned and
    // counts its reads is the contract.
    openWindow(ADMIN);
    const request = createMockRequest(url(), {
      method: 'POST',
      body: { control: true, fp: FP, clientCaps: { codecs: ['h264'] } },
    });
    let reads = 0;
    const text = request.text.bind(request);
    request.text = async () => {
      reads += 1;
      return text();
    };
    request.clone = () => {
      throw new Error('cloned');
    };

    const res = await POST(request, routeContext());
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    expect(reads).toBe(1);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
  });

  it('creates a control session, rings the sid alone and returns k but never K_session', async () => {
    openWindow(ADMIN);

    const res = await POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, clientCaps: { codecs: ['h264'] } },
      }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    const data = body.data as Record<string, unknown>;
    expect(typeof data.sid).toBe('string');
    expect(data.sid).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(data.ctl).toBe(true);
    expect(typeof data.viewerJwt).toBe('string');
    expect(typeof data.k).toBe('string');
    expect(data.signalUrl).toBe(
      `wss://swoop-signal.example.workers.dev/v1/room/${SITE}/${MACHINE}`,
    );
    expect(Object.keys(data)).not.toContain('sessionKey');
    expect(JSON.stringify(body)).not.toContain('K_session');
    // No secret ever reaches a url.
    expect(String(data.signalUrl)).not.toContain(String(data.viewerJwt));
    expect(String(data.signalUrl)).not.toContain(String(data.k));

    expect(mockRing).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: data.sid });

    // The fallback command is a notification, not a carrier (plan.md D9): every
    // site member can read it, so it holds the sid and the envelope, nothing else.
    const commandWrite = mocks.set.mock.calls.find(([payload]) =>
      Object.keys(payload as object).some((key) => key.startsWith('cmd_')),
    );
    expect(commandWrite).toBeDefined();
    const command = Object.values(
      commandWrite?.[0] as Record<string, Record<string, unknown>>,
    )[0];
    expect(command.type).toBe('swoop_session_requested');
    expect(command.sid).toBe(data.sid);
    const serialized = JSON.stringify(command);
    expect(serialized).not.toContain(String(data.viewerJwt));
    expect(serialized).not.toContain(String(data.k));
  });

  // PROTOCOL.md §10: the host sends nothing until a first lease verifies, and
  // asked of the lease route once `swoop-control` opened it cost a round trip.
  it('hands over the first lease with the grant: the connect token claims under a jti of its own', async () => {
    openWindow(ADMIN);

    const { status, body } = await parseResponse(
      await POST(createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }), routeContext()),
    );

    expect(status).toBe(201);
    const data = body.data as Record<string, unknown>;
    expect(typeof data.leaseJwt).toBe('string');
    const connect = claimsOf(String(data.viewerJwt));
    const lease = claimsOf(String(data.leaseJwt));
    const { jti: connectJti, iat: _connectIat, exp: _connectExp, ...connectRest } = connect;
    const { jti: leaseJti, iat: _leaseIat, exp: _leaseExp, ...leaseRest } = lease;
    expect(leaseRest).toEqual(connectRest);
    expect(lease).toMatchObject({ sid: data.sid, viewer: data.viewerId, uid: ADMIN, ctl: true, fp: FP });
    expect(leaseJti).not.toBe(connectJti);
    // a member-readable document must never carry it
    for (const command of queuedCommands('swoop_session_requested')) {
      expect(JSON.stringify(command)).not.toContain(String(data.leaseJwt));
    }
  });

  it('hands a watch grant its first lease too, held to watching', async () => {
    const { status, body } = await parseResponse(
      await POST(createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }), routeContext()),
    );

    expect(status).toBe(201);
    expect(claimsOf(String((body.data as Record<string, unknown>).leaseJwt))).toMatchObject({ ctl: false, fp: FP });
  });

  it('reads the machine once: the queued command decides on the document the route read', async () => {
    openWindow(ADMIN);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(201);
    expect(queuedCommands('swoop_session_requested')).toHaveLength(1);
    expect(mocks.get.mock.calls.filter(([path]) => path === `sites/${SITE}/machines/${MACHINE}`)).toHaveLength(1);
  });

  it('still returns the session when the doorbell ring fails', async () => {
    openWindow(ADMIN);
    mockRing.mockResolvedValue({ ok: false, reason: 'unreachable' });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(201);
  });

  /**
   * the queued command is the one durable ask: a ring misses an agent whose
   * doorbell is reconnecting, and a ring still in flight dies with the process
   * on a deploy. so the answer waits for the command to be written, and for
   * the ring only a moment.
   */
  describe('the notifications', () => {
    /** a promise that settles only when told, and a POST raced against a second of waiting. */
    const held = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      return { promise, release };
    };
    const answered = async (request: Promise<Response>) =>
      Promise.race([request, new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 1000))]);
    const ringWarnings = (warn: jest.SpyInstance) =>
      warn.mock.calls.filter(([message]) => String(message).includes('doorbell ring failed'));

    it('waits for the queued command to be written before it answers', async () => {
      const write = held();
      mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
        if (Object.keys(payload).some((key) => key.startsWith('cmd_'))) await write.promise;
      });

      const request = POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(await answered(request)).toBe('waiting');
      expect(queuedCommands('swoop_session_requested')).toHaveLength(1);
      write.release();
      expect((await request).status).toBe(201);
    });

    it('still answers 201 when the command cannot be queued, and says so', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
        if (Object.keys(payload).some((key) => key.startsWith('cmd_'))) throw new Error('unavailable');
      });

      const res = await POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(res.status).toBe(201);
      expect(warn.mock.calls.filter(([message]) => String(message).includes('could not be queued'))).toHaveLength(1);
      warn.mockRestore();
    });

    it('waits on the doorbell ring only a moment, having started it after the grant was recorded', async () => {
      const ring = held();
      mockRing.mockImplementation(async () => {
        await ring.promise;
        return { ok: true };
      });

      const res = await answered(
        POST(createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }), routeContext()),
      );

      expect(res).not.toBe('waiting');
      expect((res as Response).status).toBe(201);
      expect(mockRing).toHaveBeenCalledTimes(1);
      const recorded = writeAuditEntryBlocking.mock.invocationCallOrder.at(-1)!;
      expect(mockRing.mock.invocationCallOrder[0]).toBeGreaterThan(recorded);
      ring.release();
    });

    it('starts the ring and the command together: neither waits for the other', async () => {
      const ring = held();
      mockRing.mockImplementation(async () => {
        await ring.promise;
        return { ok: true };
      });
      const write = held();
      mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
        if (Object.keys(payload).some((key) => key.startsWith('cmd_'))) await write.promise;
      });

      const request = POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(await answered(request)).toBe('waiting');
      expect(mockRing).toHaveBeenCalledTimes(1);
      expect(queuedCommands('swoop_session_requested')).toHaveLength(1);
      ring.release();
      write.release();
      expect((await request).status).toBe(201);
    });

    it('logs a ring that fails after the answer has gone', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const ring = held();
      mockRing.mockImplementation(async () => {
        await ring.promise;
        return { ok: false, reason: 'no_doorbell' };
      });

      const res = await POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(res.status).toBe(201);
      expect(ringWarnings(warn)).toHaveLength(0);
      ring.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(ringWarnings(warn)).toEqual([
        [expect.any(String), expect.objectContaining({ data: { siteId: SITE, machineId: MACHINE, reason: 'no_doorbell' } })],
      ]);
      warn.mockRestore();
    });

    it('asks for the relay credentials beside the entry and its record, not after them', async () => {
      const res = await POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(res.status).toBe(201);
      const minted = jest.mocked(mintTurnCredentials).mock.invocationCallOrder[0];
      const recorded = writeAuditEntryBlocking.mock.invocationCallOrder.at(-1)!;
      expect(minted).toBeLessThan(recorded);
    });

    it('mints no relay credentials for a machine it refuses as offline', async () => {
      staged.set(`sites/${SITE}/machines/${MACHINE}`, { online: false, lastHeartbeat: 0 });

      const res = await POST(
        createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
        routeContext(),
      );

      expect(res.status).toBe(409);
      expect(mintTurnCredentials).not.toHaveBeenCalled();
    });
  });

  /**
   * the count and seats mirrored onto the machine are a badge, recounted whole
   * at every session event, so the answer does not wait for them. the recount
   * is made once the session is on the record, never beside a seat that may
   * still be given up: that give-up recounts too, and the two could land in
   * either order.
   */
  describe('the viewer count on the machine', () => {
    const watch = () =>
      POST(createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }), routeContext());
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('answers without waiting for the recount', async () => {
      // never lands
      mocks.update.mockImplementationOnce(() => new Promise(() => undefined));

      const res = await Promise.race([watch(), settle().then(() => settle()).then(() => 'waiting' as const)]);

      expect(res).not.toBe('waiting');
      expect((res as Response).status).toBe(201);
      expect(mocks.update.mock.calls).toEqual([[{ swoopViewers: expect.any(Number), swoopSeats: expect.any(Array) }]]);
    });

    it('recounts once the session is on the record, and not before', async () => {
      let record!: () => void;
      const recorded = new Promise<void>((resolve) => (record = resolve));
      writeAuditEntryBlocking.mockImplementation(async (...args: unknown[]) => {
        const entry = args[1] as { metadata?: { event?: string } } | undefined;
        if (entry?.metadata?.event === 'session_started') await recorded;
        return undefined;
      });

      const request = watch();
      await settle();
      expect(mocks.update).not.toHaveBeenCalled();

      record();
      expect((await request).status).toBe(201);
      await settle();
      expect(mocks.update).toHaveBeenCalledTimes(1);
    });
  });

  it('offers stun only when turn is not configured', async () => {
    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).iceServers).toEqual(STUN_ONLY);
  });

  it('passes the minted ice servers through unchanged when turn is configured', async () => {
    const minted = [
      { urls: ['stun:stun.cloudflare.com:3478'] },
      {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
        username: 'turn-user',
        credential: 'turn-credential',
      },
    ];
    jest.mocked(mintTurnCredentials).mockResolvedValueOnce({
      ok: true,
      iceServers: minted,
      username: 'turn-user',
      expiresAt: Date.now() + 60_000,
    });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).iceServers).toEqual(minted);
    expect(mintTurnCredentials).toHaveBeenCalledWith({ siteId: SITE });
  });

  it('opens the window from a live proof and grants control in the same request', async () => {
    const res = await POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, mfaProof: { code: '123456' } },
      }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(mockVerifyMfaProof).toHaveBeenCalledTimes(1);
  });

  /**
   * The bug: every page reload ends the swoop session and starts a new one, and
   * the window used to be bound to the LOGIN session — whose binding moved on
   * every re-POST of /api/auth/session — so each new swoop session demanded a
   * fresh ceremony. Two control sessions in a row, no proof in either, is the
   * reload the operator actually does.
   */
  it('lets a ceremony-backed session reconnect inside the window with no fresh proof', async () => {
    openWindow(ADMIN, MACHINE, 60_000);

    for (const _attempt of [1, 2]) {
      const res = await POST(
        createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
        routeContext(),
      );
      const { status, body } = await parseResponse(res);
      expect(status).toBe(201);
      expect((body.data as Record<string, unknown>).ctl).toBe(true);
    }
    expect(mockVerifyMfaProof).not.toHaveBeenCalled();
  });

  it('refuses a reconnect once the window has lapsed', async () => {
    openWindow(ADMIN, MACHINE, 11 * 60_000);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('does not carry a window from one machine to another', async () => {
    openWindow(ADMIN, 'machine-2');

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('does not let one operator take control on another operator window', async () => {
    // Both hold MACHINE_REMOTE_CONTROL; only the owner ran the ceremony.
    openWindow(SITE_OWNER);
    signIn(ADMIN);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('refuses an open window held by an account that has lost its last factor', async () => {
    openWindow(ADMIN);
    mfaFactors.totp = false;
    mfaFactors.passkeys = 0;

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('refuses an api-key caller holding an open window', async () => {
    openWindow(SITE_OWNER);
    mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER));

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(403);
    expect(body.code).toBe('api_key_not_permitted');
  });

  /**
   * plan.md D10: step-up is a live proof and never a freshness timestamp,
   * because the 30-day device-trust cookie births sessions with
   * `mfaCompletedAt = now`. Keying the window on (user, machine) must not hand
   * such a session a window somebody else's ceremony opened.
   */
  it('prompts a device-trust-born session even inside a live window', async () => {
    openWindow(ADMIN, MACHINE, 60_000);
    signIn(ADMIN, 'device-trust');

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('prompts a session that predates the satisfier being recorded', async () => {
    openWindow(ADMIN, MACHINE, 60_000);
    signIn(ADMIN);
    delete mockLogin.mfaSatisfiedBy;

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  /**
   * And the way back: one ceremony is recorded on the session that ran it, so
   * that operator's own reloads cost nothing for the rest of the 7 days.
   */
  it('covers a device-trust session reloads once it has run the ceremony itself', async () => {
    signIn(ADMIN, 'device-trust');
    // The window the ceremony opens. `mocks.set` does not feed `mocks.get`, so
    // the document it writes is staged rather than round-tripped.
    openWindow(ADMIN);

    const first = await POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, mfaProof: { code: '123456' } },
      }),
      routeContext(),
    );
    expect(first.status).toBe(201);
    expect(mockMarkCeremony).toHaveBeenCalledWith(ADMIN);

    const second = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(second);

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(mockVerifyMfaProof).toHaveBeenCalledTimes(1);
  });

  // the tab's own reconnect after a lost path: the record it names ended as the
  // store leaves it, with no viewer row, and this login ran no ceremony of its own.
  it('carries control to the next session from a continuity token, with no proof', async () => {
    signIn(ADMIN, 'device-trust');
    const continuity = stageContinuedSession();

    const res = await POST(continuityRequest(continuity.token), routeContext());
    const { status, body } = await parseResponse(res);

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(mockVerifyMfaProof).not.toHaveBeenCalled();
    expect(continuitySpent()).toBe(true);
  });

  // a reconnecting tab is the grant that is waited on most: the machine is told
  // as soon as the session is on the record, not a round trip later.
  it('rings and queues the command while the continuity token is being spent', async () => {
    signIn(ADMIN, 'device-trust');
    const continuity = stageContinuedSession();
    let spend!: () => void;
    const spent = new Promise<void>((resolve) => (spend = resolve));
    mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
      const grants = Object.values((payload.continuity ?? {}) as Record<string, { usedAt?: unknown }>);
      if (grants.some((grant) => typeof grant.usedAt === 'number')) await spent;
    });

    const request = POST(continuityRequest(continuity.token), routeContext());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(continuitySpent()).toBe(true);
    expect(mockRing).toHaveBeenCalledTimes(1);
    expect(mockRing.mock.invocationCallOrder[0]).toBeGreaterThan(writeAuditEntryBlocking.mock.invocationCallOrder.at(-1)!);
    expect(queuedCommands('swoop_session_requested')).toHaveLength(1);

    spend();
    expect((await request).status).toBe(201);
  });

  // a kill closes only the records still open, and this one had already ended for
  // a transient reason: the kill's own timestamp is what has to reach it.
  it('refuses a continuity token from a session a kill came after', async () => {
    signIn(ADMIN, 'device-trust');
    const continuity = stageContinuedSession();
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_step_up_revocations/current`, {
      revokedAt: Date.now(),
    });

    const res = await POST(continuityRequest(continuity.token), routeContext());
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(continuitySpent()).toBe(false);
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'continuity_killed' }),
    );
  });

  // the page retries a machine that reads offline with the same token, so it may
  // only be spent by the request that actually creates the next session.
  it('spends a continuity token only on the mint that creates the session', async () => {
    signIn(ADMIN, 'device-trust');
    const continuity = stageContinuedSession();
    staged.set(`sites/${SITE}/machines/${MACHINE}`, { online: false });

    const offline = await POST(continuityRequest(continuity.token), routeContext());
    expect(offline.status).toBe(409);
    expect(continuitySpent()).toBe(false);

    staged.set(`sites/${SITE}/machines/${MACHINE}`, live());
    const retry = await POST(continuityRequest(continuity.token), routeContext());
    expect(retry.status).toBe(201);
    expect(continuitySpent()).toBe(true);
  });

  it('refuses a control session on a window a kill has closed', async () => {
    openWindow(ADMIN);
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_step_up_revocations/current`, {
      revokedAt: Date.now() + 1_000,
    });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });
});

/**
 * The bug (owner, 2026-11-04, TEC-B4A): a second person opening swoop on a
 * machine minted a sid of its own, and the agent — one streamer per machine,
 * a new sid replaces the old session — ended the first person's session. One
 * streamer serves every viewer (PROTOCOL.md §6, §11), so a machine someone is
 * already in is joined, never replaced.
 */
describe('POST swoop/sessions — a machine someone is already in', () => {
  const watchRequest = () => createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } });
  const controlRequest = () => createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } });

  /** every write that started a session record of its own. */
  const sessionCreates = () => setPayloads().filter((payload) => payload.state === 'pending' && 'sid' in payload);
  /** the viewer rows as the last write that set them left them. */
  const lastViewers = () => setPayloads().filter((payload) => Array.isArray(payload.viewers)).at(-1)?.viewers;

  const allowRows = () =>
    (writeAuditEntryBlocking.mock.calls as [string, { metadata?: Record<string, unknown> }][])
      .filter(([site, entry]) => site === SITE && entry.metadata?.event === 'session_started')
      .map(([, entry]) => entry);

  it('joins the session there: its sid, a viewer, a token and a key of its own, and no record of its own', async () => {
    stageLiveSession();
    signIn(MEMBER);

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(201);
    const data = body.data as Record<string, unknown>;
    expect(data.sid).toBe(LIVE_SID);
    expect(data.joined).toBe(true);
    expect(data.viewerId).not.toBe(SEATED);
    expect(claimsOf(String(data.viewerJwt))).toMatchObject({
      sid: LIVE_SID,
      viewer: data.viewerId,
      uid: MEMBER,
      ctl: false,
    });
    expect(data.k).toBe(viewerKeyForResponse(LIVE_SID, String(data.viewerId)));
    expect(sessionCreates()).toEqual([]);
    expect(lastViewers()).toEqual([
      expect.objectContaining({ viewerId: SEATED, uid: ADMIN, ctl: true }),
      expect.objectContaining({ viewerId: data.viewerId, uid: MEMBER, ctl: false }),
    ]);
  });

  // the agent returns at once for the sid it is running, and an agent that
  // restarted under the session has forgotten it: this is what starts its
  // streamer again, for every viewer of the sid.
  it('tells the machine the sid it is already serving', async () => {
    stageLiveSession();
    signIn(MEMBER);

    await POST(watchRequest(), routeContext());

    expect(mockRing).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: LIVE_SID });
    expect(queuedCommands('swoop_session_requested')).toEqual([expect.objectContaining({ sid: LIVE_SID })]);
  });

  it('seats a second tab of the same person beside the first, rather than taking it over', async () => {
    stageLiveSession();
    openWindow(ADMIN);

    const { status, body } = await parseResponse(await POST(controlRequest(), routeContext()));

    expect(status).toBe(201);
    const data = body.data as Record<string, unknown>;
    expect([data.sid, data.ctl, data.joined]).toEqual([LIVE_SID, true, true]);
    expect(lastViewers()).toEqual([
      expect.objectContaining({ viewerId: SEATED, uid: ADMIN }),
      expect.objectContaining({ viewerId: data.viewerId, uid: ADMIN, ctl: true }),
    ]);
  });

  it('joins a session still starting, whose first viewer has not reached the machine yet', async () => {
    stageLiveSession({
      startedAt: Date.now() - 5_000,
      viewers: [seat(ADMIN, { ctl: true, joinedAgoMs: 5_000, renewedAgoMs: null })],
    });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).sid).toBe(LIVE_SID);
  });

  it.each([
    ['it ended', { state: 'ended', endReason: 'closed', viewers: [] }],
    ['every lease in it ran out', { viewers: [seat(ADMIN, { renewedAgoMs: 6 * 60_000 })] }],
    [
      'nobody in it reached the machine in its first minute',
      {
        startedAt: Date.now() - 2 * 60_000,
        viewers: [seat(ADMIN, { joinedAgoMs: 2 * 60_000, renewedAgoMs: null })],
      },
    ],
    ['nobody is in it', { viewers: [] }],
  ])('starts a session of its own when the one there is over: %s', async (_why, data) => {
    stageLiveSession(data);
    signIn(MEMBER);

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(201);
    const grant = body.data as Record<string, unknown>;
    expect(grant.sid).not.toBe(LIVE_SID);
    expect(grant.joined).toBe(false);
    expect(sessionCreates()).toEqual([expect.objectContaining({ sid: grant.sid })]);
  });

  // two first viewers at once used to start two sessions, and the machine ended
  // the earlier one's for the later: the one transaction is what lets the second
  // find the first one's session.
  it('lands two first viewers who arrive at once in one session', async () => {
    signIn(MEMBER);
    // a new session's record writes through, so the second transaction reads it
    mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
      if (payload.state === 'pending' && typeof payload.sid === 'string') {
        staged.set(`${SESSIONS_PATH}${payload.sid}`, { ...payload });
      }
    });

    const [first, second] = await Promise.all([
      POST(watchRequest(), routeContext()).then(parseResponse),
      POST(watchRequest(), routeContext()).then(parseResponse),
    ]);

    expect([first.status, second.status]).toEqual([201, 201]);
    const grants = [first.body.data, second.body.data] as Array<Record<string, unknown>>;
    expect(grants[0].sid).toBe(grants[1].sid);
    expect(grants.map((grant) => grant.joined).sort()).toEqual([false, true]);
    expect(sessionCreates()).toHaveLength(1);
  });

  it('turns a fifth person away with 409 session_full, before any grant is recorded', async () => {
    stageLiveSession({
      viewers: ['u1', 'u2', 'u3', 'u4'].map((uid, i) => seat(uid, { viewerId: `viewer000000000000000000000${i}` })),
    });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(409);
    expect(body.code).toBe('session_full');
    expect(allowRows()).toEqual([]);
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'session_full' }),
    );
    expect(lastViewers()).toBeUndefined();
    expect(mockRing).not.toHaveBeenCalled();
    // nobody was seated, so there is nothing to recount
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.update).not.toHaveBeenCalled();
  });

  // a closed tab's row stays until its lease runs out, so counting rows would
  // turn people away from a machine with room to spare.
  it('counts people, not seats: one person in four tabs leaves room for the next', async () => {
    stageLiveSession({
      viewers: [0, 1, 2, 3].map((i) => seat(ADMIN, { viewerId: `viewer000000000000000000000${i}` })),
    });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).sid).toBe(LIVE_SID);
  });

  it('gives a joining controller a continuity grant of its own, and leaves the others alone', async () => {
    stageLiveSession({ continuity: { [SEATED]: { uid: ADMIN, hash: 'a'.repeat(64) } } });
    openWindow(ADMIN);

    const { body } = await parseResponse(await POST(controlRequest(), routeContext()));

    const data = body.data as Record<string, unknown>;
    const token = String(data.continuity);
    expect(token.startsWith(`${LIVE_SID}.`)).toBe(true);
    const grants = setPayloads()
      .map((payload) => payload.continuity)
      .filter((grant) => grant !== undefined);
    expect(grants).toEqual([{ [String(data.viewerId)]: { uid: ADMIN, hash: parseContinuity(token)!.hash } }]);
  });

  it('records the join on the shared sid, naming the viewer it seated', async () => {
    stageLiveSession();
    signIn(MEMBER);

    const { body } = await parseResponse(await POST(watchRequest(), routeContext()));

    const data = body.data as Record<string, unknown>;
    expect(allowRows()).toEqual([
      expect.objectContaining({
        outcome: 'allow',
        target: { kind: 'swoop_session', id: LIVE_SID, machineId: MACHINE },
        metadata: expect.objectContaining({ viewerId: data.viewerId, ctl: false, joined: true }),
      }),
    ]);
  });

  it('gives the seat up again when the join cannot be recorded', async () => {
    stageLiveSession();
    signIn(MEMBER);
    // the seat's write is what the give-up reads back, so the session document writes through
    mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
      if (Array.isArray(payload.viewers)) {
        const path = `${SESSIONS_PATH}${LIVE_SID}`;
        staged.set(path, { ...staged.get(path), viewers: payload.viewers });
      }
    });
    writeAuditEntryBlocking.mockImplementation(async (...args: unknown[]) => {
      const entry = args[1] as { metadata?: { event?: string } } | undefined;
      if (entry?.metadata?.event === 'session_started') throw new Error('firestore down');
      return undefined;
    });

    const { status, body } = await parseResponse(await POST(watchRequest(), routeContext()));

    expect(status).toBe(503);
    expect(body.code).toBe('audit_unavailable');
    expect(lastViewers()).toEqual([expect.objectContaining({ viewerId: SEATED })]);
    expect(mockRing).not.toHaveBeenCalled();
    // one recount, the give-up's: none was started beside the seat, to land after it
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });
});

/**
 * owner, 2026-10-10: a second factor passed at sign-in must not be asked for
 * again two minutes later. A ceremony this sign-in ran under five minutes ago
 * opens the window for the machine asked for, on the record.
 */
describe('POST swoop/sessions — a second factor passed at sign-in', () => {
  const controlRequest = () =>
    POST(createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }), routeContext());

  /** the window writes this run made, told apart from other writes by `openedBy`. */
  const windowWrites = () =>
    (mocks.set.mock.calls as [Record<string, unknown>][])
      .map(([payload]) => payload)
      .filter((payload) => payload.openedBy !== undefined);

  const openedRows = () =>
    (writeAuditEntryBlocking.mock.calls as [string, { metadata?: Record<string, unknown> }][])
      .filter(([site, entry]) => site === SITE && entry.metadata?.event === 'step_up_opened')
      .map(([, entry]) => entry);

  it('takes control with no proof, opening the window from the ceremony and recording why', async () => {
    signIn(ADMIN, 'challenge', 2 * 60_000);

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(mockVerifyMfaProof).not.toHaveBeenCalled();
    expect(windowWrites()).toEqual([
      expect.objectContaining({ openedAt: mockLogin.mfaCompletedAt, openedBy: 'fresh_sign_in' }),
    ]);
    expect(openedRows()).toEqual([
      expect.objectContaining({
        outcome: 'allow',
        capability: 'MACHINE_REMOTE_CONTROL',
        target: { kind: 'machine', id: MACHINE, machineId: MACHINE },
        metadata: { event: 'step_up_opened', reason: 'fresh_sign_in' },
      }),
    ]);
    // the row is written before the window, so no window opens unrecorded
    const rowCall = writeAuditEntryBlocking.mock.calls.findIndex(
      (call) => (call[1] as { metadata?: { event?: string } }).metadata?.event === 'step_up_opened',
    );
    const windowCall = mocks.set.mock.calls.findIndex(
      ([payload]) => (payload as Record<string, unknown>).openedBy === 'fresh_sign_in',
    );
    expect(writeAuditEntryBlocking.mock.invocationCallOrder[rowCall]).toBeLessThan(
      mocks.set.mock.invocationCallOrder[windowCall],
    );
  });

  it('reuses that window on a later create, after the five minutes', async () => {
    signIn(ADMIN, 'challenge', 2 * 60_000);
    expect((await controlRequest()).status).toBe(201);
    // `mocks.set` does not feed `mocks.get`, so the window it wrote is staged
    const [written] = windowWrites();
    const binding = stepUpMachineBinding({ userId: ADMIN, siteId: SITE, machineId: MACHINE });
    staged.set(`users/${ADMIN}/swoop_step_up/${binding}`, written);
    mocks.set.mockClear();
    writeAuditEntryBlocking.mockClear();

    mockLogin.mfaCompletedAt = Date.now() - 6 * 60_000;
    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(windowWrites()).toEqual([]);
    expect(openedRows()).toEqual([]);
  });

  it('still asks a device-trust sign-in, however recent', async () => {
    signIn(ADMIN, 'device-trust', 0);

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(windowWrites()).toEqual([]);
    expect(openedRows()).toEqual([]);
  });

  it('still asks once the ceremony is six minutes old', async () => {
    signIn(ADMIN, 'challenge', 6 * 60_000);

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(windowWrites()).toEqual([]);
  });

  it('still asks after a kill that came after the ceremony', async () => {
    signIn(ADMIN, 'challenge', 2 * 60_000);
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_step_up_revocations/current`, {
      revokedAt: Date.now() - 60_000,
    });

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(windowWrites()).toEqual([]);
  });

  it('opens no window for a request refused for another reason', async () => {
    signIn(ADMIN, 'challenge', 2 * 60_000);
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(403);
    expect(body.code).toBe('swoop_disabled');
    expect(windowWrites()).toEqual([]);
    expect(openedRows()).toEqual([]);
  });

  it('opens no window it cannot record, and asks for the step-up instead', async () => {
    signIn(ADMIN, 'challenge', 2 * 60_000);
    writeAuditEntryBlocking.mockImplementation(async (...args: unknown[]) => {
      const entry = args[1] as { metadata?: { event?: string } } | undefined;
      if (entry?.metadata?.event === 'step_up_opened') throw new Error('firestore down');
      return undefined;
    });

    const { status, body } = await parseResponse(await controlRequest());

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
    expect(windowWrites()).toEqual([]);
  });
});

// a scoped member reaches only the machines in their machine scope (ADR 0016),
// and the wrapper refuses any other before the handler runs: no ceremony is
// asked for, no window is written and no session is made for it.
describe('POST swoop/sessions — a machine scope', () => {
  const OTHER = 'machine-2';

  /** narrows `uid`'s row to `machineIds`, as the members api writes a machine scope. */
  const limitTo = (uid: string, machineIds: string[]): void => {
    const key = `${SITE}/${uid}`;
    mocks.memberDocs.set(key, { ...mocks.memberDocs.get(key), machineIds });
  };

  const create = (machineId: string, body: Record<string, unknown>) =>
    POST(
      createMockRequest(`http://localhost/api/sites/${SITE}/machines/${machineId}/swoop/sessions`, {
        method: 'POST',
        body: { fp: FP, ...body },
      }),
      { params: Promise.resolve({ siteId: SITE, machineId }) },
    );

  const denyReasons = () =>
    (writeAuditEntry.mock.calls as [string, { outcome?: string; denyReason?: string }][])
      .filter(([, entry]) => entry.outcome === 'deny')
      .map(([, entry]) => entry.denyReason);

  // the other machine is on the site and online, so only the scope can refuse it
  beforeEach(() => staged.set(`sites/${SITE}/machines/${OTHER}`, live()));

  it.each([
    ['a scoped admin', ADMIN, 'admin', {}],
    ['a scoped member set to control', MEMBER, 'member', { swoop: 'control' }],
  ] as const)('answers %s 404 on another machine, before any window or session is written', async (_who, uid, role, extra) => {
    seedMember(SITE, uid, role, extra);
    limitTo(uid, [MACHINE]);
    // a ceremony two minutes old and a proof: either opens a window once the handler runs
    signIn(uid, 'challenge', 2 * 60_000);

    const { status, body } = await parseResponse(
      await create(OTHER, { control: true, mfaProof: { code: '123456' } }),
    );

    expect(status).toBe(404);
    // the wrapper's own 404, never release 1's machine_not_found: the machine has not left
    expect(body).toMatchObject({ detail: 'machine not found or no access', code: 'not_found' });
    expect(denyReasons()).toEqual(['machine_out_of_scope']);
    expect(mockVerifyMfaProof).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
    expect(writeAuditEntryBlocking).not.toHaveBeenCalled();
    expect(mockRing).not.toHaveBeenCalled();
  });

  it('lets a scoped member watch the machine in their scope', async () => {
    limitTo(MEMBER, [MACHINE]);
    signIn(MEMBER);

    const { status, body } = await parseResponse(await create(MACHINE, { control: false }));

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(false);
  });

  it.each([
    ['a scoped member set to control', MEMBER, 'member', { swoop: 'control' }],
    ['a scoped admin', ADMIN, 'admin', {}],
  ] as const)('takes %s through the step-up on the machine in their scope, as a whole-site admin', async (_who, uid, role, extra) => {
    seedMember(SITE, uid, role, extra);
    limitTo(uid, [MACHINE]);
    signIn(uid);

    const asked = await parseResponse(await create(MACHINE, { control: true }));
    expect(asked.status).toBe(401);
    expect(asked.body.code).toBe('step_up_required');

    const { status, body } = await parseResponse(
      await create(MACHINE, { control: true, mfaProof: { code: '123456' } }),
    );
    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    expect(mockVerifyMfaProof).toHaveBeenCalledTimes(1);
    expect(
      (mocks.set.mock.calls as [Record<string, unknown>][]).filter(([payload]) => payload.openedBy === 'ceremony'),
    ).toHaveLength(1);
  });
});

/**
 * the page asks for control first. someone who may only watch is answered with
 * a watch session in that same request, never refused and made to ask again.
 */
describe('POST swoop/sessions — a control ask from someone who may only watch', () => {
  const ADMIN_HELD = 'user-admin-held-to-view';

  interface AuditRow {
    outcome: string;
    denyReason?: string;
    capability?: string;
    metadata?: Record<string, unknown>;
  }
  const rows = (mock: jest.Mock): AuditRow[] => (mock.mock.calls as [string, AuditRow][]).map(([, row]) => row);

  const askControl = () =>
    POST(createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }), routeContext());

  it.each([
    ['a member', MEMBER, 'member', {}],
    ['an admin held to view', ADMIN_HELD, 'admin', { swoop: 'view' }],
  ] as const)('gives %s a watch session in the one request, with no step-up', async (_who, uid, role, extra) => {
    seedMember(SITE, uid, role, extra);
    signIn(uid);
    openWindow(uid);
    const { getSessionFromRequest } = jest.requireMock('@/lib/sessionManager.server') as {
      getSessionFromRequest: jest.Mock;
    };
    getSessionFromRequest.mockClear();

    const { status, body } = await parseResponse(await askControl());

    expect(status).toBe(201);
    const data = body.data as Record<string, unknown>;
    expect(data.ctl).toBe(false);
    expect(data).not.toHaveProperty('continuity');
    expect(claimsOf(String(data.viewerJwt)).ctl).toBe(false);
    // a watch reads no ceremony off the login session, no window and no network,
    // and refuses nothing on the way. the one read of the cookie is the wrapper
    // asking who to read ahead for, as auth (mocked here) does on every request.
    expect(getSessionFromRequest).toHaveBeenCalledTimes(1);
    expect(
      mocks.get.mock.calls
        .map(([path]) => path as string)
        .filter((path) => path.includes('swoop_step_up') || path.includes('verified_networks')),
    ).toEqual([]);
    expect(rows(writeAuditEntry).filter((row) => row.outcome === 'deny')).toEqual([]);
    // the wrapper's row says the watch bar let it in and that control was asked;
    // the session's own row says it was a watch session
    expect(rows(writeAuditEntryBlocking)).toEqual([
      expect.objectContaining({
        outcome: 'allow',
        capability: 'MACHINE_REMOTE_VIEW',
        metadata: expect.objectContaining({ asked: 'MACHINE_REMOTE_CONTROL' }),
      }),
      expect.objectContaining({
        outcome: 'allow',
        capability: 'MACHINE_REMOTE_VIEW',
        metadata: expect.objectContaining({ event: 'session_started', ctl: false }),
      }),
    ]);
  });

  it('still refuses a member set to none, with capability_missing', async () => {
    seedMember(SITE, MEMBER, 'member', { swoop: 'none' });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await askControl());

    expect(status).toBe(403);
    expect(body.code).toBe('capability_missing');
    expect(writeAuditEntryBlocking).not.toHaveBeenCalled();
    expect(mockRing).not.toHaveBeenCalled();
  });

  it('answers a member on a site that keeps members from watching with that refusal, at once', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: true, membersMayWatch: false });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await askControl());

    expect(status).toBe(403);
    expect(body.code).toBe('members_may_not_watch');
    expect(rows(writeAuditEntry)).toContainEqual(
      expect.objectContaining({
        denyReason: 'members_may_not_watch',
        capability: 'MACHINE_REMOTE_VIEW',
        metadata: expect.objectContaining({ event: 'session_denied' }),
      }),
    );
  });

  it('positive control: someone who holds control is still asked for the step-up', async () => {
    seedMember(SITE, MEMBER, 'member', { swoop: 'control' });
    signIn(MEMBER);

    const { status, body } = await parseResponse(await askControl());

    expect(status).toBe(401);
    expect(body.code).toBe('step_up_required');
  });

  it('positive control: someone who holds control runs under the control bar, and the row says nothing was asked above it', async () => {
    openWindow(ADMIN);

    const { status, body } = await parseResponse(await askControl());

    expect(status).toBe(201);
    expect((body.data as Record<string, unknown>).ctl).toBe(true);
    const wrapperRow = rows(writeAuditEntryBlocking)[0];
    expect(wrapperRow).toMatchObject({ outcome: 'allow', capability: 'MACHINE_REMOTE_CONTROL' });
    expect(wrapperRow.metadata).not.toHaveProperty('asked');
  });
});

describe('POST swoop/sessions — Server-Timing', () => {
  /** the phase names, in order, after checking each is `name;dur=<ms>` and nothing more. */
  const phases = (res: Response): string[] => {
    const header = res.headers.get('Server-Timing') ?? '';
    const entries = header.split(', ');
    entries.forEach((entry) => expect(entry).toMatch(/^[a-z]+;dur=\d+\.\d$/));
    return entries.map((entry) => entry.split(';')[0]);
  };

  it('names every phase of a granted session, and nothing else', async () => {
    openWindow(ADMIN);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(201);
    const names = phases(res);
    // the relay credentials, the ring and the command run side by side, so each lands where it finishes
    const beside = ['turn', 'ring', 'command'];
    expect(names.filter((name) => beside.includes(name)).sort()).toEqual([...beside].sort());
    expect(names.filter((name) => !beside.includes(name))).toEqual([
      'auth',
      'site',
      'ratelimit',
      'plan',
      'allowaudit',
      'gate',
      'enter',
      'audit',
      'total',
    ]);
  });

  it('times the step-up a proof opens', async () => {
    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP, mfaProof: { code: '123456' } } }),
      routeContext(),
    );

    expect(res.status).toBe(201);
    expect(phases(res)).toContain('stepup');
  });

  it('times a refusal in the handler as far as it got', async () => {
    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(401);
    expect(phases(res)).toEqual(['auth', 'site', 'ratelimit', 'plan', 'allowaudit', 'gate', 'total']);
  });

  it('times a refusal in the wrapper as far as it got', async () => {
    signIn('user-stranger');
    mocks.userDocs.set('user-stranger', { email: 'x@example.test', role: 'member', sites: [] });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );

    expect(res.status).toBe(404);
    expect(phases(res)).toEqual(['auth', 'site', 'total']);
  });
});

describe('POST swoop/sessions — the site plan', () => {
  beforeEach(() => enforcePlans());
  afterEach(() => stopEnforcingPlans());

  const siteReads = () => mocks.get.mock.calls.filter(([path]) => path === `sites/${SITE}`);
  const watch = () =>
    POST(createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }), routeContext());

  it('is resolved once per ask: the swoop gate reuses the plan the wrapper checked', async () => {
    mockGetSiteEntitlements.mockResolvedValue(CORE_ENTITLEMENTS);
    signIn(MEMBER);

    const { status } = await parseResponse(await watch());

    expect(status).toBe(201);
    expect(mockGetSiteEntitlements).toHaveBeenCalledTimes(1);
    // the wrapper reads the site with the member row, in one batch; nothing reads it again
    expect(siteReads()).toEqual([]);
  });

  it('still refuses a plan without swoop with 402 plan_required, before any session', async () => {
    mockGetSiteEntitlements.mockResolvedValue(FREE_ENTITLEMENTS);
    signIn(MEMBER);

    const { status, body } = await parseResponse(await watch());

    expect(status).toBe(402);
    expect(body.code).toBe('plan_required');
    expect(mockRing).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });
});

describe('GET / DELETE swoop/sessions/{sid}', () => {
  beforeEach(() => {
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`, {
      sid: SID,
      state: 'live',
      createdBy: `user:${ADMIN}`,
      startedAt: Date.now(),
      viewers: [],
    });
  });

  it('returns the session state', async () => {
    const res = await GET(createMockRequest(url(`/${SID}`)), routeContext(SID));
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as Record<string, unknown>).state).toBe('live');
  });

  // everyone else in a session a revocation ended reads whom it was for, and comes back.
  it('names whom a revocation ended it for', async () => {
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`, {
      sid: SID,
      state: 'ended',
      createdBy: `user:${ADMIN}`,
      startedAt: Date.now() - 60_000,
      viewers: [],
      endReason: 'revoked',
      endedFor: MEMBER,
      endedAt: Date.now(),
    });

    const { status, body } = await parseResponse(await GET(createMockRequest(url(`/${SID}`)), routeContext(SID)));

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ state: 'ended', endReason: 'revoked', endedFor: MEMBER });
  });

  // the viewer that failed reads the machine's own words beside its reason.
  it("returns what the machine said went wrong with a failure's end", async () => {
    const endDetail = 'nvenc: another encode session holds the encoder (0x887A0001)';
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`, {
      sid: SID,
      state: 'ended',
      createdBy: `user:${ADMIN}`,
      startedAt: Date.now() - 60_000,
      viewers: [],
      endReason: 'no_encoder',
      endDetail,
      endedAt: Date.now(),
    });

    const { status, body } = await parseResponse(await GET(createMockRequest(url(`/${SID}`)), routeContext(SID)));

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ state: 'ended', endReason: 'no_encoder', endDetail });
  });

  it('404s an unknown session, with a code of its own', async () => {
    staged.delete(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`);

    const { status, body } = await parseResponse(await GET(createMockRequest(url(`/${SID}`)), routeContext(SID)));
    expect(status).toBe(404);
    expect(body.code).toBe('session_not_found');
  });

  // the bar names who is in the session (owner ruling 2026-11-04).
  describe('naming the people in it', () => {
    const ADMIN_SEAT = 'viewer0000000000000000000000b';
    const MEMBER_SEAT = 'viewer0000000000000000000000c';
    const OWNER_SEAT = 'viewer0000000000000000000000d';
    const GONE = 'user-gone';
    const NAMES: Record<string, string> = { [ADMIN]: 'Ada Lovelace', [MEMBER]: 'Bob Watcher', [SITE_OWNER]: 'Olive Owner' };
    // `seedMember` keeps these accounts for the whole file, and a later test reads the admin's email
    const held = new Map<string, Record<string, unknown> | null | undefined>();

    beforeEach(() => {
      staged.set(`${SESSIONS_PATH}${SID}`, {
        sid: SID,
        state: 'live',
        createdBy: `user:${ADMIN}`,
        startedAt: Date.now() - 600_000,
        viewers: [
          seat(ADMIN, { viewerId: ADMIN_SEAT, ctl: true }),
          seat(MEMBER, { viewerId: MEMBER_SEAT }),
          seat(SITE_OWNER, { viewerId: OWNER_SEAT }),
          seat(GONE, { viewerId: 'viewer0000000000000000000000e' }),
        ],
      });
      for (const [uid, displayName] of Object.entries(NAMES)) {
        held.set(uid, mocks.userDocs.get(uid));
        mocks.userDocs.set(uid, { email: `${uid}@example.test`, role: 'member', sites: [], displayName });
      }
    });

    afterEach(() => {
      for (const [uid, doc] of held) {
        if (doc === undefined) mocks.userDocs.delete(uid);
        else mocks.userDocs.set(uid, doc);
      }
      held.clear();
    });

    const viewersAs = async (userId: string): Promise<Array<Record<string, unknown>>> => {
      signIn(userId);
      const { status, body } = await parseResponse(await GET(createMockRequest(url(`/${SID}`)), routeContext(SID)));
      expect(status).toBe(200);
      return (body.data as { viewers: Array<Record<string, unknown>> }).viewers;
    };

    /** `uid`'s seat in the session, holding control or only watching. */
    const seatHolds = (uid: string, ctl: boolean): void => {
      const record = staged.get(`${SESSIONS_PATH}${SID}`) as { viewers: Array<Record<string, unknown>> };
      staged.set(`${SESSIONS_PATH}${SID}`, {
        ...record,
        viewers: record.viewers.map((viewer) => (viewer.uid === uid ? { ...viewer, ctl } : viewer)),
      });
    };

    it('names everyone in it to a member who is in it, with no email', async () => {
      const viewers = await viewersAs(MEMBER);

      expect(viewers.map((viewer) => [viewer.viewerId, viewer.displayName])).toEqual([
        [ADMIN_SEAT, 'Ada Lovelace'],
        [MEMBER_SEAT, 'Bob Watcher'],
        [OWNER_SEAT, 'Olive Owner'],
        // an account that is gone keeps its seat, with no name
        ['viewer0000000000000000000000e', null],
      ]);
      for (const viewer of viewers) expect(viewer).not.toHaveProperty('email');
    });

    it.each([
      ['an admin', ADMIN],
      ['the owner', SITE_OWNER],
    ])('gives %s in it every email too', async (_who, userId) => {
      const viewers = await viewersAs(userId);

      expect(viewers.map((viewer) => [viewer.displayName, viewer.email])).toEqual([
        ['Ada Lovelace', `${ADMIN}@example.test`],
        ['Bob Watcher', `${MEMBER}@example.test`],
        ['Olive Owner', `${SITE_OWNER}@example.test`],
        [null, null],
      ]);
    });

    // an admin limited to some machines holds the site role but not the whole site
    it('names everyone in it to a scoped admin, with no email', async () => {
      const key = `${SITE}/${ADMIN}`;
      mocks.memberDocs.set(key, { ...mocks.memberDocs.get(key), machineIds: [MACHINE] });

      const viewers = await viewersAs(ADMIN);

      expect(viewers.map((viewer) => viewer.displayName)).toEqual([
        'Ada Lovelace',
        'Bob Watcher',
        'Olive Owner',
        null,
      ]);
      for (const viewer of viewers) expect(viewer).not.toHaveProperty('email');
      expect(viewers.map((viewer) => viewer.kickable)).toEqual([false, false, false, false]);
    });

    // a superadmin sees every email, as the admin list does. only one with a member
    // row on the site can be in a session: its screen is for its members (adr 0021)
    it('gives a superadmin in it the names and every email', async () => {
      const SUPER = 'user-super';
      held.set(SUPER, mocks.userDocs.get(SUPER));
      mocks.userDocs.set(SUPER, { email: `${SUPER}@example.test`, role: 'superadmin', sites: [], displayName: 'Sam Super' });
      mocks.memberDocs.set(`${SITE}/${SUPER}`, { uid: SUPER, role: 'member', status: 'active' });
      const record = staged.get(`${SESSIONS_PATH}${SID}`) as { viewers: unknown[] };
      staged.set(`${SESSIONS_PATH}${SID}`, {
        ...record,
        viewers: [...record.viewers, seat(SUPER, { viewerId: 'viewer0000000000000000000000f' })],
      });

      const viewers = await viewersAs(SUPER);

      expect(viewers.map((viewer) => viewer.displayName)).toEqual([
        'Ada Lovelace',
        'Bob Watcher',
        'Olive Owner',
        null,
        'Sam Super',
      ]);
      for (const viewer of viewers) expect(viewer).toHaveProperty('email');
      expect(viewers.at(-1)?.email).toBe(`${SUPER}@example.test`);
      mocks.memberDocs.delete(`${SITE}/${SUPER}`);
    });

    // the bar offers kick only where the kick route would say yes
    it('tells an admin in it whom they may kick: everyone but their own seat', async () => {
      const viewers = await viewersAs(ADMIN);

      expect(viewers.map((viewer) => [viewer.viewerId, viewer.kickable])).toEqual([
        [ADMIN_SEAT, false],
        [MEMBER_SEAT, true],
        [OWNER_SEAT, true],
        ['viewer0000000000000000000000e', true],
      ]);
    });

    it('tells a member in it they may kick nobody', async () => {
      const viewers = await viewersAs(MEMBER);

      expect(viewers.map((viewer) => viewer.kickable)).toEqual([false, false, false, false]);
    });

    // a swoop mode changes watch and control and nothing else, so emails still follow the site role
    it('gives a member set to control no email, even while in control', async () => {
      seedMember(SITE, MEMBER, 'member', { swoop: 'control' });
      // members may not watch here by default, so the row's own mode is what lets this member in
      staged.set(`sites/${SITE}/settings/swoop`, { enabled: true, membersMayWatch: false });
      seatHolds(MEMBER, true);

      const viewers = await viewersAs(MEMBER);

      expect(viewers.map((viewer) => viewer.displayName)).toEqual([
        'Ada Lovelace',
        'Bob Watcher',
        'Olive Owner',
        null,
      ]);
      for (const viewer of viewers) expect(viewer).not.toHaveProperty('email');
      // nor any kick: that administers the site's swoop, which no swoop mode reaches
      expect(viewers.map((viewer) => viewer.kickable)).toEqual([false, false, false, false]);
    });

    it('POSITIVE CONTROL: still gives an admin held to watch every email', async () => {
      seedMember(SITE, ADMIN, 'admin', { swoop: 'view' });
      seatHolds(ADMIN, false);

      const viewers = await viewersAs(ADMIN);

      expect(viewers.map((viewer) => [viewer.displayName, viewer.email])).toEqual([
        ['Ada Lovelace', `${ADMIN}@example.test`],
        ['Bob Watcher', `${MEMBER}@example.test`],
        ['Olive Owner', `${SITE_OWNER}@example.test`],
        [null, null],
      ]);
      // and every kick but of their own seat
      expect(viewers.map((viewer) => viewer.kickable)).toEqual([false, true, true, true]);
      // the hold is in force: the same admin's control ask is answered with a watch
      const { status, body } = await parseResponse(
        await POST(createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }), routeContext()),
      );
      expect(status).toBe(201);
      expect((body.data as Record<string, unknown>).ctl).toBe(false);
    });

    it.each([
      ['a member', MEMBER],
      ['an admin', ADMIN],
    ])('names nobody to %s who is not in it', async (_who, userId) => {
      const record = staged.get(`${SESSIONS_PATH}${SID}`) as { viewers: Array<{ uid: string }> };
      staged.set(`${SESSIONS_PATH}${SID}`, {
        ...record,
        viewers: record.viewers.filter((viewer) => viewer.uid !== userId),
      });

      const viewers = await viewersAs(userId);

      expect(viewers).toHaveLength(3);
      for (const viewer of viewers) {
        expect(viewer).not.toHaveProperty('displayName');
        expect(viewer).not.toHaveProperty('email');
        expect(viewer).not.toHaveProperty('kickable');
      }
    });
  });

  it('ends a session with the caller endReason and broadcasts the kill', async () => {
    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'closed' } }),
      routeContext(SID),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(200);
    expect((body.data as Record<string, unknown>).endReason).toBe('closed');
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
  });

  // the agent's swoop_kill (4.0.1 and every earlier one) stops whatever streamer is
  // running, whatever sid it names, so a queued one lands on the session the page
  // reconnected into.
  it('queues no polled kill when the room broadcast landed', async () => {
    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'closed' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(200);
    expect(queuedCommands('swoop_kill')).toEqual([]);
  });

  it('falls back to one polled kill when the room broadcast failed', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'unreachable' });

    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'closed' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(200);
    expect(queuedCommands('swoop_kill')).toEqual([expect.objectContaining({ sid: SID })]);
  });

  it('falls back to one polled kill when the room broadcast threw', async () => {
    mockKill.mockRejectedValue(new Error('network down'));

    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'closed' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(200);
    expect(queuedCommands('swoop_kill')).toEqual([expect.objectContaining({ sid: SID })]);
  });

  it('refuses a viewerReason the page never reports', async () => {
    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { viewerReason: 'host_exit' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(400);
  });

  it('refuses an endReason only the host may record', async () => {
    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'lease_expired' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(400);
  });

  // a viewer leaving must not put a kick no admin made in the audit trail
  it('refuses an endReason only the kick route records', async () => {
    const res = await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'kicked' } }),
      routeContext(SID),
    );

    expect(res.status).toBe(400);
    expect(setPayloads().some((payload) => payload.state === 'ended')).toBe(false);
  });

  describe('with several viewers in the session', () => {
    const ADMIN_SEAT = 'viewer0000000000000000000000b';
    const MEMBER_SEAT = 'viewer0000000000000000000000c';

    beforeEach(() => {
      staged.set(`${SESSIONS_PATH}${SID}`, {
        sid: SID,
        state: 'live',
        createdBy: `user:${ADMIN}`,
        startedAt: Date.now() - 600_000,
        viewers: [seat(ADMIN, { viewerId: ADMIN_SEAT, ctl: true }), seat(MEMBER, { viewerId: MEMBER_SEAT })],
        continuity: { [ADMIN_SEAT]: { uid: ADMIN, hash: 'a'.repeat(64) } },
      });
    });

    const leave = (viewerId: string) =>
      DELETE(
        createMockRequest(url(`/${SID}`), {
          method: 'DELETE',
          body: { endReason: 'closed', viewerReason: 'closed', viewerId },
        }),
        routeContext(SID),
      );
    const lastViewers = () => setPayloads().filter((payload) => Array.isArray(payload.viewers)).at(-1)?.viewers;
    const endedRows = () =>
      (writeAuditEntryBlocking.mock.calls as [string, { metadata?: Record<string, unknown> }][])
        .filter(([site, entry]) => site === SITE && entry.metadata?.event === 'session_ended')
        .map(([, entry]) => entry.metadata);

    it('takes only the viewer who leaves out of it, and the session goes on for the rest', async () => {
      signIn(MEMBER);

      const { status, body } = await parseResponse(await leave(MEMBER_SEAT));

      expect(status).toBe(200);
      expect(body.data).toEqual({ sid: SID, state: 'live', left: true });
      expect(lastViewers()).toEqual([expect.objectContaining({ viewerId: ADMIN_SEAT })]);
      expect(setPayloads().some((payload) => payload.state === 'ended')).toBe(false);
      expect(mockKill).not.toHaveBeenCalled();
      expect(queuedCommands('swoop_kill')).toEqual([]);
      expect(endedRows()).toEqual([
        expect.objectContaining({ viewerId: MEMBER_SEAT, endReason: 'closed', left: true }),
      ]);
    });

    it('spends the continuity of a controller who leaves: a deliberate end asks again next time', async () => {
      signIn(ADMIN);

      await leave(ADMIN_SEAT);

      expect(setPayloads().map((payload) => payload.continuity).filter(Boolean)).toEqual([
        { [ADMIN_SEAT]: { usedAt: expect.any(Number) } },
      ]);
    });

    it('ends the session and stops the streamer when the last viewer leaves', async () => {
      staged.set(`${SESSIONS_PATH}${SID}`, {
        ...(staged.get(`${SESSIONS_PATH}${SID}`) as Record<string, unknown>),
        viewers: [seat(MEMBER, { viewerId: MEMBER_SEAT })],
      });
      signIn(MEMBER);

      const { status, body } = await parseResponse(await leave(MEMBER_SEAT));

      expect(status).toBe(200);
      expect(body.data).toEqual({ sid: SID, state: 'ended', endReason: 'closed' });
      // the end lands in the seat's own write: no join can come between the two
      expect(setPayloads().filter((payload) => payload.state === 'ended')).toEqual([
        expect.objectContaining({ viewers: [], endReason: 'closed', viewerReason: 'closed' }),
      ]);
      expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
    });

    // ending it for everyone is the kill route's, behind the swoop-settings capability.
    it('answers a seat that is not the caller’s as a missing one, and ends nothing', async () => {
      signIn(MEMBER);

      const res = await leave(ADMIN_SEAT);

      expect(res.status).toBe(404);
      expect(setPayloads().some((payload) => payload.state === 'ended')).toBe(false);
      expect(mockKill).not.toHaveBeenCalled();
    });

    it('takes out every seat of its own a caller names none of, and only those', async () => {
      staged.set(`${SESSIONS_PATH}${SID}`, {
        ...(staged.get(`${SESSIONS_PATH}${SID}`) as Record<string, unknown>),
        viewers: [
          seat(ADMIN, { viewerId: ADMIN_SEAT, ctl: true }),
          seat(MEMBER, { viewerId: MEMBER_SEAT }),
          seat(MEMBER, { viewerId: 'viewer0000000000000000000000d' }),
        ],
      });
      signIn(MEMBER);

      const res = await DELETE(
        createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'closed' } }),
        routeContext(SID),
      );

      expect(res.status).toBe(200);
      expect(lastViewers()).toEqual([expect.objectContaining({ viewerId: ADMIN_SEAT })]);
      expect(mockKill).not.toHaveBeenCalled();
    });
  });
});

/**
 * a site owner or admin takes someone out of a session. one streamer serves
 * everyone and cannot drop one viewer, so it is the revocation's cut: the record
 * ends naming them and the streamer stops, and their access stays as it was.
 */
describe('POST swoop/sessions/{sid}/kick', () => {
  const ADMIN_SEAT = 'viewer0000000000000000000000b';
  const MEMBER_SEAT = 'viewer0000000000000000000000c';
  const OWNER_SEAT = 'viewer0000000000000000000000d';

  beforeEach(() => {
    stageLiveSession(
      {
        state: 'live',
        viewers: [
          seat(ADMIN, { viewerId: ADMIN_SEAT, ctl: true }),
          seat(MEMBER, { viewerId: MEMBER_SEAT }),
          seat(SITE_OWNER, { viewerId: OWNER_SEAT }),
        ],
      },
      SID,
    );
  });

  const kick = (viewerId: unknown) =>
    KICK(createMockRequest(url(`/${SID}/kick`), { method: 'POST', body: { viewerId } }), routeContext(SID));
  const endedWrites = () => setPayloads().filter((payload) => payload.state === 'ended');
  const endedRows = () =>
    (writeAuditEntryBlocking.mock.calls as [string, { metadata?: Record<string, unknown> }][])
      .filter(([site, entry]) => site === SITE && entry.metadata?.event === 'session_ended')
      .map(([, entry]) => entry.metadata);

  it('takes a member out: the record ends naming them, the streamer stops, and the trail says whom it was for', async () => {
    const { status, body } = await parseResponse(await kick(MEMBER_SEAT));

    expect(status).toBe(200);
    expect(body.data).toEqual({ sid: SID, state: 'ended', endReason: 'kicked', endedFor: MEMBER });
    // for everyone in it: everyone but the member reads the record and comes back
    expect(endedWrites()).toEqual([expect.objectContaining({ endReason: 'kicked', endedFor: MEMBER, viewers: [] })]);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
    expect(queuedCommands('swoop_kill')).toEqual([]);
    expect(endedRows()).toEqual([
      expect.objectContaining({ endReason: 'kicked', endedFor: MEMBER, durationMs: expect.any(Number) }),
    ]);
    // the machine's step-up windows stay open: closing them is the kill's
    expect(setPayloads().some((payload) => 'revokedAt' in payload)).toBe(false);
  });

  it('falls back to one polled kill when the room broadcast did not land', async () => {
    mockKill.mockResolvedValue({ ok: false, reason: 'unreachable' });

    const res = await kick(MEMBER_SEAT);

    expect(res.status).toBe(200);
    expect(queuedCommands('swoop_kill')).toEqual([expect.objectContaining({ sid: SID })]);
  });

  it('spends every continuity grant of the one kicked before the end, and nobody else’s', async () => {
    const DROPPED = 'viewer0000000000000000000000e';
    const SPENT = 'viewer0000000000000000000000f';
    stageLiveSession(
      {
        ...(staged.get(`${SESSIONS_PATH}${SID}`) as Record<string, unknown>),
        continuity: {
          [ADMIN_SEAT]: { uid: ADMIN, hash: 'a'.repeat(64) },
          [MEMBER_SEAT]: { uid: MEMBER, hash: 'b'.repeat(64) },
          // a tab of theirs whose seat already went: its grant would carry it back past the step-up
          [DROPPED]: { uid: MEMBER, hash: 'c'.repeat(64) },
          [SPENT]: { uid: MEMBER, hash: 'd'.repeat(64), usedAt: 1 },
        },
      },
      SID,
    );

    await kick(MEMBER_SEAT);

    const writes = setPayloads();
    expect(writes.map((payload) => payload.continuity).filter(Boolean)).toEqual([
      { [MEMBER_SEAT]: { usedAt: expect.any(Number) } },
      { [DROPPED]: { usedAt: expect.any(Number) } },
    ]);
    // spent before the streamer stops, so no rejoin can beat it
    expect(writes.findIndex((payload) => payload.continuity !== undefined)).toBeLessThan(
      writes.findIndex((payload) => payload.state === 'ended'),
    );
  });

  // a rejoin undoes a kick, so a rank between them would guard nothing
  it('lets an admin kick the owner', async () => {
    const { status, body } = await parseResponse(await kick(OWNER_SEAT));

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ endReason: 'kicked', endedFor: SITE_OWNER });
  });

  // a kick administers the site's swoop, so a swoop mode never reaches it
  it.each([
    ['a member', () => signIn(MEMBER)],
    [
      'a member set to control',
      () => {
        seedMember(SITE, MEMBER, 'member', { swoop: 'control' });
        signIn(MEMBER);
      },
    ],
  ])('refuses %s, and ends nothing', async (_who, asCaller) => {
    asCaller();

    const { status, body } = await parseResponse(await kick(ADMIN_SEAT));

    expect(status).toBe(403);
    expect(body.code).toBe('capability_missing');
    expect(endedWrites()).toEqual([]);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('positive control: an admin held to watch still kicks', async () => {
    seedMember(SITE, ADMIN, 'admin', { swoop: 'view' });

    const res = await kick(MEMBER_SEAT);

    expect(res.status).toBe(200);
    expect(mockKill).toHaveBeenCalledWith({ siteId: SITE, machineId: MACHINE, sid: SID });
  });

  it('refuses an api key, and records the refusal', async () => {
    mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER));

    const { status, body } = await parseResponse(await kick(MEMBER_SEAT));

    expect(status).toBe(403);
    expect(body.code).toBe('api_key_not_permitted');
    expect(writeAuditEntry).toHaveBeenCalledWith(
      SITE,
      expect.objectContaining({ outcome: 'deny', denyReason: 'api_key_not_permitted' }),
    );
    expect(endedWrites()).toEqual([]);
  });

  it('refuses your own seat: a tab of yours is closed, not kicked', async () => {
    const res = await kick(ADMIN_SEAT);

    expect(res.status).toBe(400);
    expect(endedWrites()).toEqual([]);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('answers a seat that is no longer in it as viewer_not_found', async () => {
    const { status, body } = await parseResponse(await kick('viewer0000000000000000000000z'));

    expect(status).toBe(404);
    expect(body.code).toBe('viewer_not_found');
    expect(body.detail).toBe('that person is no longer in this session');
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('answers a session that already ended as session_ended, and keeps the reason it ended for', async () => {
    stageLiveSession(
      { ...(staged.get(`${SESSIONS_PATH}${SID}`) as Record<string, unknown>), state: 'ended', endReason: 'closed' },
      SID,
    );

    const { status, body } = await parseResponse(await kick(MEMBER_SEAT));

    expect(status).toBe(409);
    expect(body.code).toBe('session_ended');
    expect(endedWrites()).toEqual([]);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('answers a session there is none of as session_not_found, and creates none', async () => {
    staged.delete(`${SESSIONS_PATH}${SID}`);

    const { status, body } = await parseResponse(await kick(MEMBER_SEAT));

    expect(status).toBe(404);
    expect(body.code).toBe('session_not_found');
    expect(setPayloads()).toEqual([]);
  });

  it('refuses a viewer id that is not one, naming the field and never its value', async () => {
    const { status, body } = await parseResponse(await kick('../../users/someone'));

    expect(status).toBe(400);
    expect(body.detail).toContain('viewerId');
    expect(JSON.stringify(body)).not.toContain('../../users/someone');
  });
});

/**
 * The swoop audit trail (task 5.6). These rows live in
 * `sites/{siteId}/audit_log` — the feed at `sites/{siteId}/logs`, which a site
 * admin can bulk-delete, never carries a swoop security event.
 */
describe('swoop audit trail', () => {
  interface AuditRow {
    outcome: string;
    denyReason?: string;
    capability?: string;
    target?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }

  /**
   * Swoop's own rows, told apart from the wrapper's by `metadata.event`. The
   * network check rides on every control request and has its own suite below.
   */
  const rowsFrom = (mock: jest.Mock): AuditRow[] =>
    (mock.mock.calls as [string, AuditRow][])
      .filter(
        ([site, entry]) =>
          site === SITE &&
          typeof entry.metadata?.event === 'string' &&
          entry.metadata.event !== 'step_up_network_check',
      )
      .map(([, entry]) => entry);

  const denyRows = () => rowsFrom(writeAuditEntry);
  const allowRows = () => rowsFrom(writeAuditEntryBlocking);

  it('records the api-key refusal', async () => {
    mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER));

    await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(denyRows()).toEqual([
      expect.objectContaining({ outcome: 'deny', denyReason: 'api_key_not_permitted' }),
    ]);
  });

  it('records a proof-less control request', async () => {
    await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );

    expect(denyRows()).toEqual([
      expect.objectContaining({ outcome: 'deny', denyReason: 'step_up_required' }),
    ]);
  });

  it('records a failed step-up ceremony', async () => {
    mfaFactors.totp = false;
    mfaFactors.passkeys = 0;

    await POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, mfaProof: { code: '123456' } },
      }),
      routeContext(),
    );

    expect(denyRows()).toEqual([
      expect.objectContaining({
        outcome: 'deny',
        denyReason: 'no_enrolled_factor',
        metadata: expect.objectContaining({ event: 'step_up_failed' }),
      }),
    ]);
  });

  it('records a refusal from a site with swoop off', async () => {
    staged.set(`sites/${SITE}/settings/swoop`, { enabled: false });

    await POST(
      createMockRequest(url(), { method: 'POST', body: { control: false, fp: FP } }),
      routeContext(),
    );

    expect(denyRows()).toEqual([
      expect.objectContaining({ outcome: 'deny', denyReason: 'swoop_disabled' }),
    ]);
  });

  it('records the grant against the session, naming the control bar it cleared', async () => {
    openWindow(ADMIN);

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { body } = await parseResponse(res);
    const sid = (body.data as Record<string, unknown>).sid as string;

    expect(allowRows()).toEqual([
      expect.objectContaining({
        outcome: 'allow',
        capability: 'MACHINE_REMOTE_CONTROL',
        target: { kind: 'swoop_session', id: sid, machineId: MACHINE },
        metadata: expect.objectContaining({ event: 'session_started', ctl: true }),
      }),
    ]);
    // Nothing a row carries may be the material itself.
    const serialized = JSON.stringify(allowRows());
    expect(serialized).not.toContain(String((body.data as Record<string, unknown>).viewerJwt));
    expect(serialized).not.toContain(String((body.data as Record<string, unknown>).k));
    expect(serialized).not.toContain(FP);
  });

  it('refuses to start a session it cannot record, and ends the one it started for it', async () => {
    openWindow(ADMIN);
    // the new session's record writes through, so the give-up reads it back
    mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
      if (payload.state === 'pending' && typeof payload.sid === 'string') {
        staged.set(`${SESSIONS_PATH}${payload.sid}`, { ...payload });
      }
    });
    // Only swoop's own row fails — the wrapper's allow row has already been
    // written by then, so this is the handler's fail-closed path, not its.
    writeAuditEntryBlocking.mockImplementation(async (...args: unknown[]) => {
      const entry = args[1] as { metadata?: { event?: string } } | undefined;
      if (entry?.metadata?.event === 'session_started') throw new Error('firestore down');
      return undefined;
    });

    const res = await POST(
      createMockRequest(url(), { method: 'POST', body: { control: true, fp: FP } }),
      routeContext(),
    );
    const { status, body } = await parseResponse(res);

    expect(status).toBe(503);
    expect(body.code).toBe('audit_unavailable');
    expect(mockRing).not.toHaveBeenCalled();
    // its only seat given up, the record it started ends with it
    expect(setPayloads()).toContainEqual(expect.objectContaining({ viewers: [], state: 'ended', endReason: 'error' }));
    // one recount, the give-up's: none was started beside the seat, to land after it
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('records the page\'s own reason beside the caller endReason', async () => {
    const startedAt = Date.now() - 5_000;
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`, {
      sid: SID,
      state: 'live',
      createdBy: `user:${ADMIN}`,
      startedAt,
      viewers: [],
    });

    const res = await DELETE(
      createMockRequest(url(`/${SID}`), {
        method: 'DELETE',
        body: { endReason: 'closed', viewerReason: 'peer_failed' },
      }),
      routeContext(SID),
    );

    expect(res.status).toBe(200);
    expect(allowRows()).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({
          event: 'session_ended',
          endReason: 'closed',
          viewerReason: 'peer_failed',
        }),
      }),
    ]);
  });

  it('records the end of a session with its reason and duration', async () => {
    const startedAt = Date.now() - 5_000;
    staged.set(`sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`, {
      sid: SID,
      state: 'live',
      createdBy: `user:${ADMIN}`,
      startedAt,
      viewers: [],
    });

    await DELETE(
      createMockRequest(url(`/${SID}`), { method: 'DELETE', body: { endReason: 'killed' } }),
      routeContext(SID),
    );

    expect(allowRows()).toEqual([
      expect.objectContaining({
        outcome: 'allow',
        target: { kind: 'swoop_session', id: SID, machineId: MACHINE },
        metadata: expect.objectContaining({
          event: 'session_ended',
          endReason: 'killed',
          durationMs: expect.any(Number),
        }),
      }),
    ]);
  });
});

describe('POST swoop/sessions — network binding', () => {
  const EDGE = 'edge-secret-for-tests';
  const HOME = '64500';
  const AWAY = '64501';
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** a control request as the edge forwards it from `asn`, or with no edge headers at all. */
  const controlFrom = (asn: string | null, extra: Record<string, unknown> = {}) =>
    POST(
      createMockRequest(url(), {
        method: 'POST',
        body: { control: true, fp: FP, ...extra },
        headers: asn
          ? { 'x-owlette-edge': EDGE, 'x-owlette-asn': asn, 'cf-connecting-ip': '203.0.113.9' }
          : {},
      }),
      routeContext(),
    );

  /** a network this user passed a second factor on, `agoMs` ago. */
  function verifiedNetwork(userId: string, asn: string, agoMs = 0): void {
    staged.set(`users/${userId}/verified_networks/asn:${asn}`, {
      firstSeenAt: Date.now() - agoMs,
      lastVerifiedAt: Date.now() - agoMs,
      asn,
      label: `AS${asn}`,
    });
  }

  const networkRows = () =>
    (writeAuditEntry.mock.calls as [string, { outcome: string; denyReason?: string; metadata?: Record<string, unknown> }][])
      .filter(([site, entry]) => site === SITE && entry.metadata?.event === 'step_up_network_check')
      .map(([, entry]) => entry);

  const payloads = () => (mocks.set.mock.calls as [Record<string, unknown>][]).map(([payload]) => payload);
  const networkWrites = () => payloads().filter((payload) => payload.lastVerifiedAt !== undefined);
  const windowWrites = () => payloads().filter((payload) => payload.openedBy !== undefined);

  /** `mocks.set` does not feed `mocks.get`, so what a ceremony wrote is staged by hand. */
  function stageCeremonyWrites(asn: string): void {
    const [window] = windowWrites();
    const binding = stepUpMachineBinding({ userId: ADMIN, siteId: SITE, machineId: MACHINE });
    staged.set(`users/${ADMIN}/swoop_step_up/${binding}`, window);
    const [network] = networkWrites();
    if (network) staged.set(`users/${ADMIN}/verified_networks/asn:${asn}`, network);
    mocks.set.mockClear();
    writeAuditEntry.mockClear();
    mockVerifyMfaProof.mockClear();
  }

  beforeEach(() => {
    process.env.EDGE_SHARED_SECRET = EDGE;
  });
  afterEach(() => {
    delete process.env.EDGE_SHARED_SECRET;
    delete process.env.SWOOP_NETWORK_BINDING;
  });

  describe('log, the default', () => {
    it('decides as before on an unverified network, and records the check', async () => {
      openWindow(ADMIN);

      const { status, body } = await parseResponse(await controlFrom(HOME));

      expect(status).toBe(201);
      expect((body.data as Record<string, unknown>).ctl).toBe(true);
      expect(networkRows()).toEqual([
        expect.objectContaining({
          outcome: 'allow',
          metadata: {
            event: 'step_up_network_check',
            mode: 'log',
            key: `asn:${HOME}`,
            prefix: '203.0.113.0/24',
            viaEdge: true,
            match: false,
            windowNetwork: null,
          },
        }),
      ]);
    });

    it('records a verified network as a match, beside the network the window opened on', async () => {
      openWindow(ADMIN);
      const binding = stepUpMachineBinding({ userId: ADMIN, siteId: SITE, machineId: MACHINE });
      staged.set(`users/${ADMIN}/swoop_step_up/${binding}`, {
        ...staged.get(`users/${ADMIN}/swoop_step_up/${binding}`),
        network: { key: `asn:${AWAY}`, prefix: '198.51.100.0/24', asn: AWAY },
      });
      verifiedNetwork(ADMIN, HOME);

      expect((await controlFrom(HOME)).status).toBe(201);
      expect(networkRows()).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({ match: true, windowNetwork: `asn:${AWAY}` }),
        }),
      ]);
    });

    it('records an unknown network when the edge did not vouch for the request', async () => {
      openWindow(ADMIN);

      expect((await controlFrom(null)).status).toBe(201);
      expect(networkRows()).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({ key: 'unknown', viaEdge: false, match: false }),
        }),
      ]);
    });

    it('verifies the network a ceremony passed on and records it on the window, sending no notice', async () => {
      const { status } = await parseResponse(await controlFrom(HOME, { mfaProof: { code: '123456' } }));

      expect(status).toBe(201);
      expect(networkWrites()).toEqual([
        { firstSeenAt: expect.any(Number), lastVerifiedAt: expect.any(Number), asn: HOME, label: `AS${HOME}` },
      ]);
      expect(windowWrites()).toEqual([
        expect.objectContaining({
          openedBy: 'ceremony',
          network: { key: `asn:${HOME}`, prefix: '203.0.113.0/24', asn: HOME },
        }),
      ]);
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('records nothing for a watch request', async () => {
      const res = await POST(
        createMockRequest(url(), {
          method: 'POST',
          body: { control: false, fp: FP },
          headers: { 'x-owlette-edge': EDGE, 'x-owlette-asn': HOME },
        }),
        routeContext(),
      );

      expect(res.status).toBe(201);
      expect(networkRows()).toEqual([]);
    });
  });

  it('off records nothing and checks nothing', async () => {
    process.env.SWOOP_NETWORK_BINDING = 'off';

    expect((await controlFrom(HOME, { mfaProof: { code: '123456' } })).status).toBe(201);
    expect(networkRows()).toEqual([]);
    expect(networkWrites()).toEqual([]);
    expect(windowWrites()).toEqual([expect.not.objectContaining({ network: expect.anything() })]);
  });

  describe('enforce', () => {
    beforeEach(() => {
      process.env.SWOOP_NETWORK_BINDING = 'enforce';
    });

    it('asks for the step-up on a network the user never verified, open window or not', async () => {
      openWindow(ADMIN);

      const { status, body } = await parseResponse(await controlFrom(HOME));

      expect(status).toBe(401);
      expect(body.code).toBe('step_up_required');
      expect(networkRows()).toEqual([
        expect.objectContaining({
          outcome: 'allow',
          metadata: expect.objectContaining({ mode: 'enforce', match: false }),
        }),
      ]);
    });

    it('takes control on an open window from a verified network', async () => {
      openWindow(ADMIN);
      verifiedNetwork(ADMIN, HOME, DAY_MS);

      expect((await controlFrom(HOME)).status).toBe(201);
      expect(networkRows()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ match: true }) })]);
    });

    it('lets a verification lapse after 7 days with no ceremony on that network', async () => {
      openWindow(ADMIN);
      verifiedNetwork(ADMIN, HOME, 8 * DAY_MS);

      expect((await controlFrom(HOME)).status).toBe(401);
    });

    it('verifies the network a ceremony passed on, so the next create there takes control with no proof', async () => {
      expect((await controlFrom(HOME, { mfaProof: { code: '123456' } })).status).toBe(201);
      stageCeremonyWrites(HOME);

      const { status, body } = await parseResponse(await controlFrom(HOME));

      expect(status).toBe(201);
      expect((body.data as Record<string, unknown>).ctl).toBe(true);
      expect(mockVerifyMfaProof).not.toHaveBeenCalled();

      // and another network still asks, the same window notwithstanding
      expect((await controlFrom(AWAY)).status).toBe(401);
    });

    it('never matches an unknown network, even right after a ceremony on it', async () => {
      expect((await controlFrom(null, { mfaProof: { code: '123456' } })).status).toBe(201);
      expect(networkWrites()).toEqual([]);
      stageCeremonyWrites(HOME);
      staged.set(`users/${ADMIN}/verified_networks/unknown`, { lastVerifiedAt: Date.now() });

      const { status, body } = await parseResponse(await controlFrom(null));

      expect(status).toBe(401);
      expect(body.code).toBe('step_up_required');
    });

    it('lets the sign-in ceremony stand in only on the network it ran on', async () => {
      signIn(ADMIN, 'challenge', 2 * 60_000);
      mockLogin.mfaNetwork = `asn:${HOME}`;
      verifiedNetwork(ADMIN, HOME);

      expect((await controlFrom(AWAY)).status).toBe(401);
      expect(windowWrites()).toEqual([]);

      expect((await controlFrom(HOME)).status).toBe(201);
      expect(windowWrites()).toEqual([
        expect.objectContaining({
          openedBy: 'fresh_sign_in',
          network: expect.objectContaining({ key: `asn:${HOME}` }),
        }),
      ]);
    });

    it('never lets the sign-in ceremony stand in from an unknown network', async () => {
      signIn(ADMIN, 'challenge', 2 * 60_000);
      mockLogin.mfaNetwork = 'unknown';

      expect((await controlFrom(null)).status).toBe(401);
      expect(windowWrites()).toEqual([]);
    });

    it('never lets a sign-in with no recorded network stand in', async () => {
      signIn(ADMIN, 'challenge', 2 * 60_000);

      expect((await controlFrom(HOME)).status).toBe(401);
      expect(windowWrites()).toEqual([]);
    });

    it('emails the user once, the first time a ceremony verifies a network', async () => {
      expect((await controlFrom(HOME, { mfaProof: { code: '123456' } })).status).toBe(201);

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [message] = mockSendEmail.mock.calls[0] as [{ to: string; subject: string; html: string }];
      expect(message.to).toBe(`${ADMIN}@example.test`);
      expect(message.subject).toBe('new network verified for swoop control');
      expect(message.html).toContain(`AS${HOME}`);
      expect(message.html).toContain(MACHINE);

      // the entry exists now: a later ceremony on it refreshes it and sends nothing
      const [network] = networkWrites();
      staged.set(`users/${ADMIN}/verified_networks/asn:${HOME}`, network);
      mocks.set.mockClear();
      expect((await controlFrom(HOME, { mfaProof: { code: '654321' } })).status).toBe(201);
      expect(networkWrites()).toEqual([{ lastVerifiedAt: expect.any(Number), asn: HOME, label: `AS${HOME}` }]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('takes control even when the network cannot be recorded', async () => {
      mocks.set.mockImplementation(async (payload: Record<string, unknown>) => {
        if (payload.lastVerifiedAt !== undefined) throw new Error('firestore down');
      });

      expect((await controlFrom(HOME, { mfaProof: { code: '123456' } })).status).toBe(201);
      expect(mockSendEmail).not.toHaveBeenCalled();
    });
  });
});

/**
 * the grant's reads start while auth is still being checked, so they overlap
 * it and the rate limit instead of following them. only reads: nothing is
 * written, spent, rung or minted before the checks have passed in their order.
 */
describe('POST swoop/sessions — reading ahead', () => {
  const SETTINGS = `sites/${SITE}/settings/swoop`;
  const MACHINE_DOC = `sites/${SITE}/machines/${MACHINE}`;
  const readPaths = () => mocks.get.mock.calls.map(([path]) => path as string);
  const reads = (path: string) => readPaths().filter((read) => read === path);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const ask = (body: Record<string, unknown>, headers?: Record<string, string>) =>
    POST(createMockRequest(url(), { method: 'POST', body: { fp: FP, ...body }, headers }), routeContext());

  /** makes `mock` answer `value` only when told. */
  function hold<T>(mock: jest.Mock, value: T): () => void {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    mock.mockImplementationOnce(async () => {
      await released;
      return value;
    });
    return release;
  }

  function expectNothingDone(): void {
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(writeAuditEntry).not.toHaveBeenCalled();
    expect(writeAuditEntryBlocking).not.toHaveBeenCalled();
    expect(mockRing).not.toHaveBeenCalled();
    expect(mintTurnCredentials).not.toHaveBeenCalled();
  }

  it('has the site, the swoop settings and the machine being read while auth is pending, with nothing done', async () => {
    const siteRead = jest.spyOn(mocks.siteDocs, 'has');
    const admit = hold(mockResolveAuth, { userId: ADMIN, keyContext: null });

    const answer = ask({ control: false });
    await settle();

    expect(siteRead).toHaveBeenCalledWith(SITE);
    expect(readPaths()).toEqual(expect.arrayContaining([SETTINGS, MACHINE_DOC]));
    expect(checkRateLimit).not.toHaveBeenCalled();
    expectNothingDone();

    admit();
    expect((await answer).status).toBe(201);
    // read once each: the handler decides on what was read ahead
    expect(reads(SETTINGS)).toHaveLength(1);
    expect(reads(MACHINE_DOC)).toHaveLength(1);
    siteRead.mockRestore();
  });

  it('reads the step-up window once the caller is known to hold control, while the rate limit is still pending', async () => {
    openWindow(ADMIN);
    const WINDOW = `users/${ADMIN}/swoop_step_up/${stepUpMachineBinding({ userId: ADMIN, siteId: SITE, machineId: MACHINE })}`;
    const admit = hold(mockResolveAuth, { userId: ADMIN, keyContext: null });
    const pass = hold(jest.mocked(checkRateLimit) as unknown as jest.Mock, { ok: true });

    const answer = ask({ control: true });
    await settle();
    // nobody is known to hold control yet
    expect(reads(WINDOW)).toHaveLength(0);

    admit();
    await settle();
    expect(checkRateLimit).toHaveBeenCalledTimes(1);
    expect(reads(WINDOW)).toHaveLength(1);
    expectNothingDone();

    pass();
    const { status, body } = await parseResponse(await answer);
    expect(status).toBe(201);
    expect((body.data as { ctl: boolean }).ctl).toBe(true);
    expect(reads(WINDOW)).toHaveLength(1);
  });

  it('never reads a window for a watch ask, nor for a control ask from someone who may only watch', async () => {
    expect((await ask({ control: false })).status).toBe(201);

    seedMember(SITE, 'user-viewer', 'admin', { swoop: 'view' });
    signIn('user-viewer');
    const { status, body } = await parseResponse(await ask({ control: true }));

    expect(status).toBe(201);
    expect((body.data as { ctl: boolean }).ctl).toBe(false);
    expect(readPaths().filter((path) => path.includes('swoop_step_up'))).toEqual([]);
  });

  it('reads nothing ahead for a request that carries an api key', async () => {
    const siteRead = jest.spyOn(mocks.siteDocs, 'has');
    const admit = hold(mockResolveAuth, apiKeyAuth(SITE_OWNER));

    const answer = ask({ control: false }, { 'x-api-key': 'owk_not_a_real_key' });
    await settle();

    expect(siteRead).not.toHaveBeenCalled();
    expect(readPaths()).toEqual([]);

    admit();
    const { status, body } = await parseResponse(await answer);
    expect(status).toBe(403);
    expect(body.code).toBe('api_key_not_permitted');
    siteRead.mockRestore();
  });

  it('answers for the caller auth names when the cookie names someone else', async () => {
    mocks.userDocs.set('user-stranger', { email: 'x@example.test', role: 'member', sites: [] });
    mockLogin.userId = 'user-stranger';

    const { status, body } = await parseResponse(await ask({ control: false }));

    expect(status).toBe(201);
    expect(claimsOf((body.data as { viewerJwt: string }).viewerJwt).uid).toBe(ADMIN);
  });
});

/**
 * every way the route refuses, recorded whole: the status, the body as sent,
 * the deny rows, what was spent and what was written. the snapshot was taken
 * before the grant read anything ahead of its checks (820ab0f5), so a read
 * started early may not change one byte of a refusal, nor add a write, a
 * rate-limit spend, a ring or a relay credential to one.
 */
describe('POST swoop/sessions — every refusal, whole', () => {
  afterEach(() => stopEnforcingPlans());

  const post = (body: Record<string, unknown>, machineId = MACHINE, siteId = SITE) =>
    POST(
      createMockRequest(`http://localhost/api/sites/${siteId}/machines/${machineId}/swoop/sessions`, {
        method: 'POST',
        body,
      }),
      { params: Promise.resolve({ siteId, machineId }) },
    );
  const watch = () => post({ control: false, fp: FP });
  const control = (extra: Record<string, unknown> = {}) => post({ control: true, fp: FP, ...extra });
  const settings = (data: Record<string, unknown>) => staged.set(`sites/${SITE}/settings/swoop`, data);
  const refuseAuth = (status: number, message: string, code?: string) =>
    mockResolveAuth.mockRejectedValue(new ApiAuthError(status, message, code ? { code } : undefined));

  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const MINTED_ID = /\b[0-9a-f]{32}\b/g;

  async function recorded(res: Response) {
    const headers = Object.fromEntries(
      [...res.headers].filter(([name]) => name !== 'x-request-id' && name !== 'server-timing'),
    );
    const whole = {
      status: res.status,
      headers,
      body: (await res.text()).replace(UUID, '<request id>'),
      phases: (res.headers.get('Server-Timing') ?? '').split(', ').map((entry) => entry.split(';')[0]),
      denyRows: writeAuditEntry.mock.calls,
      blockingRows: writeAuditEntryBlocking.mock.calls,
      rateLimitSpends: jest.mocked(checkRateLimit).mock.calls.map(([, capability, siteId]) => [capability, siteId]),
      sets: mocks.set.mock.calls.length,
      updates: mocks.update.mock.calls.length,
      rings: mockRing.mock.calls.length,
      relayMints: jest.mocked(mintTurnCredentials).mock.calls.length,
    };
    return JSON.parse(JSON.stringify(whole).replace(MINTED_ID, '<id>')) as typeof whole;
  }

  const refusals: Array<[string, () => Promise<Response>]> = [
    ['no session', () => (refuseAuth(401, 'Unauthorized: No valid session'), watch())],
    ['a revoked session', () => (refuseAuth(401, 'Unauthorized: Session revoked', 'session_revoked'), watch())],
    [
      'a session that owes its second factor',
      () => (refuseAuth(403, 'complete two-factor verification first', 'mfa_challenge_required'), control()),
    ],
    ['a site id that is not one', () => post({ control: false, fp: FP }, MACHINE, 'not.a.site')],
    ['a machine id firestore cannot hold', () => post({ control: false, fp: FP }, '__machine__')],
    [
      'a site the caller is not in',
      () => {
        signIn('user-stranger');
        mocks.userDocs.set('user-stranger', { email: 'x@example.test', role: 'member', sites: [] });
        return watch();
      },
    ],
    ['a site that does not exist', () => (mocks.siteDocs.set(SITE, null), watch())],
    [
      'a deleted account',
      () => {
        // an account of its own: the user documents are not reset between tests
        seedMember(SITE, 'user-gone', 'admin');
        mocks.userDocs.set('user-gone', { email: 'gone@example.test', role: 'member', sites: [], deletedAt: 1 });
        signIn('user-gone');
        return control();
      },
    ],
    [
      'a superadmin with no member row',
      () => {
        signIn('user-staff');
        mocks.userDocs.set('user-staff', { email: 'staff@example.test', role: 'superadmin', sites: [] });
        return control();
      },
    ],
    [
      'a machine outside the caller scope',
      () => {
        const key = `${SITE}/${MEMBER}`;
        mocks.memberDocs.set(key, { ...mocks.memberDocs.get(key), machineIds: ['machine-2'] });
        signIn(MEMBER);
        return watch();
      },
    ],
    [
      'an api key without the machine scope',
      () => {
        mockResolveAuth.mockResolvedValue({ ...apiKeyAuth(SITE_OWNER), keyContext: { ...apiKeyAuth().keyContext, scopes: [] } });
        return watch();
      },
    ],
    [
      'a member set to none',
      () => (seedMember(SITE, MEMBER, 'member', { swoop: 'none' }), signIn(MEMBER), control()),
    ],
    [
      'a rate-limited caller',
      () => {
        jest.mocked(checkRateLimit).mockResolvedValueOnce({
          ok: false,
          reason: 'rate_limited',
          retryAfterSec: 30,
          limit: 20,
          remaining: 0,
          resetAtMs: 0,
          rateLimitReason: 'endpoint-rate',
        });
        return watch();
      },
    ],
    [
      'a plan without swoop',
      () => (enforcePlans(), mockGetSiteEntitlements.mockResolvedValue(FREE_ENTITLEMENTS), signIn(MEMBER), watch()),
    ],
    [
      'an allow audit that cannot be written',
      () => (writeAuditEntryBlocking.mockRejectedValueOnce(new Error('firestore down')), control()),
    ],
    ['an api key', () => (mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER)), control())],
    [
      'a body that is not json',
      () =>
        POST(
          new NextRequest(url(), { method: 'POST', body: '{not json', headers: { 'content-type': 'application/json' } }),
          routeContext(),
        ),
    ],
    ['no fingerprint', () => post({ control: true })],
    ['client caps that are not an object', () => post({ control: false, fp: FP, clientCaps: 'all of them' })],
    ['a site with swoop off', () => (settings({ enabled: false }), control())],
    ['an excluded machine', () => (settings({ enabled: true, excludedMachineIds: [MACHINE] }), watch())],
    [
      'a site that keeps its members from watching',
      () => (settings({ enabled: true, membersMayWatch: false }), signIn(MEMBER), watch()),
    ],
    ['control with no step-up', () => control()],
    [
      'a proof from an account with no factor',
      () => ((mfaFactors.totp = false), control({ mfaProof: { code: '123456' } })),
    ],
    ['a continuity token that is not one', () => control({ continuity: 'not a token' })],
    ['a deployment with no signaling url', () => (delete process.env.SWOOP_SIGNAL_URL, watch())],
    ['a machine that is not in the site', () => (staged.set(`sites/${SITE}/machines/${MACHINE}`, null), watch())],
    [
      'an offline machine',
      () => (staged.set(`sites/${SITE}/machines/${MACHINE}`, { online: false, lastHeartbeat: 0 }), watch()),
    ],
    [
      'a full session',
      () => {
        stageLiveSession({
          viewers: ['u1', 'u2', 'u3', 'u4'].map((uid, i) => seat(uid, { viewerId: `viewer000000000000000000000${i}` })),
        });
        signIn(MEMBER);
        return watch();
      },
    ],
    [
      'a grant that cannot be recorded',
      () => {
        writeAuditEntryBlocking.mockImplementation(async (...args: unknown[]) => {
          const entry = args[1] as { metadata?: { event?: string } } | undefined;
          if (entry?.metadata?.event === 'session_started') throw new Error('firestore down');
          return undefined;
        });
        return watch();
      },
    ],
  ];

  it.each(refusals)('%s', async (_name, ask) => {
    const res = await ask();

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await recorded(res)).toMatchSnapshot();
  });
});
