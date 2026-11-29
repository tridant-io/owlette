/**
 * An in-memory `@upstash/ratelimit`: the budgets and windows `lib/rateLimit.ts` declares, one
 * counter per limiter prefix and identifier, so a route runs its real limiters as deployed.
 * Windows turn on the epoch, as Upstash's fixed window does; a sliding window is counted as a
 * fixed one. Set `UPSTASH_REDIS_REST_URL` and `_TOKEN` before `@/lib/rateLimit` loads, and:
 *
 *   jest.mock('@upstash/redis', () => ({ Redis: class {} }));
 *   jest.mock('@upstash/ratelimit', () => jest.requireActual('../helpers/fakeUpstash'));
 */

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

type Limiter = { tokens: number; windowMs: number };

function windowMs(window: string): number {
  const [amount, unit] = window.split(' ');
  return Number(amount) * UNIT_MS[unit];
}

export class Ratelimit {
  /** every `prefix:identifier` a limiter spent, in order; one list for the test file, so clear it per test. */
  static readonly spent: string[] = [];

  static fixedWindow(tokens: number, window: string): Limiter {
    return { tokens, windowMs: windowMs(window) };
  }

  static slidingWindow(tokens: number, window: string): Limiter {
    return { tokens, windowMs: windowMs(window) };
  }

  private readonly counts = new Map<string, number>();

  constructor(private readonly config: { prefix: string; limiter: Limiter }) {}

  private window(identifier: string) {
    const span = this.config.limiter.windowMs;
    const start = Math.floor(Date.now() / span) * span;
    return { key: `${this.config.prefix}:${identifier}:${start}`, reset: start + span };
  }

  async limit(identifier: string) {
    const { tokens } = this.config.limiter;
    const { key, reset } = this.window(identifier);
    Ratelimit.spent.push(`${this.config.prefix}:${identifier}`);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return {
      success: count <= tokens,
      limit: tokens,
      remaining: Math.max(0, tokens - count),
      reset,
      pending: Promise.resolve(),
    };
  }

  async getRemaining(identifier: string) {
    const { tokens } = this.config.limiter;
    const { key, reset } = this.window(identifier);
    return { remaining: Math.max(0, tokens - (this.counts.get(key) ?? 0)), reset, limit: tokens };
  }
}
