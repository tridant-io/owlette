/** @jest-environment node */

import { NextRequest, NextResponse } from 'next/server';
import type { Ratelimit } from '@upstash/ratelimit';
import {
  getClientIp,
  checkRateLimit,
  getRateLimitHeaders,
  peekRateLimit,
  type RateLimiter,
} from '@/lib/rateLimit';

jest.mock('@upstash/redis', () => ({ Redis: class {} }));
jest.mock('@upstash/ratelimit', () => jest.requireActual('../api/helpers/fakeUpstash'));

describe('getClientIp', () => {
  it('prefers CF-Connecting-IP (Cloudflare-set, unspoofable) over X-Forwarded-For', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: {
        'cf-connecting-ip': '203.0.113.7',
        'x-forwarded-for': '1.2.3.4, 5.6.7.8', // client-seeded — must be ignored
      },
    });
    expect(getClientIp(req)).toBe('203.0.113.7');
  });

  describe('with an edge secret configured', () => {
    const before = process.env.EDGE_SHARED_SECRET;
    beforeEach(() => {
      process.env.EDGE_SHARED_SECRET = 'edge-secret-for-this-test';
    });
    afterEach(() => {
      if (before === undefined) delete process.env.EDGE_SHARED_SECRET;
      else process.env.EDGE_SHARED_SECRET = before;
    });

    it('believes CF-Connecting-IP when the request carries the edge secret', () => {
      const req = new NextRequest(new URL('http://localhost/test'), {
        headers: {
          'cf-connecting-ip': '203.0.113.7',
          'x-owlette-edge': 'edge-secret-for-this-test',
          'x-forwarded-for': '1.2.3.4, 5.6.7.8',
        },
      });
      expect(getClientIp(req)).toBe('203.0.113.7');
    });

    it('ignores a CF-Connecting-IP that arrived around the edge and takes the proxy-appended hop', () => {
      // direct to the origin: the client set CF-Connecting-IP itself and the
      // platform proxy appended the real address to X-Forwarded-For
      const req = new NextRequest(new URL('http://localhost/test'), {
        headers: {
          'cf-connecting-ip': '203.0.113.9',
          'x-forwarded-for': '203.0.113.9, 198.51.100.5',
        },
      });
      expect(getClientIp(req)).toBe('198.51.100.5');
    });

    it('ignores CF-Connecting-IP beside a wrong edge secret', () => {
      const req = new NextRequest(new URL('http://localhost/test'), {
        headers: {
          'cf-connecting-ip': '203.0.113.9',
          'x-owlette-edge': 'not-the-secret',
          'x-forwarded-for': '198.51.100.5',
        },
      });
      expect(getClientIp(req)).toBe('198.51.100.5');
    });
  });

  it('takes the RIGHT-most x-forwarded-for hop (proxy-appended), not the client-seeded left', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
    });
    expect(getClientIp(req)).toBe('5.6.7.8');
  });

  it('resists X-Forwarded-For rotation — a forged left entry cannot mint a fresh bucket', () => {
    // Attacker prepends a rotating fake; the trusted edge appends the real IP.
    // Both requests must resolve to the SAME (real) IP so the rate-limit bucket
    // is stable regardless of what the client pre-seeds.
    const a = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.5' },
    });
    const b = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.5' },
    });
    expect(getClientIp(a)).toBe('198.51.100.5');
    expect(getClientIp(b)).toBe('198.51.100.5');
  });

  it('returns x-real-ip when no cf / x-forwarded-for', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-real-ip': '10.0.0.1' },
    });
    expect(getClientIp(req)).toBe('10.0.0.1');
  });

  it('returns x-railway-ip as last resort', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-railway-ip': '172.16.0.1' },
    });
    expect(getClientIp(req)).toBe('172.16.0.1');
  });

  it('returns unknown when no proxy headers', () => {
    const req = new NextRequest(new URL('http://localhost/test'));
    expect(getClientIp(req)).toBe('unknown');
  });

  it('clamps a malformed IP header to unknown (no injected rate-limit key)', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'cf-connecting-ip': 'not-an-ip <script>' },
    });
    expect(getClientIp(req)).toBe('unknown');
  });

  it('caps an over-long IP token at 64 chars', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'cf-connecting-ip': '1'.repeat(100) },
    });
    expect(getClientIp(req).length).toBe(64);
  });

  it('shape-clamps the right-most X-Forwarded-For hop too — the value used as the rate-limit key', () => {
    // The XFF branch is the identifier on the non-Cloudflare path, so its clamp
    // must be pinned, not just CF-Connecting-IP's.
    const malformed = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-forwarded-for': '5.6.7.8, junk!<script>' },
    });
    expect(getClientIp(malformed)).toBe('unknown');

    const overlong = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'x-forwarded-for': `1.2.3.4, ${'9'.repeat(100)}` },
    });
    expect(getClientIp(overlong).length).toBe(64);
  });

  it('preserves an IPv6 client address', () => {
    const req = new NextRequest(new URL('http://localhost/test'), {
      headers: { 'cf-connecting-ip': '2001:db8::1' },
    });
    expect(getClientIp(req)).toBe('2001:db8::1');
  });
});

