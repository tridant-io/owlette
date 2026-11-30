/** @jest-environment node */
/**
 * the pairing poll's rate limit, at the budgets production runs: upstash is
 * faked in memory (helpers/fakeUpstash), so the route and lib/rateLimit run as
 * deployed; the second half runs them without redis, on the per-process fallback.
 *
 * the installer polls every 5 s for the code's 10 minutes and gives up on any
 * 429 (agent/src/auth_manager.py poll_device_code, configure_site.py /ADD=),
 * and the machines of a venue reach the server from one address.
 */
import crypto from 'crypto';
import { NextRequest } from 'next/server';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('../helpers/fakeUpstash'));

type Data = Record<string, unknown>;
let mockStore = new Map<string, Data>();
// device-code lookups: the store reads a made-up code costs
let mockCodeQueries = 0;

function mockRef(path: string) {
  return { id: path.split('/').pop()!, path, get: async () => mockSnap(path) };
}

function mockSnap(path: string) {
  const data = mockStore.get(path);
  return { exists: data !== undefined, data: () => data, ref: mockRef(path) };
}

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    collection: (name: string) => ({
      doc: (id: string) => mockRef(`${name}/${id}`),
      where: (field: string, _op: string, value: unknown) => ({
        limit: () => ({
          get: async () => {
            mockCodeQueries += 1;
            const docs = [...mockStore]
              .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
              .map(([path]) => mockSnap(path));
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        get: async (ref: { path: string }) => mockSnap(ref.path),
        update: (ref: { path: string }, data: Data) => mockStore.set(ref.path, { ...mockStore.get(ref.path), ...data }),
        set: (ref: { path: string }, data: Data) => mockStore.set(ref.path, data),
        delete: (ref: { path: string }) => mockStore.delete(ref.path),
      }),
  }),
  getAdminAuth: () => ({}),
}));
jest.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP', delete: () => '__DELETE__' },
}));
jest.mock('@/lib/pairingPlan.server', () => ({
  ...jest.requireActual('@/lib/pairingPlan.server'),
  machineLimitRefusal: async () => null,
  machineOnSite: async () => false,
  fleetSenderOnSite: async () => false,
  ensureAgentAuthUser: async () => undefined,
  stampPairing: async () => true,
  recordPairing: async () => undefined,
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
const mockSentryReport = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockSentryReport(...args),
  captureMessage: (...args: unknown[]) => mockSentryReport(...args),
}));

import {
  DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE,
  PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR,
  PAIRING_MINT_RATE_LIMIT_PER_HOUR,
  DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR,
} from '@/lib/rateLimit';

type Poll = (request: NextRequest) => Promise<Response>;

const VENUE_IP = '203.0.113.10';
const SITE = 'site-venue';
const T0 = 1_800_000_000_000;
const INTERVAL_MS = 5_000;
// the installer's whole wait: 600 s at one poll per 5 s
const POLLS_PER_CODE = 120;
const WORDS = ['silver', 'drift', 'lemon', 'whale', 'wheat', 'window', 'winter', 'wire', 'wolf', 'zebra'];

let now = T0;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** the i-th of 1,000 distinct valid phrases. */
function phraseAt(i: number): string {
  return String(i).padStart(3, '0').split('').map((digit) => WORDS[Number(digit)]).join('-');
}

/** a code nobody minted, as a flood would send. */
const madeUpCode = () => crypto.randomBytes(64).toString('base64url');

// the upstash keys this test's copy of the route spent, `prefix:identifier`
let spent: string[] = [];

/** a fresh copy of the route and lib/rateLimit, with redis configured or not. */
function loadPoll(withRedis: boolean): Poll {
  process.env.UPSTASH_REDIS_REST_URL = withRedis ? 'https://redis.test' : '';
  process.env.UPSTASH_REDIS_REST_TOKEN = withRedis ? 'redis-token' : '';
  let POST!: Poll;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ POST } = require('@/app/api/agent/auth/device-code/poll/route') as { POST: Poll });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    spent = (require('@upstash/ratelimit') as typeof import('../helpers/fakeUpstash')).Ratelimit.spent;
  });
  // jest keeps one copy of the fake across these registries
  spent.splice(0);
  return POST;
}

