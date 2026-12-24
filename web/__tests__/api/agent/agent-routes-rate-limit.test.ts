/** @jest-environment node */
/**
 * a paired machine's own calls against the rate limit, at the budgets production runs: upstash
 * is faked in memory (helpers/fakeUpstash), so the route, the wrapper and lib/rateLimit run as
 * deployed. the round-trip tests run the real upstash clients over a stubbed fetch instead.
 *
 * every machine at a site reaches the server from the site's one address. the agent reads
 * /api/agent/site every 900 s (agent/src/firebase_client.py) and its doorbell mints a token
 * every 195-240 s while swoop is on (agent/src/swoop_doorbell.py).
 */
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('../helpers/fakeUpstash'));

// a token here is `agent:<site>:<machine>`; anything else does not verify
const mockVerifyIdToken = jest.fn(async (token: string) => {
  const [kind, site, machine] = token.split(':');
  if (kind !== 'agent') throw new Error('invalid token');
  return { role: 'agent', site_id: site, machine_id: machine, uid: `agent-${machine}` };
});

jest.mock('@/lib/firebase-admin', () => ({
  getAdminAuth: () => ({ verifyIdToken: (token: string) => mockVerifyIdToken(token) }),
  getAdminDb: () => ({
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: true, data: () => ({ name: 'venue' }) }),
        collection: () => ({ doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) }),
      }),
    }),
  }),
}));
jest.mock('@/lib/machineMoves.server', () => ({ readMove: async () => null }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { AGENT_API_RATE_LIMIT_PER_HOUR } from '@/lib/rateLimit';

type Route = (request: NextRequest) => Promise<Response>;

const VENUE_IP = '203.0.113.10';
const OTHER_IP = '198.51.100.7';
const SITE = 'site-venue';
// hour-aligned, so the whole hour lands in one fixed window: the strictest case
const T0 = 1_800_000_000_000;
const REFRESH_MS = 900_000;

let now = T0;
let getSite: Route;

/** a fresh copy of the route and lib/rateLimit, with redis configured. */
function loadRoute() {
  // an upstash host, as in production: @upstash/ratelimit sends any other host the
  // whole script with `eval`, never `evalsha`
  process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ({ GET: getSite } = require('@/app/api/agent/site/route') as { GET: Route });
  });
}

function request(token: string, ip = VENUE_IP) {
  return new NextRequest('http://localhost/api/agent/site', {
    headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': ip },
  });
}

const machineToken = (i: number) => `agent:${SITE}:machine-${i}`;

