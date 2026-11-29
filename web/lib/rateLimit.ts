/**
 * Distributed rate limiting via Upstash Redis, with a per-process in-memory
 * fallback when Redis isn't configured.
 */

import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { NextRequest } from 'next/server';
import { edgeSecretConfigured, edgeVouches } from '@/lib/edge.server';

// Missing credentials are tolerated so local dev works without Redis.
let redis: Redis | null = null;

if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
  console.log('[RateLimit] Upstash Redis initialized');
} else {
  // Not "disabled": every endpoint collapses to the same flat 15/min/identifier
  // budget, per replica — a ~18x loosening for signupRateLimit (50/hr) before
  // you multiply by replica count. Say so plainly.
  console.warn(
    '[RateLimit] Upstash Redis not configured — falling back to a per-process ' +
    'in-memory limiter (15 req/min/identifier, NOT shared across replicas). ' +
    'Per-endpoint limits are not enforced in this mode. ' +
    'Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to enable ' +
    'distributed rate limiting.'
  );
}

/**
 * Whether the Upstash-backed limiter is active; false means the per-process
 * in-memory fallback. Consumed by the startup check in `instrumentation.ts`.
 */
export function isDistributedRateLimitEnabled(): boolean {
  return redis !== null;
}

const isDevEnv = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.includes('-dev');

/**
 * session creation, second-factor and passkey steps, llm-key settings: 120/min per ip. one
 * sign-up spends about 5 (the session, then setting up a second factor) and a room shares its
 * venue's address, so 10 a minute refused a class signing up together. second-factor codes at
 * sign-in stay counted per account (mfaAttemptRateLimit), a session needs a firebase id token,
 * and reset emails have the bucket below. the cost: one address can write 120 passkey sign-in
 * challenges a minute without signing in (10-minute docs), and a signed-in user can try 120
 * llm provider keys a minute.
 */
export const authRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(120, '1 m'),
      prefix: 'auth',
      analytics: true,
    })
  : null;

/** password reset emails: 10/min per ip, apart from the auth bucket, since each call can send an email. */
export const forgotPasswordRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(10, '1 m'),
      prefix: 'forgot-password',
      analytics: true,
    })
  : null;

/**
 * Self-serve signup — guards POST /api/users/bootstrap, which creates a
 * `users/{uid}` doc. Far tighter than the general auth limiter, and per IP,
 * so one room shares it: a class of 40 signing up behind a venue's address
 * spends 40 in its hour. 50/hr clears that and still bounds a bot. Dev gets 100/hr.
 */
export const signupRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(isDevEnv ? 100 : 50, '1 h'),
      prefix: 'signup',
      analytics: true,
    })
  : null;

/** Second-factor codes: 10 per 15 min per account, whatever the ip, on every route that checks one. */
export const mfaAttemptRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(10, '15 m'),
      prefix: 'mfa-attempt',
      analytics: true,
    })
  : null;

/** CLI device-code login and the app sign-in handoff: 60/hr per IP prod, 200/hr dev. */
export const tokenExchangeRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(isDevEnv ? 200 : 60, '1 h'),
      prefix: 'token-exchange',
      analytics: true,
    })
  : null;

/**
 * pairing phrase mints, per ip on a bucket of their own: a venue's installers mint from its
 * one address, and so does "generate code" when the person commissioning sits there too. a
 * 50-machine venue mints about 50 in its hour, plus phrases minted again after they lapse;
 * 200 covers that and still bounds a minting loop. a 429 here stops the installer.
 */
export const PAIRING_MINT_RATE_LIMIT_PER_HOUR = 200;

export const pairingMintRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(PAIRING_MINT_RATE_LIMIT_PER_HOUR, '1 h'),
      prefix: 'pairing-mint',
      analytics: true,
    })
  : null;

/**
 * pairing polls by a device code that does not exist, per ip: a made-up code costs a query and
 * finds nothing, so these are spent only on a 404 and read before the lookup (`peekRateLimit`).
 * an installer stops at its first 404 (a poll after its code was used, or deleted on expiry), so
 * a network's own installers miss at most once per code they minted; a code polls into the hour
 * after its mint, hence twice the mint budget.
 */
export const DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR = 2 * PAIRING_MINT_RATE_LIMIT_PER_HOUR;

export const deviceCodePollMissRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR, '1 h'),
      prefix: 'device-code-poll-miss',
      analytics: true,
    })
  : null;

/**
 * pairing phrase authorizations, per signed-in user (per ip before sign-in): /add spends a
 * preview and an authorize on each machine, and a confirm on one already on the site;
 * "generate code" spends one a phrase. 300 pairs a 50-machine venue in an hour, all three
 * calls each, with room for phrases looked up again.
 */
export const PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR = 300;

