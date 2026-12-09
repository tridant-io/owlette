/**
 * Two-layer per-capability rate limiter with isolated user, system and machine buckets —
 * hoot bursts and scheduled jobs can't squeeze human operators out of quota.
 *
 * Layer 1: per-process token bucket keyed `{bucket}:{subject}:{capability}`,
 * refilling at `limit / 60s`. Best-effort CACHE, not enforcement — railway runs
 * N replicas each with its own Map, so a caller can pass it N times in parallel.
 *
 * Layer 2 (authoritative): 10-shard fixed-window counter at
 *   `sites/{siteId}/rate_limits/{bucket}/subjects/{subjectHash}/capabilities/{capability}/shards/{0..9}`
 * Each request increments one random shard in a transaction; the check sums all
 * 10. Sharding lifts firestore's 1 write/sec/doc contention ceiling to ~10.
 * Stale shards reset transactionally on read-modify-write, so it self-heals.
 * That is three round trips. The capabilities in `WINDOW_COUNTED` are counted
 * in two instead (`checkWindowLimit`), in documents of their own.
 *
 * `checkRateLimit(actor, capability, siteId)` fails fast on layer 1 so a hot
 * loop on one replica never reaches firestore.
 */

import crypto from 'crypto';
import { getAdminDb } from '@/lib/firebase-admin';
import logger from '@/lib/logger';
import {
  type Actor,
  type Capability,
  Capability as CapabilityEnum,
} from '@/lib/capabilities';
import type { RateLimitedReason } from '@/lib/rateLimit';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { emitSecurityBoundaryMetric } from '@/lib/securityBoundaryMetrics.server';

export interface CapabilityLimit {
  /** Tokens granted per 60-second window. */
  perMinute: number;
}

/**
 * Per-actor ceilings for humans (sessions + api keys): tight enough to blunt a
 * misconfigured CI loop, well above the fastest human dashboard user.
 */
export const USER_LIMITS: Readonly<Record<Capability, CapabilityLimit>> = {
  [CapabilityEnum.MACHINE_EXEC_COMMAND]: { perMinute: 60 },
  [CapabilityEnum.MACHINE_VIEW]: { perMinute: 60 },
  // swoop session starts and 5-minute lease renewals, never a per-frame path.
  // Tighter than MACHINE_VIEW's 60 because each start spawns a streamer process
  // on the machine itself — and because an unlisted capability would fail OPEN
  // below, so these two entries are the ceiling, not a formality.
  [CapabilityEnum.MACHINE_REMOTE_CONTROL]: { perMinute: 10 },
  [CapabilityEnum.MACHINE_REMOTE_VIEW]: { perMinute: 20 },
  // Keeps the ceiling the route carried while it was MACHINE_CONFIG_WRITE.
  [CapabilityEnum.SWOOP_SETTINGS_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.FLEET_SETTINGS_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.MACHINE_CONFIG_WRITE]: { perMinute: 30 },
  [CapabilityEnum.MACHINE_REMOVE]: { perMinute: 5 },
  [CapabilityEnum.DEPLOYMENT_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.DISTRIBUTION_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.UNINSTALL_TRIGGER]: { perMinute: 30 },
  [CapabilityEnum.PRESET_MANAGE]: { perMinute: 60 },
  [CapabilityEnum.SITE_MEMBER_MANAGE]: { perMinute: 30 },
  // Destructive and rare — matches MACHINE_REMOVE rather than the 30/min admin verbs.
  [CapabilityEnum.SITE_DELETE]: { perMinute: 5 },
  [CapabilityEnum.SITE_BILLING_MANAGE]: { perMinute: 10 },
  [CapabilityEnum.WEBHOOK_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.SITE_LOGS_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.TALON_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.ALERT_RULES_MANAGE]: { perMinute: 60 },
  [CapabilityEnum.AGENT_TOKEN_REVOKE]: { perMinute: 5 },
  [CapabilityEnum.MACHINE_ENROLL]: { perMinute: 5 },
  [CapabilityEnum.USER_ROLE_MANAGE]: { perMinute: 10 },
  [CapabilityEnum.USER_DELETE]: { perMinute: 5 },
  [CapabilityEnum.SYSTEM_PRESET_MANAGE]: { perMinute: 30 },
  [CapabilityEnum.INSTALLER_MANAGE]: { perMinute: 10 },
  [CapabilityEnum.ISSUE_MANAGE]: { perMinute: 60 },
  [CapabilityEnum.GLOBAL_SETTINGS_WRITE]: { perMinute: 10 },
  [CapabilityEnum.USER_SELF_PREFS]: { perMinute: 120 },
  [CapabilityEnum.USER_SELF_DELETE]: { perMinute: 1 },
};

