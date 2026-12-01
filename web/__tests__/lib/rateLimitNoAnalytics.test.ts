/** @jest-environment node */

// every limiter is built with the options it hands @upstash/ratelimit; none may turn on
// analytics, which writes to redis on every check, never expires and keeps the identifier
const mockConfigs: Array<Record<string, unknown>> = [];

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static fixedWindow() {
      return {};
    }
    static slidingWindow() {
      return {};
    }
    constructor(config: Record<string, unknown>) {
      mockConfigs.push(config);
    }
  },
}));

describe('rate limiters with upstash configured', () => {
  const before = {
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  };

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  });

  afterEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = before.url;
    process.env.UPSTASH_REDIS_REST_TOKEN = before.token;
  });

  it('records no analytics', async () => {
    await jest.isolateModulesAsync(async () => {
      await import('@/lib/rateLimit');
    });
    expect(mockConfigs.length).toBeGreaterThan(10);
    expect(mockConfigs.filter((config) => config.analytics)).toEqual([]);
  });
});