/** a limiter of 15 a minute, counted in memory unless it is given an upstash instance. */
function limiter(upstash: unknown = null): RateLimiter {
  return { prefix: 'test', tokens: 15, windowMs: 60_000, upstash: upstash as Ratelimit | null };
}

describe('checkRateLimit', () => {
  it('returns success without redis (in-memory allows first request)', async () => {
    const result = await checkRateLimit(limiter(),'null-first-request');
    expect(result.success).toBe(true);
    expect(result.limit).toBe(15);
    expect(result.remaining).toBe(14);
    expect(result.reset).toBeDefined();
  });

  it('returns failure after exceeding in-memory limit (15/min)', async () => {
    const id = 'exceed-limit-test';
    for (let i = 0; i < 15; i++) {
      const r = await checkRateLimit(limiter(),id);
      expect(r.success).toBe(true);
    }
    const denied = await checkRateLimit(limiter(),id);
    expect(denied.success).toBe(false);
    expect(denied.limit).toBe(15);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfter).toBeGreaterThan(0);
  });

  it('returns success with metadata when Redis limiter succeeds', async () => {
    const mockLimiter = {
      limit: jest.fn().mockResolvedValue({
        success: true,
        limit: 10,
        remaining: 9,
        reset: Date.now() + 60000,
      }),
    };
    const result = await checkRateLimit(limiter(mockLimiter),'redis-success');
    expect(result.success).toBe(true);
    expect(result.limit).toBe(10);
    expect(result.remaining).toBe(9);
    expect(result.reset).toBeDefined();
    expect(result.retryAfter).toBeUndefined();
  });

  it('returns retryAfter when Redis limiter denies', async () => {
    const resetTime = Date.now() + 30000;
    const mockLimiter = {
      limit: jest.fn().mockResolvedValue({
        success: false,
        limit: 10,
        remaining: 0,
        reset: resetTime,
      }),
    };
    const result = await checkRateLimit(limiter(mockLimiter),'redis-denied');
    expect(result.success).toBe(false);
    expect(result.retryAfter).toBeGreaterThan(0);
    expect(result.remaining).toBe(0);
  });

  it('falls back to in-memory when Redis .limit() throws', async () => {
    const mockLimiter = {
      limit: jest.fn().mockRejectedValue(new Error('Redis connection failed')),
    };
    const result = await checkRateLimit(limiter(mockLimiter),'redis-error-fallback');
    expect(result.success).toBe(true);
  });
});

describe('peekRateLimit', () => {
  it('spends nothing in memory, and refuses once checkRateLimit has spent the budget', async () => {
    const id = 'peek-in-memory';
    for (let i = 0; i < 20; i++) expect((await peekRateLimit(limiter(),id)).success).toBe(true);
    for (let i = 0; i < 15; i++) await checkRateLimit(limiter(),id);

    const denied = await peekRateLimit(limiter(),id);
    expect(denied.success).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfter).toBeGreaterThan(0);
  });

  it('reads the Redis budget without spending it', async () => {
    const mockLimiter = {
      limit: jest.fn(),
      getRemaining: jest.fn().mockResolvedValue({ remaining: 3, reset: Date.now() + 60000, limit: 10 }),
    };
    const result = await peekRateLimit(limiter(mockLimiter),'peek-redis');
    expect(result.success).toBe(true);
    expect(mockLimiter.limit).not.toHaveBeenCalled();
  });

  it('refuses with retryAfter when the Redis budget is spent', async () => {
    const mockLimiter = {
      getRemaining: jest.fn().mockResolvedValue({ remaining: 0, reset: Date.now() + 30000, limit: 10 }),
    };
    const result = await peekRateLimit(limiter(mockLimiter),'peek-redis-spent');
    expect(result.success).toBe(false);
    expect(result.limit).toBe(10);
    expect(result.retryAfter).toBeGreaterThan(0);
  });

  it('falls back to in-memory when Redis .getRemaining() throws', async () => {
    const mockLimiter = {
      getRemaining: jest.fn().mockRejectedValue(new Error('Redis connection failed')),
    };
    const result = await peekRateLimit(limiter(mockLimiter),'peek-redis-error');
    expect(result.success).toBe(true);
  });
});