export const pairingAuthorizeRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR, '1 h'),
      prefix: 'pairing-authorize',
      analytics: true,
    })
  : null;

/**
 * pairing polls by device code, per code and never per ip: a venue's machines
 * share its NAT address, and the fielded installer gives up on a 429. it polls
 * every 5 s (12 a minute) for its code's 10 minutes, so 30 a minute clears that
 * and still stops a loop that lost its sleep; the no-redis fallback's 15 a
 * minute per key clears it too. the code is 64 random bytes, so a key per code
 * opens no guessing.
 */
export const DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE = 30;

export const deviceCodePollRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE, '1 m'),
      prefix: 'device-code-poll',
      analytics: true,
    })
  : null;

/**
 * pairing polls by phrase (`/ADD=`), per ip on a bucket of their own. a phrase
 * is three guessable words that redeem agent credentials, so it keeps the per-ip
 * cap; each machine of a batch has its own phrase, authorized before the install,
 * so a batch spends about one poll per machine.
 */
export const PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR = 300;

export const pairPhrasePollRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR, '1 h'),
      prefix: 'pair-phrase-poll',
      analytics: true,
    })
  : null;

/** Token refresh: 120/hr per IP — agents refresh hourly, so ~120 machines per NAT. */
export const tokenRefreshRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(120, '1 h'),
      prefix: 'token-refresh',
      analytics: true,
    })
  : null;

/** Authenticated user operations: 60/hr per user. */
export const userRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(60, '1 h'),
      prefix: 'user-ops',
      analytics: true,
    })
  : null;

/** Agent alerts: 5/hr per IP — a broken agent must not spam email. */
export const agentAlertRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(5, '1 h'),
      prefix: 'agent-alert',
      analytics: true,
    })
  : null;

/** Verification email resends: 5/hr per user — every call is a real email send. */
export const verifyEmailRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(5, '1 h'),
      prefix: 'verify-email',
      analytics: true,
    })
  : null;

/** Installer uploads: 5/hr per IP against storage abuse; 30/hr in dev. */
export const uploadRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(isDevEnv ? 30 : 5, '1 h'),
      prefix: 'upload',
      analytics: true,
    })
  : null;

/**
 * Screenshot upload urls: 1000/hr per machine. Keyed on the machine, never the
 * client ip — behind Cloudflare every machine at a site shares the site's NAT
 * egress address. Talon visual checks run at up to one per five seconds per
 * machine (720/hr, `lib/talons/visualCheck.server.ts`) and the fielded agent
 * raises on a 429 with no retry, so the ceiling sits above the fastest
 * legitimate cadence with headroom, and still bounds a stuck capture loop or a
 * leaked machine credential.
 */
export const screenshotUploadRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(1000, '1 h'),
      prefix: 'screenshot-upload',
      analytics: true,
    })
  : null;

/**
 * Issue-log upload urls: 5/hr per machine, keyed on the machine for the same
 * NAT reason as screenshots. A person submits an issue by hand, so five an
 * hour is generous, and each url can land up to 150 MiB in the bucket.
 */
export const issueLogsUploadRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(5, '1 h'),
      prefix: 'issue-logs-upload',
      analytics: true,
    })
  : null;

/**
 * fleet session mints, per machine and never per ip (the site's machines share
 * one NAT address): the agent renews every 10 minutes, 6 an hour, so 30 leaves
 * room for service restarts and settings refreshes and still bounds a loop.
 */
export const FLEET_SESSION_RATE_LIMIT_PER_HOUR = 30;

export const fleetSessionRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(FLEET_SESSION_RATE_LIMIT_PER_HOUR, '1 h'),
      prefix: 'fleet-session',
      analytics: true,
    })
  : null;

/** a machine dropping its own fleet grant, per machine: a click, never a loop. */
export const FLEET_GRANT_RATE_LIMIT_PER_MINUTE = 10;

export const fleetGrantRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(FLEET_GRANT_RATE_LIMIT_PER_MINUTE, '1 m'),
      prefix: 'fleet-grant',
      analytics: true,
    })
  : null;

/**
 * Web issue upload urls: 20/hr per user. One call signs a whole issue's
 * screenshots and videos (up to 100 MB), so twenty covers retries and still
 * bounds how much one account can land in the bucket.
 */
export const webIssueUploadRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(20, '1 h'),
      prefix: 'web-issue-upload',
      analytics: true,
    })
  : null;

/**
 * Swoop stall reports: 1 per 30 s per session. A report is one log line about
 * a frozen picture, and a page declares a stall at most once per episode.
 */
export const swoopStallReportRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(1, '30 s'),
      prefix: 'swoop-stall',
      analytics: true,
    })
  : null;

/**
 * Webhook probes: 60/hr per user. A probe posts to a url the caller picks, so
 * this bounds what one account can send while it iterates on a verifier.
 */
