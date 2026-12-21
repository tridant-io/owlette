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
    // the client's default, said here because `withRateLimit` leans on it: limiter calls
    // started in one tick leave as one request
    enableAutoPipelining: true,
  });
  console.log('[RateLimit] Upstash Redis initialized');
} else {
  // not "disabled": each limiter keeps its own limit, but per replica, so n
  // replicas allow n times every limit. say so plainly.
  console.warn(
    '[RateLimit] Upstash Redis not configured — falling back to a per-process ' +
    'in-memory limiter (each limiter keeps its own limit, NOT shared across replicas). ' +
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

const WINDOW_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 };

/**
 * a limiter's declared budget beside its upstash instance (null without redis), so the
 * in-memory fallback counts each limiter under its own prefix and limit, as redis does.
 */
export interface RateLimiter {
  prefix: string;
  tokens: number;
  windowMs: number;
  upstash: Ratelimit | null;
}

function rateLimiter(
  prefix: string,
  algorithm: 'fixedWindow' | 'slidingWindow',
  tokens: number,
  window: `${number} ${keyof typeof WINDOW_UNIT_MS}`,
): RateLimiter {
  const [amount, unit] = window.split(' ') as [string, keyof typeof WINDOW_UNIT_MS];
  return {
    prefix,
    tokens,
    windowMs: Number(amount) * WINDOW_UNIT_MS[unit],
    // no analytics: it adds a redis write to every check, its events never expire and
    // keep the identifier (often an ip), and nothing reads them
    upstash: redis
      ? new Ratelimit({ redis, limiter: Ratelimit[algorithm](tokens, window), prefix })
      : null,
  };
}

/**
 * session creation, second-factor and passkey steps, llm-key settings: 120/min per ip. one
 * sign-up spends about 5 (the session, then setting up a second factor) and a room shares its
 * venue's address, so 10 a minute refused a class signing up together. second-factor codes at
 * sign-in stay counted per account (mfaAttemptRateLimit), a session needs a firebase id token,
 * and reset emails have the bucket below. the cost: one address can write 120 passkey sign-in
 * challenges a minute without signing in (10-minute docs), and a signed-in user can try 120
 * llm provider keys a minute.
 */
export const authRateLimit = rateLimiter('auth', 'slidingWindow', 120, '1 m');

/** password reset emails: 10/min per ip, apart from the auth bucket, since each call can send an email. */
export const forgotPasswordRateLimit = rateLimiter('forgot-password', 'slidingWindow', 10, '1 m');

/**
 * Self-serve signup — guards POST /api/users/bootstrap, which creates a
 * `users/{uid}` doc. Per IP, so one room shares it: a conference hall signing
 * up behind a venue's address spends one per person in its hour. 300/hr clears
 * a hall of 250 and still bounds a bot.
 */
export const signupRateLimit = rateLimiter('signup', 'slidingWindow', 300, '1 h');

/** Second-factor codes: 10 per 15 min per account, whatever the ip, on every route that checks one. */
export const mfaAttemptRateLimit = rateLimiter('mfa-attempt', 'slidingWindow', 10, '15 m');

/** CLI device-code login and the app sign-in handoff: 60/hr per IP prod, 200/hr dev. */
export const tokenExchangeRateLimit = rateLimiter(
  'token-exchange',
  'slidingWindow',
  isDevEnv ? 200 : 60,
  '1 h',
);

/**
 * pairing phrase mints, per ip on a bucket of their own: a venue's installers mint from its
 * one address, and so does "generate code" when the person commissioning sits there too. a
 * 50-machine venue mints about 50 in its hour, plus phrases minted again after they lapse;
 * 200 covers that and still bounds a minting loop. a 429 here stops the installer.
 */
export const PAIRING_MINT_RATE_LIMIT_PER_HOUR = 200;

export const pairingMintRateLimit = rateLimiter(
  'pairing-mint',
  'slidingWindow',
  PAIRING_MINT_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/**
 * pairing polls by a device code that does not exist, per ip: a made-up code costs a query and
 * finds nothing, so these are spent only on a 404 and read before the lookup (`peekRateLimit`).
 * an installer stops at its first 404 (a poll after its code was used, or deleted on expiry), so
 * a network's own installers miss at most once per code they minted; a code polls into the hour
 * after its mint, hence twice the mint budget.
 */
export const DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR = 2 * PAIRING_MINT_RATE_LIMIT_PER_HOUR;

export const deviceCodePollMissRateLimit = rateLimiter(
  'device-code-poll-miss',
  'fixedWindow',
  DEVICE_CODE_POLL_MISS_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/**
 * pairing phrase authorizations, per signed-in user (per ip before sign-in): /add spends a
 * preview and an authorize on each machine, and a confirm on one already on the site;
 * "generate code" spends one a phrase. 300 pairs a 50-machine venue in an hour, all three
 * calls each, with room for phrases looked up again.
 */
export const PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR = 300;

export const pairingAuthorizeRateLimit = rateLimiter(
  'pairing-authorize',
  'slidingWindow',
  PAIRING_AUTHORIZE_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/**
 * pairing polls by device code, per code and never per ip: a venue's machines
 * share its NAT address, and the fielded installer gives up on a 429. it polls
 * every 5 s (12 a minute) for its code's 10 minutes, so 30 a minute clears that
 * and still stops a loop that lost its sleep. the code is 64 random bytes, so a
 * key per code opens no guessing.
 */
export const DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE = 30;

export const deviceCodePollRateLimit = rateLimiter(
  'device-code-poll',
  'fixedWindow',
  DEVICE_CODE_POLL_RATE_LIMIT_PER_MINUTE,
  '1 m',
);

/**
 * pairing polls by phrase (`/ADD=`), per ip on a bucket of their own. a phrase
 * is three guessable words that redeem agent credentials, so it keeps the per-ip
 * cap; each machine of a batch has its own phrase, authorized before the install,
 * so a batch spends about one poll per machine.
 */
export const PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR = 300;

export const pairPhrasePollRateLimit = rateLimiter(
  'pair-phrase-poll',
  'fixedWindow',
  PAIR_PHRASE_POLL_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/** Token refresh: 120/hr per IP — agents refresh hourly, so ~120 machines per NAT. */
export const tokenRefreshRateLimit = rateLimiter('token-refresh', 'slidingWindow', 120, '1 h');

/** Authenticated user operations: 60/hr per user. */
export const userRateLimit = rateLimiter('user-ops', 'fixedWindow', 60, '1 h');

/** Agent alerts: 5/hr per IP — a broken agent must not spam email. */
export const agentAlertRateLimit = rateLimiter('agent-alert', 'fixedWindow', 5, '1 h');

/** Verification email resends: 5/hr per user — every call is a real email send. */
export const verifyEmailRateLimit = rateLimiter('verify-email', 'fixedWindow', 5, '1 h');

/** Installer uploads: 5/hr per IP against storage abuse; 30/hr in dev. */
export const uploadRateLimit = rateLimiter('upload', 'fixedWindow', isDevEnv ? 30 : 5, '1 h');

/**
 * Screenshot upload urls: 1000/hr per machine. Keyed on the machine, never the
 * client ip — behind Cloudflare every machine at a site shares the site's NAT
 * egress address. Talon visual checks run at up to one per five seconds per
 * machine (720/hr, `lib/talons/visualCheck.server.ts`) and the fielded agent
 * raises on a 429 with no retry, so the ceiling sits above the fastest
 * legitimate cadence with headroom, and still bounds a stuck capture loop or a
 * leaked machine credential.
 */
export const screenshotUploadRateLimit = rateLimiter(
  'screenshot-upload',
  'fixedWindow',
  1000,
  '1 h',
);

/**
 * Issue-log upload urls: 5/hr per machine, keyed on the machine for the same
 * NAT reason as screenshots. A person submits an issue by hand, so five an
 * hour is generous, and each url can land up to 150 MiB in the bucket.
 */
export const issueLogsUploadRateLimit = rateLimiter('issue-logs-upload', 'fixedWindow', 5, '1 h');

/**
 * fleet session mints, per machine and never per ip (the site's machines share
 * one NAT address): the agent renews every 10 minutes, 6 an hour, so 30 leaves
 * room for service restarts and settings refreshes and still bounds a loop.
 */
export const FLEET_SESSION_RATE_LIMIT_PER_HOUR = 30;

export const fleetSessionRateLimit = rateLimiter(
  'fleet-session',
  'fixedWindow',
  FLEET_SESSION_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/** a machine dropping its own fleet grant, per machine: a click, never a loop. */
export const FLEET_GRANT_RATE_LIMIT_PER_MINUTE = 10;

export const fleetGrantRateLimit = rateLimiter(
  'fleet-grant',
  'fixedWindow',
  FLEET_GRANT_RATE_LIMIT_PER_MINUTE,
  '1 m',
);

/**
 * a paired machine's own calls (its site, swoop, hoot key and screenshot routes), per machine
 * and never per ip, for the same NAT reason. a machine reads its site every 15 minutes and, with
 * swoop on, mints a doorbell token every 195-240 s and refreshes a live session's bundle every
 * 240 s: about 40 an hour. while signaling is down under a live session the streamer asks for a
 * bundle every 20 s, about 200 an hour, so 300 (what one machine alone on its address had
 * before) keeps that machine able to redial and still stops a loop at 5 a minute. a call whose
 * token does not verify counts per ip against `apiRateLimit` instead (`withRateLimit`).
 */
export const AGENT_API_RATE_LIMIT_PER_HOUR = 300;

export const agentApiRateLimit = rateLimiter(
  'agent-api',
  'fixedWindow',
  AGENT_API_RATE_LIMIT_PER_HOUR,
  '1 h',
);

/**
 * Web issue upload urls: 20/hr per user. One call signs a whole issue's
 * screenshots and videos (up to 100 MB), so twenty covers retries and still
 * bounds how much one account can land in the bucket.
 */
export const webIssueUploadRateLimit = rateLimiter('web-issue-upload', 'fixedWindow', 20, '1 h');

/**
 * Swoop stall reports: 1 per 30 s per session. A report is one log line about
 * a frozen picture, and a page declares a stall at most once per episode.
 */
export const swoopStallReportRateLimit = rateLimiter('swoop-stall', 'fixedWindow', 1, '30 s');

/**
 * Swoop end reports: 10 a minute per session and caller. A report is one log
 * line about an end the page reconnects from, and its reconnect ladder waits 1
 * to 2 s before the first retry and doubles from there.
 */
export const swoopEndReportRateLimit = rateLimiter('swoop-end-report', 'fixedWindow', 10, '1 m');

/**
 * Webhook probes: 60/hr per user. A probe posts to a url the caller picks, so
 * this bounds what one account can send while it iterates on a verifier.
 */
export const webhookProbeRateLimit = rateLimiter('webhook-probe', 'fixedWindow', 60, '1 h');

/** API key consumers: 300/hr per IP — headroom for CI. */
export const apiRateLimit = rateLimiter('api-ops', 'fixedWindow', 300, '1 h');

/** Process alerts: 3/hr per machineId:processName — crash loops must not spam. */
export const processAlertRateLimit = rateLimiter('process-alert', 'fixedWindow', 3, '1 h');

/** Display alerts: 1/hr per (machineId, eventType). Drift overrides below. */
export const displayAlertRateLimit = rateLimiter('display-alert', 'fixedWindow', 1, '1 h');

/**
 * Drift: 1 per 4h. Drift flaps the most in the field (rack vibration, EDID
 * handshake retries, bad cables); a 1h window still lets one loose cable email
 * the operator six times a day.
 */
export const displayDriftRateLimit = rateLimiter('display-drift', 'fixedWindow', 1, '4 h');

/** Drift gets the 4h window, everything else the 1h default. */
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

/**
 * Per-process fallback when Redis is unavailable: each limiter's own limit, in a fixed window
 * from its first request. Self-cleaning, and capped: a count lives as long as its limiter's
 * window (up to 4 h), so the cap, not the sweep, bounds the map.
 */
const inMemoryStore = new Map<string, { count: number; resetAt: number }>();
const IN_MEMORY_MAX_ENTRIES = 10_000;

function evictExpired(now: number) {
  for (const [key, entry] of inMemoryStore) {
    if (now >= entry.resetAt) {
      inMemoryStore.delete(key);
    }
  }
}

/** room for one more count: expired ones go first, then the oldest (a map keeps insertion order). */
function makeRoom(now: number) {
  if (inMemoryStore.size < IN_MEMORY_MAX_ENTRIES) return;
  evictExpired(now);
  if (inMemoryStore.size >= IN_MEMORY_MAX_ENTRIES) {
    inMemoryStore.delete(inMemoryStore.keys().next().value as string);
  }
}

/** keyed as upstash keys it, so limiters sharing an identifier never share a count. */
function inMemoryKey(limiter: RateLimiter, identifier: string): string {
  return `${limiter.prefix}:${identifier}`;
}

function checkInMemoryRateLimit(limiter: RateLimiter, identifier: string): {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfter?: number;
} {
  const now = Date.now();
  const key = inMemoryKey(limiter, identifier);
  const entry = inMemoryStore.get(key);

  if (!entry || now >= entry.resetAt) {
    const resetAt = now + limiter.windowMs;
    // a renewed count moves to the back, so the oldest is the first in the map
    inMemoryStore.delete(key);
    makeRoom(now);
    inMemoryStore.set(key, { count: 1, resetAt });
    return {
      success: true,
      limit: limiter.tokens,
      remaining: limiter.tokens - 1,
      reset: resetAt,
    };
  }

  entry.count++;
  const remaining = Math.max(0, limiter.tokens - entry.count);
  if (entry.count > limiter.tokens) {
    return {
      success: false,
      limit: limiter.tokens,
      remaining: 0,
      reset: entry.resetAt,
      retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return {
    success: true,
    limit: limiter.tokens,
    remaining,
    reset: entry.resetAt,
  };
}

/** the in-memory budget's verdict on `identifier`, spending none. */
function peekInMemoryRateLimit(
  limiter: RateLimiter,
  identifier: string,
): Awaited<ReturnType<typeof checkRateLimit>> {
  const now = Date.now();
  const entry = inMemoryStore.get(inMemoryKey(limiter, identifier));
  if (!entry || now >= entry.resetAt || entry.count < limiter.tokens) {
    return { success: true };
  }
  return {
    success: false,
    limit: limiter.tokens,
    remaining: 0,
    reset: entry.resetAt,
    retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
  };
}

// Evict expired entries between requests too.
const cleanupTimer = setInterval(() => evictExpired(Date.now()), 60_000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

/** Check `limiter` for `identifier` (IP, user id, ...); falls back to in-memory. */
export async function checkRateLimit(
  limiter: RateLimiter,
  identifier: string
): Promise<{
  success: boolean;
  limit?: number;
  remaining?: number;
  reset?: number;
  retryAfter?: number;
}> {
  // E2E escape hatch: back-to-back admin calls across specs trip the
  // in-memory limits. Set only in playwright.config.ts's webServer env.
  if (process.env.E2E_DISABLE_RATE_LIMIT === 'true') {
    return { success: true };
  }

  if (!limiter.upstash) {
    return checkInMemoryRateLimit(limiter, identifier);
  }

  try {
    const result = await limiter.upstash.limit(identifier);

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
    return checkInMemoryRateLimit(limiter, identifier);
  }
}

/**
 * Whether `identifier` has budget left, spending none: for a limit spent only on some outcomes,
 * read before the work and spent with `checkRateLimit` after it. Falls back to in-memory.
 */
export async function peekRateLimit(
  limiter: RateLimiter,
  identifier: string
): Promise<Awaited<ReturnType<typeof checkRateLimit>>> {
  if (process.env.E2E_DISABLE_RATE_LIMIT === 'true') {
    return { success: true };
  }

  if (!limiter.upstash) {
    return peekInMemoryRateLimit(limiter, identifier);
  }

  try {
    const { remaining, reset, limit } = await limiter.upstash.getRemaining(identifier);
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
    return peekInMemoryRateLimit(limiter, identifier);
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
