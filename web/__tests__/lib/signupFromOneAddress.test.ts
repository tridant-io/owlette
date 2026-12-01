/** @jest-environment node */
/**
 * a class signing up from one room, at the budgets production runs (upstash faked in memory,
 * api/helpers/fakeUpstash). every attendee leaves the venue by one address, so they share its
 * per-ip buckets; jest's project id is not a dev one, so these are the production numbers.
 */
import { NextRequest } from 'next/server';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('../api/helpers/fakeUpstash'));
jest.mock('@/lib/firebase-admin', () => ({ getAdminAuth: () => ({}), getAdminDb: () => ({}) }));
jest.mock('@/lib/resendClient.server', () => ({
  getResend: () => null,
  FROM_EMAIL: 'test@owlette.test',
  isProduction: false,
  trustedBaseUrl: () => 'http://localhost',
}));
jest.mock('@/lib/turnstile.server', () => ({
  TURNSTILE_TOKEN_FIELD: 'cf-turnstile-response',
  verifyTurnstileToken: async () => ({ ok: true }),
}));

type RateLimitModule = typeof import('@/lib/rateLimit');
type FakeUpstash = typeof import('../api/helpers/fakeUpstash');
type Route = (request: NextRequest) => Promise<Response>;

const VENUE_IP = '203.0.113.10';
const CLASS_SIZE = 40;
// a conference hall behind one venue address, all signing up in the same hour
const HALL_SIZE = 250;
const SIGNUPS_PER_HOUR = 300;
const AUTH_PER_MINUTE = 120;
const RESET_EMAILS_PER_MINUTE = 10;
// the session, then a passkey as the second factor: register options and verify, the step-up
// options and the backup codes (app/setup-2fa/page.tsx). an authenticator app spends fewer.
const AUTH_SPENDS_PER_SIGNUP = 5;
// hour-aligned, so a whole class lands in one window: the strictest case
const T0 = 1_800_000_000_000;

function configureRedis() {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
}

/** a fresh copy of lib/rateLimit with redis configured. */
function loadRateLimit(): RateLimitModule {
  configureRedis();
  let loaded!: RateLimitModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('@/lib/rateLimit') as RateLimitModule;
  });
  return loaded;
}

async function spend(times: number, check: () => Promise<{ success: boolean }>) {
  for (let call = 1; call <= times; call++) {
    const result = await check();
    expect({ call, success: result.success }).toEqual({ call, success: true });
  }
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(T0);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
});

describe('signup limit from one address', () => {
  it('lets a conference hall of 250 sign up within the hour', async () => {
    const { checkRateLimit, signupRateLimit } = loadRateLimit();

    await spend(HALL_SIZE, () => checkRateLimit(signupRateLimit, VENUE_IP));
  });

  it('still refuses the address once it has spent 300 in the hour', async () => {
    const { checkRateLimit, signupRateLimit } = loadRateLimit();
    await spend(SIGNUPS_PER_HOUR, () => checkRateLimit(signupRateLimit, VENUE_IP));

    const refused = await checkRateLimit(signupRateLimit, VENUE_IP);
    expect(refused.success).toBe(false);
    expect(refused.limit).toBe(SIGNUPS_PER_HOUR);
  });
});

describe('auth limit from one address', () => {
  it('lets half the class create a session and set up 2FA in the same minute', async () => {
    const { checkRateLimit, authRateLimit } = loadRateLimit();

    await spend((CLASS_SIZE / 2) * AUTH_SPENDS_PER_SIGNUP, () => checkRateLimit(authRateLimit, VENUE_IP));
  });

  it('still refuses the address once it has spent 120 in the minute', async () => {
    const { checkRateLimit, authRateLimit } = loadRateLimit();
    await spend(AUTH_PER_MINUTE, () => checkRateLimit(authRateLimit, VENUE_IP));

    const refused = await checkRateLimit(authRateLimit, VENUE_IP);
    expect(refused.success).toBe(false);
    expect(refused.limit).toBe(AUTH_PER_MINUTE);
  });
});

describe('password reset emails from one address', () => {
  it('stay at 10 a minute, on a bucket the class does not drain', async () => {
    const { checkRateLimit, authRateLimit, forgotPasswordRateLimit } = loadRateLimit();
    await spend(AUTH_PER_MINUTE, () => checkRateLimit(authRateLimit, VENUE_IP));

    await spend(RESET_EMAILS_PER_MINUTE, () => checkRateLimit(forgotPasswordRateLimit, VENUE_IP));
    const refused = await checkRateLimit(forgotPasswordRateLimit, VENUE_IP);
    expect(refused.success).toBe(false);
    expect(refused.limit).toBe(RESET_EMAILS_PER_MINUTE);
  });

  it('are what the forgot-password route spends, not the auth bucket', async () => {
    configureRedis();
    let forgotPassword!: Route;
    let fake!: FakeUpstash;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      fake = require('@upstash/ratelimit') as FakeUpstash;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ POST: forgotPassword } = require('@/app/api/auth/forgot-password/route') as { POST: Route });
    });

    // no email: the route answers 400 after its limiter and before any send
    const res = await forgotPassword(
      new NextRequest('http://localhost/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json', 'x-forwarded-for': VENUE_IP },
      }),
    );

    expect(res.status).toBe(400);
    expect(fake.Ratelimit.spent).toEqual([`forgot-password:${VENUE_IP}`]);
  });
});
