/** @jest-environment node */
/**
 * commissioning a venue against the pairing mint and authorize limits, at the budgets
 * production runs (upstash faked in memory, helpers/fakeUpstash).
 *
 * one person pairs a venue's machines from the venue's own network. on /add each machine's
 * installer mints a phrase, and the person looks it up (preview) and authorizes it; with
 * "generate code" the person mints and authorizes one phrase per machine, since one phrase
 * pairs one machine (content/docs/agent/installation.mdx). an installer stops at a 429 on its
 * mint (agent/src/auth_manager.py request_device_code).
 */
import { NextRequest } from 'next/server';
import type { MemoryFirestore } from '../helpers/memoryFirestore';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('../helpers/fakeUpstash'));

let mem: MemoryFirestore;
jest.mock('@/lib/firebase-admin', () => ({ getAdminDb: () => mem, getAdminAuth: () => ({}) }));

// the signed-in user rides on a header here; the session cookie is the real carrier
const USER_HEADER = 'x-test-user';
jest.mock('@/lib/sessionManager.server', () => ({
  getSessionFromRequest: async (request: NextRequest) => {
    const userId = request.headers.get('x-test-user') ?? undefined;
    return { userId, expiresAt: userId ? Date.now() + 3_600_000 : undefined };
  },
}));
jest.mock('@/lib/apiAuth.server', () => {
  class ApiAuthError extends Error {
    constructor(readonly status: number, message: string, readonly code = 'unauthorized') {
      super(message);
    }
  }
  return {
    ApiAuthError,
    requireSession: async (request: NextRequest) => {
      const userId = request.headers.get('x-test-user');
      if (!userId) throw new ApiAuthError(401, 'sign in');
      return userId;
    },
    assertUserHasSiteCapability: async () => ({ siteData: {} }),
  };
});
jest.mock('@/lib/pairingPlan.server', () => ({
  ...jest.requireActual('@/lib/pairingPlan.server'),
  machineLimitRefusal: async () => null,
  ensureAgentAuthUser: async () => undefined,
}));
jest.mock('@/lib/agentCredentials.server', () => ({
  ...jest.requireActual('@/lib/agentCredentials.server'),
  mintAgentIdToken: async () => 'agent-id-token',
}));
jest.mock('@/lib/auditLogClient', () => ({ emitMutation: jest.fn() }));
jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR, PAIRING_MINT_RATE_LIMIT_PER_HOUR } from '@/lib/rateLimit';

type Route = (request: NextRequest) => Promise<Response>;

const MINT = '/api/agent/auth/device-code';
const AUTHORIZE = '/api/agent/auth/device-code/authorize';
const VENUE_IP = '203.0.113.10';
const OTHER_IP = '198.51.100.7';
const SITE = 'site-venue';
const COMMISSIONER = 'user-commissioner';
const VENUE_MACHINES = 50;
// hour-aligned, so the whole venue lands in one fixed window: the strictest case
const T0 = 1_800_000_000_000;

let now = T0;
let mint: Route;
let authorize: Route;

/** a fresh copy of the routes, lib/rateLimit and the store, with redis configured. */
function loadRoutes() {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  jest.isolateModules(() => {
    // in the routes' registry, so its FieldValue and Timestamp are the ones the routes write
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MemoryFirestore } = require('../helpers/memoryFirestore') as typeof import('../helpers/memoryFirestore');
    mem = new MemoryFirestore();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ POST: mint } = require('@/app/api/agent/auth/device-code/route') as { POST: Route });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ POST: authorize } = require('@/app/api/agent/auth/device-code/authorize/route') as { POST: Route });
  });
}

function request(path: string, body: Record<string, unknown>, { ip = VENUE_IP, user }: { ip?: string; user?: string } = {}) {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(user ? { [USER_HEADER]: user } : {}) },
  });
}

/** the phrase a mint answered with, or null when it was refused. */
async function phraseOf(res: Response): Promise<string | null> {
  return res.status === 200 ? (await res.json()).pairPhrase : null;
}

beforeEach(() => {
  now = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  loadRoutes();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
});

describe('commissioning a venue from one network, by one person', () => {
  it('pairs 50 machines through /add in an hour without a 429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < VENUE_MACHINES; i += 1) {
      now = T0 + i * 60_000;
      const minted = await mint(request(MINT, { machineId: `venue-${i}`, version: '4.2.8' }));
      statuses.push(minted.status);
      const pairPhrase = await phraseOf(minted);
      const lookup = { pairPhrase, siteId: SITE };
      statuses.push((await authorize(request(AUTHORIZE, { ...lookup, preview: true }, { user: COMMISSIONER }))).status);
      statuses.push((await authorize(request(AUTHORIZE, lookup, { user: COMMISSIONER }))).status);
    }

    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it('pairs 50 machines with "generate code" in an hour without a 429', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < VENUE_MACHINES; i += 1) {
      now = T0 + i * 60_000;
      const minted = await mint(request(MINT, {}, { user: COMMISSIONER }));
      statuses.push(minted.status);
      const pairPhrase = await phraseOf(minted);
      statuses.push((await authorize(request(AUTHORIZE, { pairPhrase, siteId: SITE }, { user: COMMISSIONER }))).status);
    }

    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });
});

describe('the limits that stay', () => {
  it('refuses a minting loop per network, with Retry-After, and only that network', async () => {
    // a venue's 50 machines, twice over at least
    expect(PAIRING_MINT_RATE_LIMIT_PER_HOUR).toBeGreaterThanOrEqual(2 * VENUE_MACHINES);

    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i <= PAIRING_MINT_RATE_LIMIT_PER_HOUR; i += 1) {
      const res = await mint(request(MINT, { machineId: `loop-${i}` }));
      statuses.push(res.status);
      if (res.status === 429) refused = res;
    }

    expect(statuses.filter((status) => status === 200)).toHaveLength(PAIRING_MINT_RATE_LIMIT_PER_HOUR);
    expect(Number(refused?.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await mint(request(MINT, { machineId: 'elsewhere' }, { ip: OTHER_IP }))).status).toBe(200);
  });

  it('refuses one person past their authorize budget, never someone else on that network', async () => {
    // preview + authorize for every machine, and a confirm for each already on the site
    expect(PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR).toBeGreaterThanOrEqual(3 * VENUE_MACHINES);
    const pairPhrase = await phraseOf(await mint(request(MINT, { machineId: 'venue-pending' })));
    const preview = { pairPhrase, siteId: SITE, preview: true };

    const statuses: number[] = [];
    for (let i = 0; i <= PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR; i += 1) {
      statuses.push((await authorize(request(AUTHORIZE, preview, { user: COMMISSIONER }))).status);
    }

    expect(statuses.filter((status) => status === 200)).toHaveLength(PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR);
    expect(statuses[statuses.length - 1]).toBe(429);
    expect((await authorize(request(AUTHORIZE, preview, { user: 'user-colleague' }))).status).toBe(200);
  });

  it('limits authorize calls that are not signed in per network', async () => {
    const statuses: number[] = [];
    for (let i = 0; i <= PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR; i += 1) {
      statuses.push((await authorize(request(AUTHORIZE, { pairPhrase: 'silver-drift-lemon', siteId: SITE }))).status);
    }

    expect(statuses.filter((status) => status === 401)).toHaveLength(PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR);
    expect(statuses[statuses.length - 1]).toBe(429);
  });
});