export const webhookProbeRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(60, '1 h'),
      prefix: 'webhook-probe',
      analytics: true,
    })
  : null;

/** API key consumers: 300/hr per IP — headroom for CI. */
export const apiRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(300, '1 h'),
      prefix: 'api-ops',
      analytics: true,
    })
  : null;

/** Process alerts: 3/hr per machineId:processName — crash loops must not spam. */
export const processAlertRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(3, '1 h'),
      prefix: 'process-alert',
      analytics: true,
    })
  : null;

/** Display alerts: 1/hr per (machineId, eventType). Drift overrides below. */
export const displayAlertRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(1, '1 h'),
      prefix: 'display-alert',
      analytics: true,
    })
  : null;

/**
 * Drift: 1 per 4h. Drift flaps the most in the field (rack vibration, EDID
 * handshake retries, bad cables); a 1h window still lets one loose cable email
 * the operator six times a day.
 */
export const displayDriftRateLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.fixedWindow(1, '4 h'),
      prefix: 'display-drift',
      analytics: true,
    })
  : null;

/** Drift gets the 4h window, everything else the 1h default. Null without Redis. */
export function getDisplayAlertRateLimit(eventType: string) {
  return eventType === 'display_drift'
    ? displayDriftRateLimit
    : displayAlertRateLimit;
}

/**
 * Client IP, resistant to header spoofing. Precedence runs from
 * infrastructure-controlled to weakest — only headers a trusted hop overwrites
 * or appends are safe:
 *
 *   1. `CF-Connecting-IP` — rewritten at the Cloudflare edge, so a
 *      client-supplied value never survives there. But every origin also
 *      answers requests that came around Cloudflare (measured 2026-10-10),
 *      where the header is whatever the client sent, so with an edge secret
 *      configured it counts only beside `X-Owlette-Edge` (`lib/edge.server.ts`).
 *   2. `X-Forwarded-For`, read RIGHT-TO-LEFT: each proxy appends, so the
 *      right-most entry is our own edge's and everything left of it is
 *      client-seeded. Reading left-most let a caller rotate the header to mint
 *      a fresh bucket per request and defeat the per-IP cap (issue #23).
 *   3. `X-Real-IP` / `X-Railway-IP`.
 *   4. `'unknown'` — all such callers share one bucket.
 *
 * The result is shape-clamped (IP charset, <=64 chars) so a hostile header
 * can't become an oversized or injected Redis key.
 */
export function getClientIp(request: NextRequest): string {
  const cfConnectingIp = request.headers.get('cf-connecting-ip');
  if (cfConnectingIp && (!edgeSecretConfigured() || edgeVouches(request.headers.get('x-owlette-edge')))) {
    return normalizeIp(cfConnectingIp);
  }

  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    // Right-most = appended by our edge; everything left is client-controlled.
    const ips = forwardedFor.split(',');
    return normalizeIp(ips[ips.length - 1]);
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp) {
    return normalizeIp(realIp);
  }

  const railwayIp = request.headers.get('x-railway-ip');
  if (railwayIp) {
    return normalizeIp(railwayIp);
  }

  return 'unknown';
}

/**
 * Trim and shape-clamp an IP token to the IPv4/IPv6 charset. 'unknown' for
 * anything else, so a hostile header can't become a Redis key.
 */
function normalizeIp(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !/^[0-9a-fA-F.:]+$/.test(trimmed)) {
    return 'unknown';
  }
  return trimmed.slice(0, 64);
}

/** Per-process fallback when Redis is unavailable. Fixed window, self-cleaning. */
const inMemoryStore = new Map<string, { count: number; resetAt: number }>();
const IN_MEMORY_WINDOW_MS = 60_000; // 1 minute
const IN_MEMORY_MAX_REQUESTS = 15; // per window per identifier

function checkInMemoryRateLimit(identifier: string): {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfter?: number;
} {
  const now = Date.now();
  const entry = inMemoryStore.get(identifier);

  if (!entry || now >= entry.resetAt) {
    const resetAt = now + IN_MEMORY_WINDOW_MS;
    inMemoryStore.set(identifier, { count: 1, resetAt });
    return {
      success: true,
      limit: IN_MEMORY_MAX_REQUESTS,
      remaining: IN_MEMORY_MAX_REQUESTS - 1,
      reset: resetAt,
    };
  }

  entry.count++;
  const remaining = Math.max(0, IN_MEMORY_MAX_REQUESTS - entry.count);
  if (entry.count > IN_MEMORY_MAX_REQUESTS) {
    return {
      success: false,
      limit: IN_MEMORY_MAX_REQUESTS,
      remaining: 0,
      reset: entry.resetAt,
      retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return {
    success: true,
    limit: IN_MEMORY_MAX_REQUESTS,
    remaining,
    reset: entry.resetAt,
  };
}

/** the in-memory budget's verdict on `identifier`, spending none. */
function peekInMemoryRateLimit(identifier: string): Awaited<ReturnType<typeof checkRateLimit>> {
  const now = Date.now();
  const entry = inMemoryStore.get(identifier);
  if (!entry || now >= entry.resetAt || entry.count < IN_MEMORY_MAX_REQUESTS) {
    return { success: true };
  }
  return {
    success: false,
    limit: IN_MEMORY_MAX_REQUESTS,
    remaining: 0,
    reset: entry.resetAt,
    retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
  };
}

// Evict expired entries — unbounded growth otherwise.
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of inMemoryStore) {
    if (now >= entry.resetAt) {
      inMemoryStore.delete(key);
    }
  }
}, 60_000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

