/** @jest-environment node */

/**
 * POST /api/sites/{siteId}/machines/{machineId}/swoop/sessions/{sessionId}/end-report
 *
 * why a viewer's page ended its session on its own and is reconnecting. it
 * writes one log line and nothing else, so what is under test is who may write
 * it and what it may carry: a member who may watch the machine, a session of
 * that machine in any state, an allow-listed body, and ten a minute from one
 * caller.
 */

import { createMockRequest, parseResponse } from '../helpers/utils';
import {
  mocks,
  mockDbFactory,
  docSnapshot,
  seedMember,
  seedSiteOwner,
  apiKeyAuth,
  SITE_OWNER,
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

jest.mock('@/lib/auditLog.server', () => ({
  generateCorrelationId: jest.fn(() => 'corr-test'),
  writeAuditEntry: jest.fn(),
  writeAuditEntryBlocking: jest.fn(async () => undefined),
}));

jest.mock('@/lib/rateLimit.server', () => ({
  checkRateLimit: jest.fn(async () => ({ ok: true })),
  rateLimitHeaders: jest.fn(() => ({})),
}));

// the per-caller limit; the capability limiter above is the handler wrapper's.
const mockReportLimit = jest.fn(async (_limiter: unknown, _key: string) => ({ success: true }) as {
  success: boolean;
  retryAfter?: number;
});
jest.mock('@/lib/rateLimit', () => ({
  ...jest.requireActual('@/lib/rateLimit'),
  checkRateLimit: (limiter: unknown, key: string) => mockReportLimit(limiter, key),
}));

jest.mock('@/lib/securityConfig.server', () => ({
  securityConfig: {
    read: jest.fn(async () => ({
      capability_enforcement: true,
      rate_limit_enforcement: true,
    })),
  },
}));

const mockWarn = jest.fn();
jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: {
    warn: (...a: unknown[]) => mockWarn(...a),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockResolveAuth = jest.fn();
jest.mock('@/lib/apiAuth.server', () => {
  const actual = jest.requireActual('@/lib/apiAuth.server');
  return { ...actual, resolveAuth: (...a: unknown[]) => mockResolveAuth(...a) };
});

const mockSession = { userId: '', expiresAt: 0 };
jest.mock('@/lib/sessionManager.server', () => ({
  getSessionFromRequest: jest.fn(async () => mockSession),
}));

import { POST } from '@/app/api/sites/[siteId]/machines/[machineId]/swoop/sessions/[sessionId]/end-report/route';

const SITE = 'site-a';
const MACHINE = 'machine-1';
const ADMIN = 'user-admin';
const MEMBER = 'user-member';
const SID = 'sid0000000000000000000000000001';
const VIEWER = 'viewer000000000000000000000001';
const SESSION_PATH = `sites/${SITE}/machines/${MACHINE}/swoop_sessions/${SID}`;
const SWOOP_SETTINGS = `sites/${SITE}/settings/swoop`;

const REPORT = { viewerId: VIEWER, reason: 'peer_failed', hidden: false };

const staged = new Map<string, Record<string, unknown> | null>();

/** the session as the record holds it: live with its viewer, unless a test says otherwise. */
function stageSession(opts: { state?: string; viewerGone?: boolean } = {}): void {
  const startedAt = Date.now();
  staged.set(SESSION_PATH, {
    sid: SID,
    state: opts.state ?? 'live',
    createdBy: `user:${ADMIN}`,
    startedAt,
    viewers: opts.viewerGone
      ? []
      : [{ viewerId: VIEWER, uid: ADMIN, ctl: true, joinedAt: startedAt, leaseExpiresAt: startedAt + 300_000 }],
  });
}

function signIn(userId: string): void {
  mockResolveAuth.mockResolvedValue({ userId, keyContext: null });
  mockSession.userId = userId;
  mockSession.expiresAt = Date.now() + 86_400_000;
}

function request(body: Record<string, unknown> = REPORT) {
  return createMockRequest(`http://localhost/api/sites/${SITE}/machines/${MACHINE}/swoop/sessions/${SID}/end-report`, {
    method: 'POST',
    body,
  });
}

const routeContext = {
  params: Promise.resolve({ siteId: SITE, machineId: MACHINE, sessionId: SID }),
};

beforeEach(() => {
  staged.clear();
  staged.set(SWOOP_SETTINGS, { enabled: true });
  stageSession();
  mocks.get.mockImplementation((path: string) =>
    Promise.resolve(docSnapshot(path.split('/').pop() ?? '', staged.get(path) ?? null)),
  );
  mockWarn.mockClear();
  mockReportLimit.mockClear();
  mockReportLimit.mockImplementation(async () => ({ success: true }));

  seedSiteOwner(SITE);
  seedMember(SITE, ADMIN, 'admin');
  seedMember(SITE, MEMBER, 'member');
  signIn(ADMIN);
});

const endLines = () => mockWarn.mock.calls.filter(([, options]) => options?.context === 'swoop/end-report');

describe('POST swoop/sessions/{sid}/end-report', () => {
  it('writes one log line that names the end, and answers 204', async () => {
    const res = await POST(request(), routeContext);

    expect(res.status).toBe(204);
    expect(endLines()).toEqual([
      [
        '[swoop/end-report] a viewer page ended its session and is reconnecting: peer_failed, page visible',
        { context: 'swoop/end-report', data: { siteId: SITE, machineId: MACHINE, sid: SID, viewerId: VIEWER } },
      ],
    ]);
    // nothing is stored.
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('says when the page was not on screen', async () => {
    const res = await POST(request({ ...REPORT, hidden: true }), routeContext);

    expect(res.status).toBe(204);
    expect(endLines()[0][0]).toMatch(/: peer_failed, page hidden$/);
  });

  // the machine takes the viewer's seat off the record as soon as it sees the
  // peer close, which can be before the page's report lands.
  it.each([
    ['whose viewer the machine already let go', { viewerGone: true }],
    ['that already ended', { state: 'ended', viewerGone: true }],
  ])('takes a report about a session %s', async (_what, staging) => {
    stageSession(staging);

    const res = await POST(request(), routeContext);
    expect(res.status).toBe(204);
    expect(endLines()).toHaveLength(1);
  });

  it('takes one from any member who may watch the machine, as a seat can be gone before it lands', async () => {
    staged.set(SWOOP_SETTINGS, { enabled: true, membersMayWatch: true });
    signIn(MEMBER);

    const res = await POST(request(), routeContext);
    expect(res.status).toBe(204);
  });

  it('refuses an api-key caller with 403 api_key_not_permitted', async () => {
    mockResolveAuth.mockResolvedValue(apiKeyAuth(SITE_OWNER));

    const res = await POST(request(), routeContext);
    const { status, body } = await parseResponse(res);

    expect(status).toBe(403);
    expect(body.code).toBe('api_key_not_permitted');
    expect(endLines()).toHaveLength(0);
  });

  it.each([
    ['a field outside the allow-list', { ...REPORT, note: 'hello' }, 'note'],
    ['an end the page does not reconnect from', { ...REPORT, reason: 'closed' }, 'reason'],
    ['a reason it does not know', { ...REPORT, reason: 'crashed' }, 'reason'],
    ['a visibility that is not true or false', { ...REPORT, hidden: 'yes' }, 'hidden'],
    ['no viewer id', { ...REPORT, viewerId: undefined }, 'viewerId'],
  ])('refuses %s with 400', async (_what, body, field) => {
    const res = await POST(request(body as Record<string, unknown>), routeContext);
    const { status, body: problem } = await parseResponse(res);

    expect(status).toBe(400);
    expect(Object.keys((problem.errors ?? {}) as Record<string, unknown>)).toEqual([field]);
    expect(endLines()).toHaveLength(0);
  });

  it('answers 404 for a session the machine does not have', async () => {
    staged.delete(SESSION_PATH);

    const res = await POST(request(), routeContext);
    expect(res.status).toBe(404);
    expect(endLines()).toHaveLength(0);
  });

  it('refuses once the site turns swoop off', async () => {
    staged.set(SWOOP_SETTINGS, { enabled: false });

    const res = await POST(request(), routeContext);
    const { status, body } = await parseResponse(res);
    expect(status).toBe(403);
    expect(body.code).toBe('swoop_disabled');
  });

  it('holds each caller to ten reports a minute on a session', async () => {
    mockReportLimit.mockImplementation(async () => ({ success: false, retryAfter: 60 }));

    const res = await POST(request(), routeContext);

    expect(res.status).toBe(429);
    expect(mockReportLimit.mock.calls).toEqual([
      [expect.objectContaining({ tokens: 10, windowMs: 60_000 }), `swoop_end:${SITE}:${MACHINE}:${SID}:${ADMIN}`],
    ]);
    expect(endLines()).toHaveLength(0);
  });
});