/**
 * System bucket — 5x user. Hoot autonomous mode and scheduled sweeps produce
 * legitimate bursts that human traffic never does.
 */
export const SYSTEM_LIMITS: Readonly<Record<Capability, CapabilityLimit>> = {
  [CapabilityEnum.MACHINE_EXEC_COMMAND]: { perMinute: 300 },
  [CapabilityEnum.MACHINE_VIEW]: { perMinute: 300 },
  [CapabilityEnum.MACHINE_REMOTE_CONTROL]: { perMinute: 50 },
  [CapabilityEnum.MACHINE_REMOTE_VIEW]: { perMinute: 100 },
  [CapabilityEnum.SWOOP_SETTINGS_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.FLEET_SETTINGS_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.MACHINE_CONFIG_WRITE]: { perMinute: 150 },
  [CapabilityEnum.MACHINE_REMOVE]: { perMinute: 25 },
  [CapabilityEnum.DEPLOYMENT_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.DISTRIBUTION_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.UNINSTALL_TRIGGER]: { perMinute: 150 },
  [CapabilityEnum.PRESET_MANAGE]: { perMinute: 300 },
  [CapabilityEnum.SITE_MEMBER_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.SITE_DELETE]: { perMinute: 25 },
  [CapabilityEnum.SITE_BILLING_MANAGE]: { perMinute: 50 },
  [CapabilityEnum.WEBHOOK_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.SITE_LOGS_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.TALON_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.ALERT_RULES_MANAGE]: { perMinute: 300 },
  [CapabilityEnum.AGENT_TOKEN_REVOKE]: { perMinute: 25 },
  [CapabilityEnum.MACHINE_ENROLL]: { perMinute: 25 },
  [CapabilityEnum.USER_ROLE_MANAGE]: { perMinute: 50 },
  [CapabilityEnum.USER_DELETE]: { perMinute: 25 },
  [CapabilityEnum.SYSTEM_PRESET_MANAGE]: { perMinute: 150 },
  [CapabilityEnum.INSTALLER_MANAGE]: { perMinute: 50 },
  [CapabilityEnum.ISSUE_MANAGE]: { perMinute: 300 },
  [CapabilityEnum.GLOBAL_SETTINGS_WRITE]: { perMinute: 50 },
  [CapabilityEnum.USER_SELF_PREFS]: { perMinute: 600 },
  [CapabilityEnum.USER_SELF_DELETE]: { perMinute: 5 },
};

/**
 * Machine bucket — a granted machine on the fleet routes, which holds only
 * these two (`hasCapability`). Commands at the user ceiling; views higher,
 * because the stdio script polls a running call's result about once a second.
 */
export const MACHINE_LIMITS: Readonly<Partial<Record<Capability, CapabilityLimit>>> = {
  [CapabilityEnum.MACHINE_EXEC_COMMAND]: { perMinute: 60 },
  [CapabilityEnum.MACHINE_VIEW]: { perMinute: 300 },
};

export type Bucket = 'user' | 'system' | 'machine';
export const SHARD_COUNT = 10;
export const WINDOW_SEC = 60;

/**
 * the capabilities `checkWindowLimit` counts: swoop's two, where a grant waited
 * on the transaction's three round trips. a budget belongs to its capability
 * and every route under it spends the same one, so the form goes by capability
 * and never by route: one budget kept in two counters would admit twice.
 */
export const WINDOW_COUNTED: ReadonlySet<Capability> = new Set([
  CapabilityEnum.MACHINE_REMOTE_CONTROL,
  CapabilityEnum.MACHINE_REMOTE_VIEW,
]);
/** how long past its window a window's shard stays readable, for whoever is looking into a refusal. */
const WINDOW_SHARD_RETAIN_SEC = 3600;

export interface RateLimitMetadata {
  limit: number;
  remaining: number;
  resetAtMs: number;
  rateLimitReason: RateLimitedReason;
}