/** Check a limit for `identifier` (IP, user id, ...); falls back to in-memory. */
export async function checkRateLimit(
  ratelimiter: Ratelimit | null,
  identifier: string
): Promise<{
  success: boolean;
  limit?: number;
  remaining?: number;
  reset?: number;
  retryAfter?: number;
}> {
  // E2E escape hatch: back-to-back admin calls across specs trip the 15/min
  // in-memory bucket. Set only in playwright.config.ts's webServer env.
  if (process.env.E2E_DISABLE_RATE_LIMIT === 'true') {
    return { success: true };
  }

  if (!ratelimiter) {
    return checkInMemoryRateLimit(identifier);
  }

  try {
    const result = await ratelimiter.limit(identifier);

    return {
      success: result.success,
      limit: result.limit,
      remaining: result.remaining,
      reset: result.reset,
      retryAfter: result.success ? undefined : Math.ceil((result.reset - Date.now()) / 1000),
    };
  } catch (error) {
    console.error('[RateLimit] Redis error, falling back to in-memory rate limit:', error);
    // Degrade to in-memory rather than fail open.
    return checkInMemoryRateLimit(identifier);
  }
}

/**
 * Whether `identifier` has budget left, spending none: for a limit spent only on some outcomes,
 * read before the work and spent with `checkRateLimit` after it. Falls back to in-memory.
 */
export async function peekRateLimit(
  ratelimiter: Ratelimit | null,
  identifier: string
): Promise<Awaited<ReturnType<typeof checkRateLimit>>> {
  if (process.env.E2E_DISABLE_RATE_LIMIT === 'true') {
    return { success: true };
  }

  if (!ratelimiter) {
    return peekInMemoryRateLimit(identifier);
  }

  try {
    const { remaining, reset, limit } = await ratelimiter.getRemaining(identifier);
    if (remaining > 0) {
      return { success: true };
    }
    return {
      success: false,
      limit,
      remaining: 0,
      reset,
      retryAfter: Math.max(1, Math.ceil((reset - Date.now()) / 1000)),
    };
  } catch (error) {
    console.error('[RateLimit] Redis error, falling back to in-memory rate limit:', error);
    return peekInMemoryRateLimit(identifier);
  }
}

/** 429 reason taxonomy, emitted as the `Roost-Rate-Limited-Reason` header. */
export type RateLimitedReason =
  | 'global-rate'
  | 'endpoint-rate'
  | 'key-rate'
  | 'site-concurrency';

/**
 * Rate limit response headers. Emits both the IETF draft names (`RateLimit-*`)
 * and the legacy `X-RateLimit-*` ones so existing clients keep working.
 * Note the reset units differ: `RateLimit-Reset` is delta-seconds,
 * `X-RateLimit-Reset` is an epoch-ms timestamp.
 */
export function getRateLimitHeaders(result: {
  limit?: number;
  remaining?: number;
  reset?: number;
  retryAfter?: number;
  reason?: RateLimitedReason;
}): Record<string, string> {
  const headers: Record<string, string> = {};

  if (result.limit !== undefined) {
    headers['RateLimit-Limit'] = result.limit.toString();
    headers['X-RateLimit-Limit'] = result.limit.toString();
  }

  if (result.remaining !== undefined) {
    headers['RateLimit-Remaining'] = result.remaining.toString();
    headers['X-RateLimit-Remaining'] = result.remaining.toString();
  }

  if (result.reset !== undefined) {
    const deltaSeconds = Math.max(0, Math.ceil((result.reset - Date.now()) / 1000));
    headers['RateLimit-Reset'] = deltaSeconds.toString();
    headers['X-RateLimit-Reset'] = result.reset.toString();
  }

  if (result.retryAfter !== undefined) {
    headers['Retry-After'] = result.retryAfter.toString();
  }

  if (result.reason) {
    headers['Roost-Rate-Limited-Reason'] = result.reason;
  }

  return headers;
}