describe('each limiter keeps its own count', () => {
  const ADDRESS = '203.0.113.20';
  const ok = async () => NextResponse.json({ ok: true });
  const fromAddress = () =>
    new NextRequest('http://localhost/api/test', { headers: { 'x-forwarded-for': ADDRESS } });

  /** fresh copies of lib/rateLimit and the wrapper, with redis (faked in memory) configured or not. */
  function load(withRedis: boolean) {
    process.env.UPSTASH_REDIS_REST_URL = withRedis ? 'https://redis.test' : '';
    process.env.UPSTASH_REDIS_REST_TOKEN = withRedis ? 'redis-token' : '';
    let lib!: typeof import('@/lib/rateLimit');
    let withRateLimit!: typeof import('@/lib/withRateLimit').withRateLimit;
    let upstash!: typeof import('../api/helpers/fakeUpstash');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      lib = require('@/lib/rateLimit');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ withRateLimit } = require('@/lib/withRateLimit'));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      upstash = require('@upstash/ratelimit');
    });
    // jest keeps one copy of the fake across these registries
    upstash.Ratelimit.spent.splice(0);
    return { lib, withRateLimit, upstash };
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.UPSTASH_REDIS_REST_URL = '';
    process.env.UPSTASH_REDIS_REST_TOKEN = '';
  });

  describe('without redis', () => {
    it('keeps a wrapped route within its own budget beside another route on the same address', async () => {
      const { withRateLimit } = load(false);
      const apiRoute = withRateLimit(ok, { strategy: 'api', identifier: 'ip' });
      const authRoute = withRateLimit(ok, { strategy: 'auth', identifier: 'ip' });

      for (let i = 0; i < 15; i++) expect((await apiRoute(fromAddress())).status).toBe(200);

      expect((await authRoute(fromAddress())).status).toBe(200);
    });

    it('holds each limiter to its own limit for one identifier', async () => {
      const { lib } = load(false);

      const resets = [];
      for (let i = 0; i < 11; i++) resets.push(await lib.checkRateLimit(lib.forgotPasswordRateLimit, ADDRESS));
      expect(resets.filter((r) => r.success)).toHaveLength(10);
      expect(resets[10]).toMatchObject({ success: false, limit: 10, remaining: 0 });
      expect(resets[10].retryAfter).toBeGreaterThan(0);
      expect(resets[10].retryAfter).toBeLessThanOrEqual(60);

      const api = [];
      for (let i = 0; i < 20; i++) api.push(await lib.checkRateLimit(lib.apiRateLimit, ADDRESS));
      expect(api.every((r) => r.success)).toBe(true);
      expect(api[19]).toMatchObject({ limit: 300, remaining: 280 });
    });

    describe('holding at most 10,000 counts', () => {
      const CAP = 10_000;
      let now = 1_800_000_000_000;

      beforeEach(() => {
        jest.spyOn(Date, 'now').mockImplementation(() => now);
      });

      it('drops the oldest count to make room, and keeps the rest', async () => {
        const { lib } = load(false);
        // one a key an hour, so a key that is still counted refuses its second request
        const spend = async (key: string) => (await lib.checkRateLimit(lib.displayAlertRateLimit, key)).success;
        for (let i = 0; i < CAP; i++) await spend(`key-${i}`);

        expect(await spend(`key-${CAP}`)).toBe(true);

        expect(await spend('key-0')).toBe(true);
        expect(await spend('key-2')).toBe(false);
        expect(await spend(`key-${CAP - 1}`)).toBe(false);
      });

      it('drops counts whose window has passed before any that are still counting', async () => {
        const { lib } = load(false);
        // the oldest half counts for an hour, the newest for 30 s
        for (let i = 0; i < CAP / 2; i++) await lib.checkRateLimit(lib.displayAlertRateLimit, `long-${i}`);
        for (let i = 0; i < CAP / 2; i++) await lib.checkRateLimit(lib.swoopStallReportRateLimit, `short-${i}`);
        now += 31_000;

        for (let i = 0; i < CAP / 2; i++) {
          expect((await lib.checkRateLimit(lib.displayAlertRateLimit, `new-${i}`)).success).toBe(true);
        }

        expect((await lib.checkRateLimit(lib.displayAlertRateLimit, 'long-0')).success).toBe(false);
      });
    });

    it('peeks at the limiter it is given', async () => {
      const { lib } = load(false);
      for (let i = 0; i < 10; i++) await lib.checkRateLimit(lib.forgotPasswordRateLimit, ADDRESS);

      expect((await lib.peekRateLimit(lib.forgotPasswordRateLimit, ADDRESS)).success).toBe(false);
      expect((await lib.peekRateLimit(lib.apiRateLimit, ADDRESS)).success).toBe(true);
    });
  });

  it('falls back to the limiter\'s own budget when redis fails', async () => {
    const { lib, upstash } = load(true);
    jest.spyOn(upstash.Ratelimit.prototype, 'limit').mockRejectedValue(new Error('redis unreachable'));

    const resets = [];
    for (let i = 0; i < 11; i++) resets.push(await lib.checkRateLimit(lib.forgotPasswordRateLimit, ADDRESS));

    expect(resets.filter((r) => r.success)).toHaveLength(10);
    expect((await lib.checkRateLimit(lib.apiRateLimit, ADDRESS)).success).toBe(true);
  });

  it('sends redis each limiter\'s own prefix and the caller\'s identifier', async () => {
    const { withRateLimit, upstash } = load(true);

    await withRateLimit(ok, { strategy: 'api', identifier: 'ip' })(fromAddress());
    await withRateLimit(ok, { strategy: 'auth', identifier: 'ip' })(fromAddress());

    expect(upstash.Ratelimit.spent).toEqual([`api-ops:${ADDRESS}`, `auth:${ADDRESS}`]);
  });
});