export type RateLimitResult =
  | ({ ok: true } & Partial<RateLimitMetadata>)
  | ({ ok: false; reason: 'rate_limited'; retryAfterSec: number } & RateLimitMetadata);

type RateLimitObservationSource = 'in_memory' | 'firestore';

/** Sessions and api keys map to `'user'`; hoot / scheduled jobs to `'system'`; a granted machine to `'machine'`. */
export function bucketForActor(actor: Actor): Bucket {
  if (actor.type === 'system') return 'system';
  if (actor.type === 'machine') return 'machine';
  return 'user';
}

function limitsFor(bucket: Bucket): Readonly<Partial<Record<Capability, CapabilityLimit>>> {
  if (bucket === 'system') return SYSTEM_LIMITS;
  if (bucket === 'machine') return MACHINE_LIMITS;
  return USER_LIMITS;
}

/** Stable display identifier for an actor inside its bucket. */
export function actorIdentifier(actor: Actor): string {
  if (actor.type === 'system') return actor.name;
  if (actor.type === 'machine') return actor.machineId;
  return actor.apiKeyId ?? actor.userId;
}

/**
 * Authoritative subject: sessions by uid, API-key calls by key id, system by
 * name, a machine by site and machine id. machine ids are hostnames, reused
 * across sites, and the in-memory key carries no site.
 */
export function rateLimitSubjectKey(actor: Actor): string {
  if (actor.type === 'system') return `system:${actor.name}`;
  if (actor.type === 'machine') return `machine:${actor.siteId}:${actor.machineId}`;
  if (actor.apiKeyId) return `apiKey:${actor.apiKeyId}`;
  return `user:${actor.userId}`;
}

export function rateLimitSubjectDocId(subjectKey: string): string {
  return crypto.createHash('sha256').update(subjectKey).digest('hex').slice(0, 32);
}

function rateLimitedReasonForActor(actor: Actor): RateLimitedReason {
  return actor.type === 'user' && actor.apiKeyId ? 'key-rate' : 'endpoint-rate';
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  if (result.limit === undefined || result.remaining === undefined || result.resetAtMs === undefined) {
    return {};
  }

  const resetDeltaSec = Math.max(0, Math.ceil((result.resetAtMs - Date.now()) / 1000));
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(result.limit),
    'RateLimit-Remaining': String(result.remaining),
    'RateLimit-Reset': String(resetDeltaSec),
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(result.resetAtMs),
  };

  if (!result.ok) {
    headers['Retry-After'] = String(result.retryAfterSec);
    headers['Roost-Rate-Limited-Reason'] = result.rateLimitReason;
  }

  return headers;
}

// layer 1 — in-memory token bucket (best-effort)

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

/**
 * Per-process token buckets, keyed by bucket + stable subject so sessions, API
 * keys, and system actors never share one. NOT shared across replicas.
 */
const inMemoryBuckets = new Map<string, TokenBucket>();

function inMemoryKey(actor: Actor, capability: Capability): string {
  return `${bucketForActor(actor)}:${rateLimitSubjectKey(actor)}:${capability}`;
}

/**
 * Best-effort burst check; consumes a token if one is available. Refill =
 * `perMinute / 60`/s, capacity = `perMinute` (fresh actors start full).
 * Multi-replica deployments leak ~`replicas × perMinute` before layer 2 catches up.
 */
export function checkInMemoryBurst(
  actor: Actor,
  capability: Capability
): boolean {
  const limit = limitsFor(bucketForActor(actor))[capability];
  if (!limit) return true; // no limit configured -> allow
  const capacity = limit.perMinute;
  const refillPerMs = capacity / (WINDOW_SEC * 1000);

  const key = inMemoryKey(actor, capability);
  const now = Date.now();
  const existing = inMemoryBuckets.get(key);

  if (!existing) {
    // Fresh actor: full bucket, consume one.
    inMemoryBuckets.set(key, { tokens: capacity - 1, lastRefillMs: now });
    return true;
  }

  const elapsedMs = Math.max(0, now - existing.lastRefillMs);
  const refilled = Math.min(capacity, existing.tokens + elapsedMs * refillPerMs);

  if (refilled < 1) {
    existing.tokens = refilled;
    existing.lastRefillMs = now;
    return false;
  }

  existing.tokens = refilled - 1;
  existing.lastRefillMs = now;
  return true;
}