/** what a refusal tells its caller, without the request id every answer mints. */
async function refusal(res: Response) {
  const { requestId: _requestId, ...body } = (await res.json()) as Record<string, unknown>;
  const headers = ['retry-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'x-ratelimit-reset', 'roost-rate-limited-reason'];
  return { status: res.status, body, headers: headers.map((name) => res.headers.get(name)) };
}

beforeEach(() => {
  now = T0;
  mockVerifyIdToken.mockClear();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  loadRoute();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
});

describe('a paired machine\'s own calls, from one network', () => {
  it('lets 100 machines behind one address read their site every 15 minutes for an hour', async () => {
    const statuses: number[] = [];
    for (let tick = 0; tick < 4; tick += 1) {
      now = T0 + tick * REFRESH_MS;
      for (let i = 0; i < 100; i += 1) statuses.push((await getSite(request(machineToken(i)))).status);
    }

    expect(statuses).toHaveLength(400);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  // while signaling is down under a live session the streamer asks for a bundle every 20 s
  it('never refuses a machine redialling a live session every 20 s for an hour, on top of its usual 40 calls', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3600 / 20 + 40; i += 1) {
      statuses.push((await getSite(request(machineToken(0)))).status);
    }

    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it('refuses a machine past its own hourly budget, with Retry-After, and only that machine', async () => {
    const responses: Response[] = [];
    for (let i = 0; i < AGENT_API_RATE_LIMIT_PER_HOUR + 10; i += 1) {
      responses.push(await getSite(request(machineToken(0))));
    }

    const refused = responses.filter((res) => res.status === 429);
    expect(responses.length - refused.length).toBe(AGENT_API_RATE_LIMIT_PER_HOUR);
    expect(refused).toHaveLength(10);
    expect(Number(refused[0].headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await getSite(request(machineToken(1)))).status).toBe(200);
  });

  it("caps calls whose token does not verify per address, and refuses the address's machines with them", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 300; i += 1) statuses.push((await getSite(request(`forged-${i}`))).status);
    expect(statuses.every((status) => status === 401)).toBe(true);

    const refused = await refusal(await getSite(request('forged-next')));
    expect(refused).toEqual({
      status: 429,
      body: {
        type: 'https://owlette.app/problems/rate-limited',
        title: 'rate limited',
        status: 429,
        detail: 'Too many requests. Please try again in 3600 seconds.',
        retryAfter: 3600,
        error: 'Rate limit exceeded',
        message: 'Too many requests. Please try again in 3600 seconds.',
        code: 'rate_limited',
        docsUrl: expect.any(String),
      },
      headers: ['3600', '300', '0', '3600', String(T0 + 3_600_000), 'endpoint-rate'],
    });

    // a machine with a good token on that address gets the same answer, and its own budget is not what refused it
    expect(await refusal(await getSite(request(machineToken(0))))).toEqual(refused);

    // another network keeps its own budget
    expect((await getSite(request(machineToken(0), OTHER_IP))).status).toBe(200);
  });

  it('keeps a machine\'s calls apart from its address\'s budget for tokens that do not verify', async () => {
    for (let i = 0; i < 100; i += 1) await getSite(request(machineToken(i)));

    const statuses: number[] = [];
    for (let i = 0; i < 300; i += 1) statuses.push((await getSite(request(`forged-${i}`))).status);

    expect(statuses.every((status) => status === 401)).toBe(true);
  });
});

// the real @upstash/redis and @upstash/ratelimit over a stubbed fetch: what reaches redis, request by request
describe("a paired machine's call, in round trips to redis", () => {
  type Command = [name: string, sha: string, keyCount: number, key: string, ...args: unknown[]];
  const HOUR = Math.floor(T0 / 3_600_000);
  let requests: Array<{ url: string; commands: Command[] }>;

  beforeEach(() => {
    requests = [];
    const used = new Map<string, number>();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const commands = JSON.parse(String(init?.body)) as Command[];
      requests.push({ url: String(url), commands });
      const results = commands.map(([, , , key, ...args]) => {
        // the fixed window's scripts: a read takes the limit alone, a spend the limit, the window and the amount
        if (args.length === 1) return { result: [300 - (used.get(key) ?? 0), 300] };
        used.set(key, (used.get(key) ?? 0) + 1);
        return { result: [used.get(key), 300] };
      });
      return new Response(JSON.stringify(results), { status: 200 });
    });
    // a mock already loaded is handed to an isolated registry too, so the fakes are dropped first
    jest.resetModules();
    jest.doMock('@upstash/redis', () => jest.requireActual('@upstash/redis'));
    jest.doMock('@upstash/ratelimit', () => jest.requireActual('@upstash/ratelimit'));
    loadRoute();
  });

  afterEach(() => {
    jest.resetModules();
    jest.doMock('@upstash/redis', () => ({ Redis: class {} }));
    jest.doMock('@upstash/ratelimit', () => jest.requireActual('../helpers/fakeUpstash'));
  });

  it("reads its address's budget and spends its own in one request", async () => {
    expect((await getSite(request(machineToken(0)))).status).toBe(200);

    expect(requests.map(({ url }) => url)).toEqual(['https://example.upstash.io/pipeline']);
    expect(requests[0].commands.map(([name, , , key, ...args]) => [name, key, args.length])).toEqual([
      ['evalsha', `api-ops:agent_api_unauthorized:${VENUE_IP}:${HOUR}`, 1],
      ['evalsha', `agent-api:agent_api:${SITE}:machine-0:${HOUR}`, 3],
    ]);
  });

  it("spends the address's budget in one request when the token does not verify", async () => {
    expect((await getSite(request('forged'))).status).toBe(401);

    expect(requests.map(({ url }) => url)).toEqual(['https://example.upstash.io/pipeline']);
    expect(requests[0].commands.map(([name, , , key, ...args]) => [name, key, args.length])).toEqual([
      ['evalsha', `api-ops:agent_api_unauthorized:${VENUE_IP}:${HOUR}`, 3],
    ]);
  });

  it('checks the token before redis is asked anything', async () => {
    let askedBefore = -1;
    mockVerifyIdToken.mockImplementationOnce(async () => {
      askedBefore = requests.length;
      throw new Error('invalid token');
    });

    expect((await getSite(request('forged'))).status).toBe(401);
    expect(askedBefore).toBe(0);
  });
});

describe('the routes a paired machine calls with its own token', () => {
  const agentRoutes = path.join(__dirname, '../../../app/api/agent');
  const routeFiles = (fs.readdirSync(agentRoutes, { recursive: true }) as string[])
    .filter((file) => path.basename(file) === 'route.ts')
    .map((file) => path.join(agentRoutes, file));

  it.each([
    'site',
    'screenshot',
    'hoot/key',
    'swoop/bundle',
    'swoop/events',
    'swoop/doorbell-token',
  ])('/api/agent/%s is limited per machine', (route) => {
    const source = fs.readFileSync(path.join(agentRoutes, route, 'route.ts'), 'utf8');
    expect(source).toContain("{ strategy: 'agent', identifier: 'machine' }");
  });

  it('leaves none on the per-address api bucket', () => {
    expect(routeFiles.length).toBeGreaterThan(6);
    const onApiBucket = routeFiles.filter((file) => fs.readFileSync(file, 'utf8').includes("strategy: 'api'"));
    expect(onApiBucket.map((file) => path.relative(agentRoutes, file))).toEqual([]);
  });
});