function request(body: Data, ip = VENUE_IP) {
  return new NextRequest('http://localhost/api/agent/auth/device-code/poll', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
  });
}

/** an installer's interactive code, waiting for someone to authorize its phrase. */
function seedWaitingInstaller(phrase: string): string {
  const deviceCode = crypto.randomBytes(64).toString('base64url');
  mockStore.set(`device_codes/${phrase}`, {
    deviceCodeHash: sha256(deviceCode),
    wrapVersion: 'v1',
    deviceCode,
    machineId: `machine-${phrase}`,
    status: 'pending',
    expiresAt: { toMillis: () => T0 + 600_000 },
  });
  return deviceCode;
}

/** a phrase made with "generate code" on the dashboard, authorized for the site. */
function seedGeneratedPhrase(phrase: string) {
  mockStore.set(`device_codes/${phrase}`, {
    deviceCodeHash: sha256(`unused-${phrase}`),
    wrapVersion: 'v1',
    status: 'authorized',
    preauthorizedIntent: true,
    deferTokenMint: true,
    siteId: SITE,
    authorizedBy: 'user-admin',
    expiresAt: { toMillis: () => T0 + 600_000 },
  });
}

/** every installer polls its code every 5 s for its full 10 minutes; the statuses it got. */
async function waitOutPairings(POST: Poll, deviceCodes: string[]): Promise<number[]> {
  const statuses: number[] = [];
  for (let tick = 0; tick < POLLS_PER_CODE; tick += 1) {
    now = T0 + tick * INTERVAL_MS;
    for (const deviceCode of deviceCodes) {
      statuses.push((await POST(request({ deviceCode }))).status);
    }
  }
  return statuses;
}

beforeEach(() => {
  mockStore = new Map();
  mockCodeQueries = 0;
  mockSentryReport.mockClear();
  now = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
});