/** Test-only hook: clears the in-memory bucket map between tests. */
export function __resetInMemoryBucketsForTests(): void {
  inMemoryBuckets.clear();
}

function isObserveOnly(): boolean {
  return process.env.RATE_LIMIT_OBSERVE_ONLY === 'true';
}

async function recordRateLimitObservation(params: {
  actor: Actor;
  bucket: Bucket;
  capability: Capability;
  configuredLimitPerMinute: number;
  siteId: string;
  source: RateLimitObservationSource;
  retryAfterSec: number;
}): Promise<void> {
  try {
    await getAdminDb().collection('rate_limit_observations').add({
      schemaVersion: 1,
      siteId: params.siteId,
      bucket: params.bucket,
      capability: params.capability,
      actorType: params.actor.type,
      actorId: actorIdentifier(params.actor),
      rateLimitSubject: rateLimitSubjectKey(params.actor),
      source: params.source,
      configuredLimitPerMinute: params.configuredLimitPerMinute,
      windowSec: WINDOW_SEC,
      retryAfterSec: params.retryAfterSec,
      observedMinuteMs: Math.floor(Date.now() / 60000) * 60000,
      observedAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    logger.warn('[rateLimit] observe-only write failed; allowing request', {
      context: 'rateLimit',
      data: {
        err: err instanceof Error ? err.message : String(err),
        siteId: params.siteId,
        bucket: params.bucket,
        capability: params.capability,
      },
    });
  }
}

// layer 2 — firestore sharded counter (authoritative)

interface ShardDoc {
  count: number;
  windowStart: number; // epoch seconds
}

/** Random shard index; module-scoped so tests can stub it deterministically. */
export function pickShardIndex(): number {
  return Math.floor(Math.random() * SHARD_COUNT);
}

function countersCollection(
  siteId: string,
  bucket: Bucket,
  subjectKey: string,
  capability: Capability,
  name: 'shards' | 'window_shards',
) {
  return getAdminDb()
    .collection('sites')
    .doc(siteId)
    .collection('rate_limits')
    .doc(bucket)
    .collection('subjects')
    .doc(rateLimitSubjectDocId(subjectKey))
    .collection('capabilities')
    .doc(capability)
    .collection(name);
}

/** a window's verdict on `total`, the calls counted in it so far, this one included. */
function windowVerdict(
  total: number,
  limit: number,
  windowStart: number,
  nowSec: number,
  windowSec: number,
  rateLimitReason: RateLimitedReason,
): RateLimitResult {
  const resetAtMs = (windowStart + windowSec) * 1000;
  if (total > limit) {
    const elapsed = nowSec - windowStart;
    const retryAfterSec = Math.max(1, Math.min(windowSec, windowSec - elapsed));
    return {
      ok: false,
      reason: 'rate_limited',
      retryAfterSec,
      limit,
      remaining: 0,
      resetAtMs,
      rateLimitReason,
    };
  }

  return {
    ok: true,
    limit,
    remaining: Math.max(0, limit - total),
    resetAtMs,
    rateLimitReason,
  };
}

/**
 * Increment one random shard and check the (siteId, bucket, capability) total
 * against `limit` for the active window. Rejections still write the increment so
 * observability sees the attempted load. `retryAfterSec` is the window remainder,
 * clamped to [1, windowSec].
 */
export async function checkFirestoreLimit(
  siteId: string,
  bucket: Bucket,
  capability: Capability,
  limit: number,
  windowSec: number = WINDOW_SEC,
  options: {
    subjectKey?: string;
    rateLimitReason?: RateLimitedReason;
  } = {},
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const resetAtMs = (nowSec + windowSec) * 1000;
  const rateLimitReason = options.rateLimitReason ?? 'endpoint-rate';

  if (limit <= 0) {
    return {
      ok: false,
      reason: 'rate_limited',
      retryAfterSec: windowSec,
      limit,
      remaining: 0,
      resetAtMs,
      rateLimitReason,
    };
  }

  const db = getAdminDb();
  const shardIndex = pickShardIndex();
  const col = countersCollection(siteId, bucket, options.subjectKey ?? bucket, capability, 'shards');
  const targetRef = col.doc(String(shardIndex));

  // 1. Increment the chosen shard, rolling the window forward if stale.
  let chosenWindowStart = nowSec;
  try {
    chosenWindowStart = await db.runTransaction(async (tx) => {
      const snap = await tx.get(targetRef);
      const data = snap.exists ? (snap.data() as ShardDoc | undefined) : undefined;
      const prevStart = data?.windowStart ?? 0;
      const inWindow = data && nowSec - prevStart < windowSec;
      const nextStart = inWindow ? prevStart : nowSec;
      const nextCount = inWindow ? (data?.count ?? 0) + 1 : 1;
      tx.set(targetRef, { count: nextCount, windowStart: nextStart });
      return nextStart;
    });
  } catch (err) {
    // Fail open, loudly: fail-closed would punish legitimate traffic during a
    // firestore outage. Layer 1 still applies and the securityConfig kill-switch
    // (wave 2.1) is the operator's escape hatch.
    logger.error('[rateLimit] firestore increment failed; failing open', {
      context: 'rateLimit',
      data: {
        err: err instanceof Error ? err.message : String(err),
        siteId,
        bucket,
        capability,
      },
    });
    return {
      ok: true,
      limit,
      remaining: limit,
      resetAtMs,
      rateLimitReason,
    };
  }

  // 2. Sum the shards belonging to the window we just incremented into; stale
  //    shards are ignored and reset on their next write.
  let total = 0;
  try {
    const snapshot = await col.get();
    snapshot.forEach((doc) => {
      const data = doc.data() as ShardDoc | undefined;
      if (!data) return;
      if (data.windowStart === chosenWindowStart) {
        total += data.count ?? 0;
      } else if (data.windowStart > chosenWindowStart) {
        // A racing increment landed in a newer window — anything ≥ ours is live.
        total += data.count ?? 0;
      }
    });
  } catch (err) {
    logger.error('[rateLimit] firestore shard sum failed; failing open', {
      context: 'rateLimit',
      data: {
        err: err instanceof Error ? err.message : String(err),
        siteId,
        bucket,
        capability,
      },
    });
    return {
      ok: true,
      limit,
      remaining: limit,
      resetAtMs,
      rateLimitReason,
    };
  }

  return windowVerdict(total, limit, chosenWindowStart, nowSec, windowSec, rateLimitReason);
}

/**
 * `checkFirestoreLimit` in two round trips, for the capabilities in
 * `WINDOW_COUNTED`. Windows turn on the clock (`floor(now / windowSec)`) and
 * each has shard documents of its own, `window_shards/{window}_{0..9}`, so a
 * shard never needs a read before its write: one blind increment, then one
 * read of the window's ten shards.
 *
 * It never admits more than `limit` in a window. The read starts only once the
 * increment is committed and firestore reads are strongly consistent, so the
 * nth call committed in a window counts at least n and passes only while
 * n <= limit. A concurrent burst counts each other's increments, so it can
 * only refuse more. A firestore failure fails open, as above.
 *
 * Nothing reads a past window again. A ttl policy on `deleteAt`
 * (firestore.indexes.json) removes its shards; without one they pile up and
 * the count stays right.
 */
export async function checkWindowLimit(
  siteId: string,
  bucket: Bucket,
  capability: Capability,
  limit: number,
  windowSec: number = WINDOW_SEC,
  options: {
    subjectKey?: string;
    rateLimitReason?: RateLimitedReason;
  } = {},
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const rateLimitReason = options.rateLimitReason ?? 'endpoint-rate';
  const window = Math.floor(nowSec / windowSec);
  const windowStart = window * windowSec;

  // a limit of zero refuses for the whole of `windowSec`, as checkFirestoreLimit does
  if (limit <= 0) return windowVerdict(1, 0, nowSec, nowSec, windowSec, rateLimitReason);

  const col = countersCollection(siteId, bucket, options.subjectKey ?? bucket, capability, 'window_shards');
  let step: 'increment' | 'sum' = 'increment';
  let total = 0;
  try {
    await col.doc(`${window}_${pickShardIndex()}`).set(
      {
        count: FieldValue.increment(1),
        deleteAt: Timestamp.fromMillis((windowStart + windowSec + WINDOW_SHARD_RETAIN_SEC) * 1000),
      },
      { merge: true },
    );
    step = 'sum';
    const shards = await getAdminDb().getAll(
      ...Array.from({ length: SHARD_COUNT }, (_, shard) => col.doc(`${window}_${shard}`)),
    );
    for (const shard of shards) total += (shard.data()?.count as number | undefined) ?? 0;
  } catch (err) {
    logger.error('[rateLimit] firestore window count failed; failing open', {
      context: 'rateLimit',
      data: {
        err: err instanceof Error ? err.message : String(err),
        step,
        siteId,
        bucket,
        capability,
      },
    });
    return {
      ok: true,
      limit,
      remaining: limit,
      resetAtMs: (windowStart + windowSec) * 1000,
      rateLimitReason,
    };
  }

  return windowVerdict(total, limit, windowStart, nowSec, windowSec, rateLimitReason);
}

/**
 * Rate-limit `actor` on `capability` within `siteId`. Buckets live at distinct
 * firestore paths and map slots, so a system actor can never consume a user
 * token. Capabilities absent from the bucket's map are allowed. Layer-1
 * rejections report `retryAfterSec = WINDOW_SEC` — per-bucket refill time isn't
 * tracked precisely enough for a tighter answer.
 */
export async function checkRateLimit(
  actor: Actor,
  capability: Capability,
  siteId: string
): Promise<RateLimitResult> {
  // E2E hits many capability-gated routes back-to-back as one actor; enforcement
  // stays on in production, so this needs the explicit Playwright env override.
  if (process.env.E2E_DISABLE_RATE_LIMIT === 'true') {
    return { ok: true };
  }

  const bucket = bucketForActor(actor);
  const limit = limitsFor(bucket)[capability];
  if (!limit) {
    // No limit configured for this capability/bucket pair — allow.
    return { ok: true };
  }

  const observeOnly = isObserveOnly();
  const rateLimitReason = rateLimitedReasonForActor(actor);
  const resetAtMs = Date.now() + WINDOW_SEC * 1000;

  if (!checkInMemoryBurst(actor, capability)) {
    const result: RateLimitResult = {
      ok: false,
      reason: 'rate_limited',
      retryAfterSec: WINDOW_SEC,
      limit: limit.perMinute,
      remaining: 0,
      resetAtMs,
      rateLimitReason,
    };
    emitRateLimitHit(actor, bucket, capability, siteId, 'in_memory', result);
    if (observeOnly) {
      await recordRateLimitObservation({
        actor,
        bucket,
        capability,
        configuredLimitPerMinute: limit.perMinute,
        siteId,
        source: 'in_memory',
        retryAfterSec: result.retryAfterSec,
      });
      return { ok: true };
    }
    return result;
  }

  const count = WINDOW_COUNTED.has(capability) ? checkWindowLimit : checkFirestoreLimit;
  const result = await count(
    siteId,
    bucket,
    capability,
    limit.perMinute,
    WINDOW_SEC,
    {
      subjectKey: rateLimitSubjectKey(actor),
      rateLimitReason,
    },
  );
  if (!result.ok && observeOnly) {
    emitRateLimitHit(actor, bucket, capability, siteId, 'firestore', result);
    await recordRateLimitObservation({
      actor,
      bucket,
      capability,
      configuredLimitPerMinute: limit.perMinute,
      siteId,
      source: 'firestore',
      retryAfterSec: result.retryAfterSec,
    });
    return { ok: true };
  }

  if (!result.ok) {
    emitRateLimitHit(actor, bucket, capability, siteId, 'firestore', result);
  }

  return result;
}

function emitRateLimitHit(
  actor: Actor,
  bucket: Bucket,
  capability: Capability,
  siteId: string,
  source: RateLimitObservationSource,
  result: Extract<RateLimitResult, { ok: false }>,
): void {
  emitSecurityBoundaryMetric('rate_limit_hits_total', 1, {
    severity: bucket === 'system' ? 'warning' : 'info',
    labels: {
      bucket,
      capability,
      site: siteId,
      actorType: actor.type,
      source,
    },
    fields: {
      retryAfterSec: result.retryAfterSec,
      limit: result.limit,
      resetAtMs: result.resetAtMs,
      rateLimitReason: result.rateLimitReason,
      actorId: actorIdentifier(actor),
    },
  });
}
