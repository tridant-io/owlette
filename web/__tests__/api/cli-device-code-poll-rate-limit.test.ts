/** @jest-environment node */
/**
 * the CLI sign-in poll's rate limit, at the budgets production runs: upstash is faked in memory
 * (helpers/fakeUpstash), so the route and lib/rateLimit run as deployed.
 *
 * `owlette auth login` polls every 5 s for the phrase's 10 minutes and stops at any answer but
 * a 202 or a 200 (cli/src/commands/auth.ts), and the people of one office reach the server from
 * one address.
 */
import crypto from 'crypto';
import { NextRequest } from 'next/server';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('./helpers/fakeUpstash'));

type Data = Record<string, unknown>;
let mockStore = new Map<string, Data>();
// device-code lookups: the store reads a made-up code costs
let mockCodeQueries = 0;

function mockRef(path: string) {
  return { id: path.split('/').pop()!, path };
}

function mockSnap(path: string) {
  const data = mockStore.get(path);
  return { exists: data !== undefined, data: () => data, ref: mockRef(path) };
}

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    collection: (name: string) => ({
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
        delete: (ref: { path: string }) => mockStore.delete(ref.path),
      }),
  }),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import {
  DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR,
  DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE,
} from '@/lib/rateLimit';

type Poll = (request: NextRequest) => Promise<Response>;

const OFFICE_IP = '203.0.113.10';
const OTHER_IP = '198.51.100.7';
const T0 = 1_800_000_000_000;
const INTERVAL_MS = 5_000;
// the CLI's whole wait: 600 s at one poll per 5 s
const POLLS_PER_SIGN_IN = 120;

let now = T0;
let poll: Poll;
// the upstash keys this test's copy of the route spent, `prefix:identifier`
let spent: string[] = [];

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const newDeviceCode = () => crypto.randomBytes(64).toString('base64url');

/** a fresh copy of the route and lib/rateLimit, with redis configured. */
function loadPoll() {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ POST: poll } = require('@/app/api/cli/device-code/poll/route') as { POST: Poll });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    spent = (require('@upstash/ratelimit') as typeof import('./helpers/fakeUpstash')).Ratelimit.spent;
  });
  // jest keeps one copy of the fake across these registries
  spent.splice(0);
}

function request(deviceCode: unknown, ip = OFFICE_IP) {
  return new NextRequest('http://localhost/api/cli/device-code/poll', {
    method: 'POST',
    body: JSON.stringify({ deviceCode }),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
  });
}

/** a sign-in waiting for its phrase to be approved. */
function seedWaitingSignIn(phrase: string): string {
  const deviceCode = newDeviceCode();
  mockStore.set(`cli_device_codes/${phrase}`, {
    deviceCodeHash: sha256(deviceCode),
    status: 'pending',
    expiresAt: { toMillis: () => T0 + 600_000 },
  });
  return deviceCode;
}

beforeEach(() => {
  mockStore = new Map();
  mockCodeQueries = 0;
  now = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  loadPoll();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
});

describe('POST /api/cli/device-code/poll rate limit', () => {
  it('lets three people on one network each wait out a whole sign-in without a 429', async () => {
    const codes = ['silver-drift-lemon', 'whale-wheat-window', 'winter-wire-wolf'].map(seedWaitingSignIn);

    const statuses: number[] = [];
    for (let tick = 0; tick < POLLS_PER_SIGN_IN; tick += 1) {
      now = T0 + tick * INTERVAL_MS;
      for (const deviceCode of codes) statuses.push((await poll(request(deviceCode))).status);
    }

    expect(statuses).toHaveLength(3 * POLLS_PER_SIGN_IN);
    expect(statuses.every((status) => status === 202)).toBe(true);
  });

  it('refuses a poller that lost its sleep, with Retry-After, and only that code', async () => {
    const runaway = seedWaitingSignIn('silver-drift-lemon');
    const steady = seedWaitingSignIn('whale-wheat-window');

    const responses: Response[] = [];
    for (let i = 0; i < 100; i += 1) responses.push(await poll(request(runaway)));

    const refused = responses.filter((res) => res.status === 429);
    expect(responses.length - refused.length).toBe(DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE);
    // above the CLI's 12 a minute
    expect(DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE).toBeGreaterThan(12);
    const retryAfter = Number(refused[0].headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect((await poll(request(steady))).status).toBe(202);
  });

  it('caps polls for made-up codes per network, before they reach the store', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 1_000; i += 1) statuses.push((await poll(request(newDeviceCode()))).status);

    expect(statuses.filter((status) => status === 404)).toHaveLength(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1_000 - DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    expect(mockCodeQueries).toBe(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR);
    // past the cap a made-up code spends no per-code key either
    expect(spent.filter((key) => key.startsWith('device-code-poll:'))).toHaveLength(
      DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR,
    );
    // a real sign-in on another network polls on
    const signIn = seedWaitingSignIn('silver-drift-lemon');
    expect((await poll(request(signIn, OTHER_IP))).status).toBe(202);
  });

  it('keeps its counts apart from an installer\'s pairing poll on the same budgets', async () => {
    const deviceCode = seedWaitingSignIn('silver-drift-lemon');
    await poll(request(deviceCode));
    await poll(request(newDeviceCode()));

    expect(spent).toEqual([
      `device-code-poll:cli_device_code_poll:${sha256(deviceCode)}`,
      expect.stringMatching(/^device-code-poll:cli_device_code_poll:[0-9a-f]{64}$/),
      `device-code-poll-miss:cli_device_code_poll_miss:${OFFICE_IP}`,
    ]);
  });

  it('answers a body it cannot key with a 400', async () => {
    expect((await poll(request(12345))).status).toBe(400);
    expect((await poll(request(''))).status).toBe(400);
  });
});