describe('POST /api/agent/auth/device-code/poll rate limit, with redis', () => {
  let POST: Poll;
  beforeEach(() => {
    POST = loadPoll(true);
  });

  it('lets three machines on one network wait out their whole pairing without a 429', async () => {
    const codes = ['silver-drift-lemon', 'whale-wheat-window', 'winter-wire-wolf'].map(seedWaitingInstaller);

    const statuses = await waitOutPairings(POST, codes);

    expect(statuses).toHaveLength(3 * POLLS_PER_CODE);
    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
    expect(statuses.every((status) => status === 202)).toBe(true);
  });

  it('pairs a 50-machine /ADD= batch, one phrase each, on a network already pairing three by hand', async () => {
    const codes = ['silver-drift-lemon', 'whale-wheat-window', 'winter-wire-wolf'].map(seedWaitingInstaller);
    await waitOutPairings(POST, codes);
    const phrases = Array.from({ length: 50 }, (_, i) => `${WORDS[Math.floor(i / 10)]}-${WORDS[i % 10]}-zebra`);
    phrases.forEach(seedGeneratedPhrase);

    const statuses: number[] = [];
    for (const [i, pairPhrase] of phrases.entries()) {
      statuses.push((await POST(request({ pairPhrase, machineId: `bulk-${i}`, version: '4.2.8' }))).status);
    }

    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it('still refuses a poller that lost its sleep, with Retry-After, and only that code', async () => {
    const runaway = seedWaitingInstaller('silver-drift-lemon');
    const steady = seedWaitingInstaller('whale-wheat-window');

    const responses: Response[] = [];
    for (let i = 0; i < 100; i += 1) responses.push(await POST(request({ deviceCode: runaway })));

    const refused = responses.filter((res) => res.status === 429);
    expect(responses.length - refused.length).toBe(DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE);
    // above the installer's 12 a minute
    expect(DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE).toBeGreaterThan(12);
    expect((await refused[0].json()).code).toBe('rate_limited');
    const retryAfter = Number(refused[0].headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect((await POST(request({ deviceCode: steady }))).status).toBe(202);
  });

  it('keeps a per-network cap on phrase polls, since a phrase is three guessable words', async () => {
    const guesses = Array.from({ length: PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR + 100 }, (_, i) => phraseAt(i));

    const statuses: number[] = [];
    for (const pairPhrase of guesses) {
      statuses.push((await POST(request({ pairPhrase, machineId: 'guesser' }))).status);
    }

    expect(statuses.filter((status) => status === 404)).toHaveLength(PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR);
    expect(statuses.filter((status) => status === 429)).toHaveLength(100);
    // another network keeps its own budget
    expect((await POST(request({ pairPhrase: guesses[0], machineId: 'other' }, '198.51.100.7'))).status).toBe(404);
  });

  it('answers a body it cannot key with a 400, never a 500 that reaches sentry', async () => {
    const notJson = new NextRequest('http://localhost/api/agent/auth/device-code/poll', {
      method: 'POST',
      body: '{"deviceCode":',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': VENUE_IP },
    });

    expect((await POST(notJson)).status).toBe(400);
    expect((await POST(request({ deviceCode: 12345 }))).status).toBe(400);
    expect(mockSentryReport).not.toHaveBeenCalled();
  });

  it('caps polls for made-up codes per network, before they reach the store', async () => {
    const flood = 1_000;
    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i < flood; i += 1) {
      const res = await POST(request({ deviceCode: madeUpCode() }));
      statuses.push(res.status);
      refused ??= res.status === 429 ? res : undefined;
    }

    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    expect(statuses.filter((status) => status === 404)).toHaveLength(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    expect(mockCodeQueries).toBe(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    // past the cap a made-up code spends no per-code key either
    expect(spent.filter((key) => key.startsWith('device-code-poll:'))).toHaveLength(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    expect(Number(refused?.headers.get('retry-after'))).toBeGreaterThan(0);
    // a real installer on another network polls on
    const installer = seedWaitingInstaller('silver-drift-lemon');
    expect((await POST(request({ deviceCode: installer }, '198.51.100.7'))).status).toBe(202);
  });

  it('never refuses the real installers of a network, each polling once after its code was used', async () => {
    // a network mints at most this many codes an hour, and an installer stops at its first 404
    expect(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR).toBeGreaterThanOrEqual(PAIRING_MINT_RATE_LIMIT_PER_HOUR);

    const statuses: number[] = [];
    for (let i = 0; i < PAIRING_MINT_RATE_LIMIT_PER_HOUR; i += 1) {
      const deviceCode = seedWaitingInstaller(phraseAt(i));
      statuses.push((await POST(request({ deviceCode }))).status);
      // used by its handover, or expired and deleted by an earlier poll: the slow machine's last poll misses
      mockStore.delete(`device_codes/${phraseAt(i)}`);
      statuses.push((await POST(request({ deviceCode }))).status);
    }

    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
    const next = seedWaitingInstaller(phraseAt(PAIRING_MINT_RATE_LIMIT_PER_HOUR));
    expect((await POST(request({ deviceCode: next }))).status).toBe(202);
  });
});

describe('POST /api/agent/auth/device-code/poll rate limit, without redis', () => {
  let POST: Poll;
  beforeEach(() => {
    POST = loadPoll(false);
  });

  it('lets three machines on one network wait out their whole pairing without a 429', async () => {
    const codes = ['silver-drift-lemon', 'whale-wheat-window', 'winter-wire-wolf'].map(seedWaitingInstaller);

    const statuses = await waitOutPairings(POST, codes);

    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
  });

  it('still refuses a poller that lost its sleep, and only that code', async () => {
    const runaway = seedWaitingInstaller('silver-drift-lemon');
    const steady = seedWaitingInstaller('whale-wheat-window');

    const statuses: number[] = [];
    for (let i = 0; i < 100; i += 1) statuses.push((await POST(request({ deviceCode: runaway }))).status);

    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    expect((await POST(request({ deviceCode: steady }))).status).toBe(202);
  });

  it('caps polls for made-up codes per network there too', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR + 10; i += 1) {
      statuses.push((await POST(request({ deviceCode: madeUpCode() }))).status);
    }

    expect(statuses.filter((status) => status === 404)).toHaveLength(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    expect(mockCodeQueries).toBe(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
  });
});