describe('getRateLimitHeaders', () => {
  it('returns both IETF and legacy headers when all fields present', () => {
    const resetMs = Date.now() + 60_000;
    const headers = getRateLimitHeaders({
      limit: 10,
      remaining: 5,
      reset: resetMs,
      retryAfter: 30,
    });
    expect(headers['RateLimit-Limit']).toBe('10');
    expect(headers['RateLimit-Remaining']).toBe('5');
    expect(headers['RateLimit-Reset']).toMatch(/^\d+$/);
    expect(headers['X-RateLimit-Limit']).toBe('10');
    expect(headers['X-RateLimit-Remaining']).toBe('5');
    expect(headers['X-RateLimit-Reset']).toBe(String(resetMs));
    expect(headers['Retry-After']).toBe('30');
  });

  it('emits RateLimit-Reset as delta-seconds (ietf), X- form as unix-ms', () => {
    const now = Date.now();
    const future = now + 90_000;
    const headers = getRateLimitHeaders({ reset: future });
    const delta = Number(headers['RateLimit-Reset']);
    expect(delta).toBeGreaterThanOrEqual(89);
    expect(delta).toBeLessThanOrEqual(91);
    expect(headers['X-RateLimit-Reset']).toBe(String(future));
  });

  it('includes Roost-Rate-Limited-Reason when reason supplied', () => {
    const headers = getRateLimitHeaders({ retryAfter: 5, reason: 'key-rate' });
    expect(headers['Roost-Rate-Limited-Reason']).toBe('key-rate');
  });

  it('omits Roost-Rate-Limited-Reason when reason unspecified', () => {
    const headers = getRateLimitHeaders({ limit: 10 });
    expect(headers).not.toHaveProperty('Roost-Rate-Limited-Reason');
  });

  it('omits undefined fields from headers', () => {
    const headers = getRateLimitHeaders({ limit: 10 });
    expect(headers['RateLimit-Limit']).toBe('10');
    expect(headers['X-RateLimit-Limit']).toBe('10');
    expect(headers).not.toHaveProperty('RateLimit-Remaining');
    expect(headers).not.toHaveProperty('RateLimit-Reset');
    expect(headers).not.toHaveProperty('Retry-After');
  });
});
