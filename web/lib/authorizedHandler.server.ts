/**
 * `authorizedSiteHandler` / `authorizedPlatformHandler` — the fixed
 * authorization pipeline every api route runs before its handler:
 *
 *   1. resolveAuth → UserActor (api-key or session/id-token)
 *   2. site access + actor (site wrapper only) — resolveSiteAccess, the shared
 *      decision core in lib/sitePolicy.server.ts, in one batched read
 *   3. machine scope (site wrapper only) — part of site access, so it runs
 *      before the kill switch is read and is never bypassed. a scoped caller
 *      gets 404 for a `params.machineId` outside their scope, and the
 *      capability step's 403 on a route with no machineId or for a site-wide
 *      capability.
 *      in the same step, a caller without a member row (a superadmin) is
 *      refused any change the route does not admit them for (`admitsNonMembers`,
 *      adr 0021).
 *   4. securityConfig.read() for kill-switch state
 *   5. api-key scope — ALWAYS runs, never bypassed: it is the resilient line
 *      against a downgraded key gaining rights while capability enforcement
 *      is off.
 *   6. capability — skipped when `capability_enforcement === false`, EXCEPT for
 *      BYPASS_EXEMPT_CAPABILITIES; bypass recorded in the audit row so the
 *      trail survives the kill switch. a route's `fallbackCapability` stands
 *      in when it is the only one held, and the steps after this name it.
 *   7. rate limit — skipped when `rate_limit_enforcement === false`, logged
 *      the same way.
 *   8. plan lockout — writes (POST/PUT/PATCH) whose capability is in
 *      PLAN_GATED_CAPABILITIES need that tridant key on the site's plan, and every
 *      api-key request needs its `owlette.api_keys`, else 402. Not part of the
 *      kill switch: it is billing, not authorization.
 *   9. allow audit — BLOCKING: an uncommittable row means 503 and no handler
 *      call. Deny/error audits stay best-effort; they grant nothing.
 *  10. handler(`{ actor, siteId, correlationId }`)
 *  11. handler throw → error audit (best-effort) + re-throw
 *
 * A route that sets `readAhead` starts the reads of steps 2, 4 and 8, and its
 * own, beside step 1 instead of after it. Each is still awaited at its step, so
 * the order of the refusals, and what each one answers and records, is the same.
 *
 * `siteIdParam: 'body'` is a compile error by design — siteId-from-body is
 * the confused-deputy surface this closes.
 */

import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import {
  ApiAuthError,
  auditApiKeyUse,
  resolveAuth,
  requireScope,
  sessionUserIdHint,
  type ResolvedAuth,
  type ScopeCheckResult,
} from '@/lib/apiAuth.server';
import { checkRoostVersion } from '@/lib/versionHeader';
import {
  resolveSiteAccess,
  SITE_ID_RE,
  standingOf,
  type SiteAccessOutcome,
} from '@/lib/sitePolicy.server';
import {
  problem,
  mfaChallengeProblem,
  problemForbidden,
  problemInvalidMachineId,
  problemMembersOnly,
  problemNotFound,
  problemPlanRequired,
  problemRateLimited,
  problemScopeInsufficient,
  problemTokenExpired,
  problemUnauthorized,
  problemValidation,
  ProblemType,
} from '@/lib/apiErrors';
import {
  type Actor,
  Capability,
  type Role,
  type UserActor,
  hasCapability,
  isMachineCapability,
  isSiteMember,
  refusesNonMemberChange,
  siteStanding,
} from '@/lib/capabilities';
import {
  generateCorrelationId,
  writeAuditEntry,
  writeAuditEntryBlocking,
  type AuditEntryInput,
  type AuditTarget,
  type AuditTargetKind,
} from '@/lib/auditLog.server';
import type { ApiKeyPermission, ApiKeyResource } from '@/lib/apiKeyTypes';
import {
  checkRateLimit,
  rateLimitHeaders,
  type RateLimitResult,
} from '@/lib/rateLimit.server';
import { securityConfig, type SecurityConfig } from '@/lib/securityConfig.server';
import {
  entitled,
  PLAN_REQUIRED_DETAIL,
  resolveSitePlan,
  type Plan,
  type PlanFlag,
} from '@/lib/plan.server';
import { getAdminDb } from '@/lib/firebase-admin';
import logger from '@/lib/logger';
import { isMachineDocumentId, MACHINE_DOCUMENT_ID_RULE } from '@/lib/machineAccess';
import { emitSecurityBoundaryMetric } from '@/lib/securityBoundaryMetrics.server';
import { measured, ServerTiming } from '@/lib/serverTiming';

/** Source of `siteId`. `'body'` is deliberately absent — using it won't compile. */
export type SiteIdSource = 'path' | 'query';

/**
 * Capabilities the `capability_enforcement` kill switch does NOT turn off.
 *
 * That switch exists so an authorization misfire cannot lock operators out of
 * their own fleet — it fails towards availability. Handing every site member
 * live control of a machine's keyboard, or its screen and system audio, is the
 * wrong direction to fail in, so swoop's capabilities keep running
 * `hasCapability` while the switch is off, as FLEET_SETTINGS_MANAGE does for a
 * reason of its own (below). Everything else still bypasses and still records
 * `enforcement_bypassed` in its allow audit.
 *
 * SWOOP_SETTINGS_MANAGE is in here for the same reason as the two it guards,
 * not as an afterthought: a member holds MACHINE_REMOTE_VIEW on merit, so if
 * the switch that turns swoop ON for a site were bypassable they could enable
 * it themselves — members may watch, no machine excluded, indicator off — and
 * then be granted the stream by the very check that was exempted. An exemption
 * on the watch capability is worth nothing while its own enabling route is
 * weaker than it is. That is also why swoop settings do not ride on
 * MACHINE_CONFIG_WRITE, which cannot join this set: it gates process,
 * schedule, display and reboot config across the fleet, which is exactly what
 * the kill switch exists to keep reachable.
 *
 * FLEET_SETTINGS_MANAGE is not about the window itself: while the switch is off
 * a member can already run commands through the bypass. It is that a grant
 * written in the window outlives it: once enforcement is back, the machine it
 * named still holds commands over the machines it names (ADR 0017) until a site
 * admin removes the grant. Time-boxed break-glass, permanent grant.
 *
 * SITE_BILLING_MANAGE: with the switch off a member could otherwise put sites on
 * the owner's card, and that charge outlives the window too.
 */
export const BYPASS_EXEMPT_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  Capability.MACHINE_REMOTE_CONTROL,
  Capability.MACHINE_REMOTE_VIEW,
  Capability.SWOOP_SETTINGS_MANAGE,
  // a grant written while the switch is off outlives the window (above)
  Capability.FLEET_SETTINGS_MANAGE,
  // the owner's card (above)
  Capability.SITE_BILLING_MANAGE,
]);

/**
 * the tridant key a write under each capability needs on the site's plan.
 * reads and DELETEs never need one, so a site whose plan lapsed keeps its
 * dashboard and what was built on it can still be removed.
 */
export const PLAN_GATED_CAPABILITIES: ReadonlyMap<Capability, PlanFlag> = new Map<Capability, PlanFlag>([
  [Capability.DEPLOYMENT_MANAGE, 'owlette.deployments'],
  [Capability.ALERT_RULES_MANAGE, 'owlette.control'],
  // only swoop's routes hold these two through this wrapper; commands are gated
  // in executeMachineCommand.
  [Capability.MACHINE_REMOTE_CONTROL, 'owlette.swoop'],
  [Capability.MACHINE_REMOTE_VIEW, 'owlette.swoop'],
  [Capability.TALON_MANAGE, 'owlette.talons'],
]);

const PLAN_GATED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH']);

/** what a route reads ahead of its checks, by name. */
export type ReadAheadReads = Record<string, Promise<unknown>>;

/** what `readAhead` is given to read for. auth has not answered yet: read for it, decide nothing on it. */
export interface ReadAheadTarget {
  request: NextRequest;
  /** the uid the session cookie names. */
  userId: string;
  siteId: string;
  /** the route's `machineId`, null on a route without one. */
  machineId: string | null;
  /** the site's plan, on a write under a plan-gated capability. rejects for a caller the site does not admit. */
  plan?: Promise<Plan>;
  /**
   * the capability the request runs under, once the capability step has let it
   * through; null once it has been answered without getting that far. for a
   * read only a holder of one capability may cause.
   */
  capability: Promise<Capability | null>;
}

export interface SiteHandlerContext<TAhead extends ReadAheadReads = ReadAheadReads> {
  actor: UserActor;
  siteId: string;
  correlationId: string;
  auth: ResolvedAuth;
  scopeCheck: ScopeCheckResult;
  /** the site's plan, when the plan lockout resolved it for this request: reuse it rather than read it again. */
  plan?: Plan;
  /** the request's phase timings, on a route that sets `serverTiming`. */
  timing?: ServerTiming;
  /**
   * what the route's `readAhead` started, when it ran. absent for an api key, a
   * bearer token and a cookie that names someone else, so the handler reads for
   * itself then.
   */
  ahead?: TAhead;
}

export interface PlatformHandlerContext {
  actor: UserActor;
  correlationId: string;
  auth: ResolvedAuth;
  scopeCheck: ScopeCheckResult;
}

export interface SiteHandlerOptions<TAhead extends ReadAheadReads = ReadAheadReads> {
  capability: Capability;
  /**
   * a lesser capability a caller who lacks `capability` may run under instead.
   * every step after the capability check (rate limit, plan, the allow and
   * error audits) then names this one, and the allow row says `asked:
   * <capability>`; the handler tells which by asking `hasCapability` itself.
   * checked only where the capability step runs, so the kill switch never
   * widens it. only swoop's session route sets it: a control ask from someone
   * who may only watch is answered with a watch session in the same request.
   */
  fallbackCapability?: Capability;
  siteIdParam: SiteIdSource;
  /** Audit `target.kind`, default `'site'`; pass the nested kind where it applies. */
  targetKind?: AuditTargetKind;
  /**
   * Route param for the audit target id, default the resolved siteId. Nested
   * routes should pass theirs so audit rows name the mutated resource.
   */
  targetIdParam?: string;
  /**
   * Permission(s) an api-key caller needs (sessions/id-tokens bypass scope).
   * Default `'write'`; read-class routes must pass `'read'`.
   *
   * A LIST means ALL of them are required. Permissions are not hierarchical, so
   * `['write', 'admin']` is a real requirement and not a redundant one — it is
   * how the formerly double-gated routes keep the conjunction they always
   * enforced.
   */
  apiKeyPermission?: ApiKeyPermission | ApiKeyPermission[];
  /**
   * Scope to enforce, default `site={siteId}:<permission>`. Nested public
   * routes can keep their pre-migration contract, e.g. `machine={id}:write`.
   */
  apiKeyScope?: {
    resource: ApiKeyResource;
    idParam?: string;
    id?: string;
    /** A list means ALL are required — see `apiKeyPermission`. */
    permission?: ApiKeyPermission | ApiKeyPermission[];
  };
  /**
   * OPT IN to the roost version contract: reject an unsupported `Roost-Version`
   * with 400, and flag a missing one so the route can advise.
   *
   * Opt-in rather than automatic, because `checkRoostVersion` REJECTS. It
   * currently reaches 43 route files via the `_shared` gates; making it
   * universal would extend a 400 to presets, talons, agent-tokens, api-keys and
   * the platform surface, none of which has ever parsed the header. Routes set
   * this only when they already had the behaviour — which means the 13 formerly
   * double-gated routes, as their inner gate is removed.
   *
   * The check runs FIRST, ahead of auth, to preserve `_shared`'s ordering: a
   * request with an unsupported version gets 400 there today even when
   * unauthenticated, and moving it after auth would turn those into 401.
   */
  roostVersioned?: boolean;
  /**
   * skip the capability half of the plan lockout. only for a route that stops
   * something already running: on a site whose plan lapsed mid-session it must
   * still be stoppable. an api key still needs `owlette.api_keys`.
   */
  planExempt?: boolean;
  /**
   * let a caller without a member row on the site (a superadmin) make this
   * change. every other change they ask for answers 403 members_only (adr 0021).
   * only the allowlist sets it: the commands route and the process verbs,
   * which `executeMachineCommand` narrows to its non-member command types;
   * dismissing a pending reboot; cancelling a deployment; revoking an agent
   * token; killing or kicking a swoop session.
   */
  admitsNonMembers?: boolean;
  /**
   * answer with a `Server-Timing` header, refusals included: `auth`, `site`,
   * `ratelimit`, `plan` and `allowaudit` as they ran, the handler's own phases
   * (`ctx.timing`) and `total`. only swoop's session route sets it, to measure
   * where its time goes from a real browser. a read started ahead is timed from
   * where the request waits on it, so the phases still add up to `total`.
   */
  serverTiming?: boolean;
  /**
   * start this request's reads beside auth instead of after it. the wrapper
   * then starts site access, the kill-switch read and the plan as soon as the
   * session cookie names a user, and calls this for the route's own reads; all
   * of it is awaited in the usual order, so every refusal answers as it did.
   * it runs before the caller is authenticated, so it may only read: no write,
   * no rate-limit spend, no notification. its reads also run for a caller the
   * rate limit then refuses, so here the limit no longer stands in front of
   * the plan lookup (step 9) or the route's reads: a signed-in caller over
   * budget costs a handful of reads, and tridant at most a call a minute for
   * each site. a rejection of anything it returns is the handler's to see or
   * nobody's. only swoop's session route sets it, where a grant is a dozen
   * serial round trips otherwise.
   */
  readAhead?: (target: ReadAheadTarget) => TAhead;
}

export interface PlatformHandlerOptions {
  capability: Capability;
  targetKind?: AuditTargetKind;
  /**
   * Route param for the audit target id. Omit for platform-wide routes (they
   * record `__platform__`); routes mutating one resource MUST pass theirs so
   * the audit row names what changed.
   */
  targetIdParam?: string;
  /**
   * Scope an api-key caller must hold (sessions/id-tokens bypass, per
   * `requireScope`). Default `{ resource: 'user', permission: 'admin' }`.
   */
  apiKeyScope?: { resource: ApiKeyResource; permission: ApiKeyPermission };
}

export type SiteRouteHandler<
  TParams = Record<string, string | undefined>,
  TAhead extends ReadAheadReads = ReadAheadReads,
> = (
  request: NextRequest,
  ctx: SiteHandlerContext<TAhead>,
  routeContext: { params: Promise<TParams> },
) => Promise<NextResponse> | NextResponse;

export type PlatformRouteHandler<TParams = Record<string, string | undefined>> = (
  request: NextRequest,
  ctx: PlatformHandlerContext,
  routeContext?: { params: Promise<TParams> },
) => Promise<NextResponse> | NextResponse;

/** One permission or many; callers may write either and mean "all of these". */
function toPermissionList(
  p: ApiKeyPermission | ApiKeyPermission[],
): ApiKeyPermission[] {
  return Array.isArray(p) ? p : [p];
}

/**
 * `standing` carries the caller's site role, swoop mode and machine scope on the
 * site this request names, built by `siteStanding`, and is `siteStanding([])` on
 * platform routes where no site was resolved. an empty map denies every
 * site-scoped capability, which is the correct default: a route that never
 * resolved membership must not be able to act on a site.
 */
function authToActor(
  auth: ResolvedAuth,
  role: Role,
  standing: ReturnType<typeof siteStanding>,
): UserActor {
  return {
    type: 'user',
    userId: auth.userId,
    ...(auth.keyContext ? { apiKeyId: auth.keyContext.keyId } : {}),
    role,
    ...standing,
  };
}

async function loadUserActor(auth: ResolvedAuth): Promise<UserActor> {
  const db = getAdminDb();
  const userDoc = await db.collection('users').doc(auth.userId).get();
  const data = userDoc.exists ? userDoc.data() ?? null : null;
  if (!data || typeof data.deletedAt === 'number') {
    throw new ApiAuthError(403, 'Forbidden: User is deleted or inactive', {
      code: 'user_inactive',
    });
  }
  const rawRole = data?.role;
  // `'user'` and every other value fall to the same tier as `'member'` — see
  // normaliseRole in lib/sitePolicy.server.ts for why that matters.
  const role: Role = rawRole === 'superadmin' || rawRole === 'admin' ? rawRole : 'member';
  // No site is in scope on this path, so no per-site standing is resolved and
  // every site-scoped capability denies. Platform routes are the only callers.
  return authToActor(auth, role, siteStanding([]));
}

function authErrorToResponse(err: ApiAuthError): NextResponse {
  if (err.code === 'token_expired') {
    const expiredAt = typeof err.details?.expiredAt === 'number' ? err.details.expiredAt : undefined;
    return problemTokenExpired(expiredAt);
  }
  if (err.code === 'scope_insufficient') {
    const d = err.details as { resource?: string; id?: string; permission?: string } | undefined;
    return problemScopeInsufficient(err.message, {
      resource: d?.resource ?? 'unknown',
      id: d?.id ?? 'unknown',
      permission: d?.permission ?? 'unknown',
    });
  }
  if (err.status === 401) return problemUnauthorized(err.message);
  if (err.status === 403) return mfaChallengeProblem(err) ?? problemForbidden(err.message);
  if (err.status === 404) return problemNotFound(err.message);
  return problem({
    type: ProblemType.Internal,
    title: 'authorization error',
    status: err.status,
    detail: err.message,
  });
}

function serviceUnavailable(detail: string, instance?: string): NextResponse {
  return problem({
    type: ProblemType.ServiceUnavailable,
    title: 'service unavailable',
    status: 503,
    detail,
    ...(instance ? { instance } : {}),
  });
}

/**
 * the 403 for a capability the caller does not hold. swoop's viewer and lease
 * end only on a coded refusal (`isWithdrawal`, lib/swoop/backoff.ts). a bare 403
 * reads as an edge in front of the app, so a person set to none would retry
 * every 30 s for the life of the tab and write a deny audit row each time.
 */
function capabilityRefusal(capability: Capability): NextResponse {
  if (BYPASS_EXEMPT_CAPABILITIES.has(capability)) {
    return problem({
      type: ProblemType.Forbidden,
      title: 'forbidden',
      status: 403,
      detail: 'capability not granted',
      code: 'capability_missing',
    });
  }
  return problemForbidden('capability not granted');
}

function denyAudit(
  siteId: string,
  entry: AuditEntryInput,
): void {
  // Best-effort: a failed deny/error audit can't change a response already decided.
  writeAuditEntry(siteId, entry);
}

/**
 * Platform audit rows live at `global/audit_log/{entryId}`, not under a site.
 * Firestore-direct because `auditLog.server.ts` only knows the site path.
 */
async function writePlatformAuditBlocking(entry: AuditEntryInput): Promise<void> {
  const db = getAdminDb();
  const docRef = db.collection('global').doc('audit_log').collection('entries').doc();
  if (entry.enforcementBypassed) {
    logger.warn('authorization enforcement bypassed (platform)', {
      context: 'authorizedHandler',
      data: {
        correlationId: entry.correlationId,
        capability: entry.capability,
        outcome: entry.outcome,
        target: entry.target,
        metadata: entry.metadata,
      },
    });
    emitSecurityBoundaryMetric('authorization_enforcement_bypass_total', 1, {
      severity: 'warning',
      labels: {
        site: '__platform__',
        capability: entry.capability,
        outcome: entry.outcome,
        role: auditActorRoleLabel(entry.actor),
        bypass: String(entry.metadata?.enforcement_bypassed ?? 'unknown'),
      },
      fields: {
        correlationId: entry.correlationId,
        target: entry.target,
      },
    });
  }
  const payload: Record<string, unknown> = {
    correlationId: entry.correlationId,
    actor: entry.actor,
    capability: entry.capability,
    target: entry.target,
    outcome: entry.outcome,
    timestamp: FieldValue.serverTimestamp(),
  };
  if (entry.metadata !== undefined) payload.metadata = entry.metadata;
  if (entry.denyReason !== undefined) payload.denyReason = entry.denyReason;
  if (entry.errorCode !== undefined) payload.errorCode = entry.errorCode;
  if (entry.enforcementBypassed !== undefined) {
    payload.enforcementBypassed = entry.enforcementBypassed;
  }
  try {
    await docRef.set(payload);
  } catch (err) {
    emitSecurityBoundaryMetric('audit_write_failures_total', 1, {
      severity: 'error',
      labels: {
        site: '__platform__',
        capability: entry.capability,
        outcome: entry.outcome,
        role: auditActorRoleLabel(entry.actor),
      },
      fields: {
        correlationId: entry.correlationId,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    throw err;
  }
  emitSecurityBoundaryMetric('capability_decision_total', 1, {
    labels: {
      outcome: entry.outcome,
      capability: entry.capability,
      role: auditActorRoleLabel(entry.actor),
      site: '__platform__',
    },
    fields: {
      correlationId: entry.correlationId,
      target: entry.target,
      denyReason: entry.denyReason,
      errorCode: entry.errorCode,
      enforcementBypassed: entry.enforcementBypassed,
    },
  });
}

function platformDenyAudit(entry: AuditEntryInput): void {
  void writePlatformAuditBlocking(entry).catch((err) => {
    logger.error('platform audit log write failed (fire-and-forget)', {
      context: 'authorizedHandler',
      data: {
        correlationId: entry.correlationId,
        capability: entry.capability,
        outcome: entry.outcome,
        err: err instanceof Error ? err.message : String(err),
      },
    });
  });
}

// Firestore reserves document ids matching `__.*__`; platform routes still
// need a stable bucket for rate-limit counters, so use a non-reserved id.
const PLATFORM_RATE_LIMIT_SITE_ID = 'platform_global';

// Audit `target.id` for platform-wide routes. Routes acting on one resource
// pass `targetIdParam` instead — readers (account-deletions feed) rely on it.
const PLATFORM_TARGET_ID = '__platform__';

function auditActorRoleLabel(actor: AuditEntryInput['actor']): string {
  if (actor.type === 'system') return `system:${actor.name}`;
  if (actor.type === 'machine') return 'machine';
  return actor.apiKeyId ? `api-key:${actor.role}` : actor.role;
}

function headersForRateLimit(result: RateLimitResult): Record<string, string> {
  return typeof rateLimitHeaders === 'function' ? rateLimitHeaders(result) : {};
}

function extractSiteIdFromRequest(
  request: NextRequest,
  source: SiteIdSource,
  paramsPromise: Promise<Record<string, string | undefined>> | undefined,
): Promise<string | null> {
  if (source === 'query') {
    const v = request.nextUrl.searchParams.get('siteId');
    return Promise.resolve(v && v.length > 0 ? v : null);
  }
  // 'path' — pull from Next.js dynamic route params (always Promise in Next 16).
  if (!paramsPromise) return Promise.resolve(null);
  return paramsPromise.then((params) => {
    const v = params?.siteId;
    return typeof v === 'string' && v.length > 0 ? v : null;
  });
}

async function extractRouteParam(
  paramsPromise: Promise<Record<string, string | undefined>> | undefined,
  paramName: string,
): Promise<string | null> {
  if (!paramsPromise) return null;
  const params = await paramsPromise;
  const value = params?.[paramName];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** the reads one request started ahead of its checks (`readAhead`). */
interface ReadAhead<TAhead> {
  /** who they were read for: the uid the session cookie named. */
  userId: string;
  siteAccess: Promise<SiteAccessOutcome>;
  config: Promise<SecurityConfig>;
  plan: Promise<Plan> | undefined;
  reads: TAhead;
}

/** a promise and the function that settles it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

/** marks a promise started ahead of its await: its rejection is seen where it is awaited, or by nobody. */
function startedAhead<T>(work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  return work;
}

function extractRouteParamFromPath(request: NextRequest, paramName: string): string | null {
  const segments = request.nextUrl.pathname.split('/').filter(Boolean);
  const markerByParam: Record<string, string> = {
    deploymentId: 'deployments',
    processId: 'processes',
    presetId: 'system-presets',
    version: 'installer',
    webhookId: 'webhooks',
  };
  const marker = markerByParam[paramName];
  if (!marker) return null;
  const idx = segments.indexOf(marker);
  const value = idx >= 0 ? segments[idx + 1] : null;
  return value ? decodeURIComponent(value) : null;
}

/**
 * For any route scoped to one site (or a resource nested under it).
 * `siteIdParam` must be `'path'` or `'query'`; `'body'` is a compile error —
 * that's the guard against a body siteId disagreeing with the URL.
 */
export function authorizedSiteHandler<
  TParams extends Record<string, string | undefined> = Record<string, string | undefined>,
  TAhead extends ReadAheadReads = ReadAheadReads,
>(
  options: SiteHandlerOptions<TAhead>,
) {
  // the plan is read ahead only where step 9 can ask for it
  const mayNeedPlan =
    !options.planExempt &&
    [options.capability, options.fallbackCapability].some(
      (capability) => capability !== undefined && PLAN_GATED_CAPABILITIES.has(capability),
    );

  /**
   * start what this request will read, for the user its session cookie names.
   * null when there is nobody to read for (an api key, a bearer token, no
   * cookie) or an id the checks will refuse: the sdk throws on some of those.
   */
  async function startReadAhead(
    request: NextRequest,
    routeParamsPromise: Promise<Record<string, string | undefined>>,
    capability: Promise<Capability | null>,
  ): Promise<ReadAhead<TAhead> | null> {
    if (!options.readAhead) return null;
    try {
      const [userId, siteId, machineId] = await Promise.all([
        sessionUserIdHint(request),
        extractSiteIdFromRequest(request, options.siteIdParam, routeParamsPromise),
        extractRouteParam(routeParamsPromise, 'machineId'),
      ]);
      if (!userId || !siteId || !SITE_ID_RE.test(siteId)) return null;
      if (machineId !== null && !isMachineDocumentId(machineId)) return null;

      const siteAccess = startedAhead(resolveSiteAccess(userId, siteId));
      const config = startedAhead(securityConfig.read());
      const plan =
        mayNeedPlan && PLAN_GATED_METHODS.has(request.method.toUpperCase())
          ? startedAhead(
              siteAccess.then((outcome) => {
                // no plan is resolved for a caller the site does not admit
                if (!outcome.ok) throw new Error('site access refused');
                return resolveSitePlan(siteId, outcome.facts.siteData);
              }),
            )
          : undefined;
      const reads = options.readAhead({ request, userId, siteId, machineId, plan, capability });
      Object.values(reads).forEach(startedAhead);
      return { userId, siteAccess, config, plan, reads };
    } catch (err) {
      // an optimisation: the request goes on without it
      logger.warn('[authorizedSiteHandler] could not read ahead', {
        context: 'authorizedHandler',
        data: { err: err instanceof Error ? err.message : String(err) },
      });
      return null;
    }
  }

  return function wrap(handler: SiteRouteHandler<TParams, TAhead>) {
    async function runRoute(
      request: NextRequest,
      routeContext: { params: Promise<TParams> } | undefined,
      timing: ServerTiming | undefined,
      /** on a route that reads ahead: tells its reads the capability the request runs under. */
      capabilityHeld: { promise: Promise<Capability | null>; resolve: (capability: Capability | null) => void } | undefined,
    ): Promise<NextResponse> {
      const correlationId = generateCorrelationId();
      let actor: UserActor | null = null;
      let siteId = '';
      const targetKind: AuditTargetKind = options.targetKind ?? 'site';
      const routeParamsPromise = (routeContext?.params ?? Promise.resolve({} as TParams)) as Promise<Record<string, string | undefined>>;

      // 0. Roost version, for routes that opt in. Deliberately ahead of auth:
      // the `_shared` gates check it before resolving auth, so an unsupported
      // version answers 400 even unauthenticated. Running it later would turn
      // those into 401 and change a shipped contract.
      let missingVersion = false;
      if (options.roostVersioned) {
        const versionCheck = checkRoostVersion(request);
        if (!versionCheck.ok) return versionCheck.response;
        missingVersion = versionCheck.missing === true;
      }

      // 1. Resolve auth. A route that reads ahead starts its reads beside it.
      const authWork = measured(timing, 'auth', resolveAuth(request));
      let ahead: ReadAhead<TAhead> | null = null;
      if (capabilityHeld) {
        // answered just below; handled here too, so it is never unhandled while the cookie is read
        authWork.catch(() => undefined);
        ahead = await startReadAhead(request, routeParamsPromise, capabilityHeld.promise);
      }
      let auth: ResolvedAuth;
      try {
        auth = await authWork;
      } catch (err) {
        if (err instanceof ApiAuthError) return authErrorToResponse(err);
        throw err;
      }
      // what was read ahead was read for the cookie's user. a bearer token can
      // name another, and then none of it is this caller's.
      if (ahead && ahead.userId !== auth.userId) {
        ahead = null;
        capabilityHeld?.resolve(null);
      }

      // 2. Resolve siteId from path/query (NEVER body).
      const resolvedSiteId = await extractSiteIdFromRequest(
        request,
        options.siteIdParam,
        routeParamsPromise,
      );
      // SHAPE, not just presence (Wave 1 task 1.3). Without this the raw value
      // went straight to Firestore: a non-site-shaped id simply MISSED, so the
      // caller got 404 "site not found or no access" for input that was never a
      // valid id — and for ids the SDK rejects client-side (containing '/', or
      // the reserved __.*__ form) the read THREW and the wrapper answered 503.
      // Three different answers for one class of bad input. `_shared` has always
      // answered 400; both paths now do.
      //
      // Placed after auth on purpose. `_shared` validates first, so an
      // unauthenticated caller learns whether an id is well-formed before
      // proving anything; this order refuses them at 401 instead, and `_shared`
      // is moved to match.
      if (resolvedSiteId && !SITE_ID_RE.test(resolvedSiteId)) {
        return problemValidation('invalid siteId format', {
          siteId: ['must be 1-128 chars: letters, digits, underscore, hyphen'],
        });
      }
      if (!resolvedSiteId) {
        return problem({
          type: ProblemType.ValidationFailed,
          title: 'validation failed',
          status: 400,
          detail: `siteId missing from ${options.siteIdParam}`,
        });
      }
      siteId = resolvedSiteId;

      // an id firestore cannot hold, before anything reads the machine
      const routeMachineId = await extractRouteParam(routeParamsPromise, 'machineId');
      if (routeMachineId !== null && !isMachineDocumentId(routeMachineId)) {
        return problemInvalidMachineId(MACHINE_DOCUMENT_ID_RULE);
      }

      const targetId = options.targetIdParam
        ? (await extractRouteParam(routeParamsPromise, options.targetIdParam))
          ?? extractRouteParamFromPath(request, options.targetIdParam)
        : siteId;
      if (!targetId) {
        return problem({
          type: ProblemType.ValidationFailed,
          title: 'validation failed',
          status: 400,
          detail: `${options.targetIdParam ?? 'target id'} missing from path`,
        });
      }

      const apiKeyScopeId = options.apiKeyScope?.id
        ?? (options.apiKeyScope?.idParam
          ? (await extractRouteParam(routeParamsPromise, options.apiKeyScope.idParam))
            ?? extractRouteParamFromPath(request, options.apiKeyScope.idParam)
          : siteId);
      if (!apiKeyScopeId) {
        return problem({
          type: ProblemType.ValidationFailed,
          title: 'validation failed',
          status: 400,
          detail: `${options.apiKeyScope?.idParam ?? 'api key scope id'} missing from path`,
        });
      }

      // 3+4. Site access AND the actor's role/sites, from ONE round trip
      // (lib/sitePolicy.server.ts). These were two steps and three document
      // reads: assertUserHasSiteAccess read sites/{id} + users/{uid}, then
      // loadUserActor read users/{uid} AGAIN. The decision core reads both
      // once via getAll and hands back everything both steps needed.
      //
      // The response mapping below is deliberately still this wrapper's own —
      // it answers 403 for an inactive user where _shared collapses to 404.
      // Wave 1 Task 1.3 unifies the two mappings; keeping them separate here
      // is what lets the parity matrix stay green across this extraction.
      let outcome: SiteAccessOutcome;
      try {
        outcome = await measured(timing, 'site', ahead ? ahead.siteAccess : resolveSiteAccess(auth.userId, siteId));
      } catch (err) {
        logger.error('[authorizedSiteHandler] failed to resolve site access', {
          context: 'authorizedHandler',
          data: { err: err instanceof Error ? err.message : String(err) },
        });
        return serviceUnavailable('could not load user record');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'user_inactive') {
          return authErrorToResponse(
            new ApiAuthError(403, 'Forbidden: User is deleted or inactive', {
              code: 'user_inactive',
            }),
          );
        }
        // Don't leak existence: missing site and no access answer identically.
        return problemNotFound('site not found or no access');
      }

      actor = authToActor(
        auth,
        outcome.facts.globalRole,
        // Reached only when the outcome is ok, so a superadmin may legitimately
        // have no membership; their capabilities short-circuit on global role.
        siteStanding([[siteId, standingOf(outcome.facts)]]),
      );

      // part of site access like machine scope below, so the kill switch never reaches it
      if (!options.admitsNonMembers && refusesNonMemberChange(isSiteMember(actor, siteId), request.method)) {
        denyAudit(siteId, {
          correlationId,
          actor,
          capability: options.capability,
          target: { kind: targetKind, id: targetId } as AuditTarget,
          outcome: 'deny',
          denyReason: 'members_only',
          metadata: { route: request.nextUrl.pathname, method: request.method },
        });
        return problemMembersOnly();
      }

      // machine scope is part of site access, like membership: the kill switch
      // never reaches it. it reads params.machineId itself, because
      // targetIdParam and apiKeyScope.idParam miss the process verbs and uninstall.
      const machineScope = outcome.facts.machineIds;
      if (machineScope !== null) {
        if (routeMachineId !== null && !machineScope.includes(routeMachineId)) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability: options.capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'machine_out_of_scope',
            metadata: { route: request.nextUrl.pathname, method: request.method, machineId: routeMachineId },
          });
          // no existence leak, as for the site: a machine that does not exist is out of scope too
          return problemNotFound('machine not found or no access');
        }
        if (routeMachineId === null || !isMachineCapability(options.capability)) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability: options.capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'machine_scope_site_wide',
            // uninstall's audit target is the site, so this is where its machine shows
            metadata: {
              route: request.nextUrl.pathname,
              method: request.method,
              ...(routeMachineId ? { machineId: routeMachineId } : {}),
            },
          });
          return capabilityRefusal(options.capability);
        }
      }

      // 5. Read kill-switch config.
      const config = await (ahead ? ahead.config : securityConfig.read());

      // 6. API-key scope check — ALWAYS runs (never bypassed).
      //
      // A LIST of permissions, ALL of which must be held. API-key permissions are
      // NOT hierarchical — `scopeMatches` (lib/apiKeyTypes.ts) is exact
      // membership, so `admin` does not imply `write`, nor `write` `read`. The
      // double-gated routes therefore enforced a CONJUNCTION (the wrapper's
      // permission AND the inner helper's), and collapsing them to one
      // permission would have widened access for any custom-scoped key holding
      // one but not the other. Task 1.4 keeps that conjunction and states it
      // here, once, instead of leaving it an accident of two gates.
      let scopeCheck: ScopeCheckResult;
      const requiredPermissions = toPermissionList(
        options.apiKeyScope?.permission ?? options.apiKeyPermission ?? 'write',
      );
      try {
        scopeCheck = { isLegacy: false };
        for (const permission of requiredPermissions) {
          scopeCheck = requireScope(
            auth,
            options.apiKeyScope?.resource ?? 'site',
            apiKeyScopeId,
            permission,
          );
        }
        // Only ever true for a route that opted in, so routes without the roost
        // version contract cannot start emitting X-Roost-Version-Missing.
        if (missingVersion) scopeCheck = { ...scopeCheck, missingVersion: true };
        // The api-key audit event. `_shared` emits this on every gate; the
        // wrapper never did, so api-key use went unaudited on every
        // wrapper-only route. No-ops for session/id-token callers.
        auditApiKeyUse(auth, siteId, request);
      } catch (err) {
        if (err instanceof ApiAuthError) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability: options.capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'scope_insufficient',
            metadata: { route: request.nextUrl.pathname, method: request.method },
          });
          return authErrorToResponse(err);
        }
        throw err;
      }

      // 7. Capability check — bypassable, except for BYPASS_EXEMPT_CAPABILITIES.
      const capabilityExempt = BYPASS_EXEMPT_CAPABILITIES.has(options.capability);
      const enforcementBypassed: 'capability' | 'rate_limit' | undefined =
        !config.capability_enforcement && !capabilityExempt ? 'capability' : undefined;
      // the capability this request runs under from here on: `capability`, or
      // the route's fallback when only that one is held.
      let capability = options.capability;
      if (config.capability_enforcement || capabilityExempt) {
        // No ownership short-circuit. It existed because self-serve owners are
        // created with global role `member` (lib/actions/bootstrapUser.server.ts),
        // so a matrix keyed on the GLOBAL role locked an owner out of their own
        // site. The matrix is keyed on per-site standing now, and `owner` is a
        // row in it — so ownership is granted by the matrix rather than routed
        // around it, and `sites/{siteId}.owner` is no longer read here at all.
        const holds = (c: Capability) => hasCapability(actor as Actor, c, siteId, routeMachineId ?? undefined);
        if (!holds(options.capability) && options.fallbackCapability && holds(options.fallbackCapability)) {
          capability = options.fallbackCapability;
        }
        if (!holds(capability)) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability: options.capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'capability_missing',
            metadata: { route: request.nextUrl.pathname, method: request.method },
          });
          return capabilityRefusal(options.capability);
        }
      }
      capabilityHeld?.resolve(capability);

      // 8. Rate-limit check — bypassable.
      let rateLimitBypassed = false;
      let rateLimitResult: RateLimitResult | null = null;
      if (config.rate_limit_enforcement) {
        const rl = await measured(timing, 'ratelimit', checkRateLimit(actor as Actor, capability, siteId));
        rateLimitResult = rl;
        if (!rl.ok) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'rate_limited',
            metadata: {
              route: request.nextUrl.pathname,
              method: request.method,
              retryAfterSec: rl.retryAfterSec,
            },
          });
          return problemRateLimited(
            rl.retryAfterSec,
            undefined,
            headersForRateLimit(rl),
          );
        }
      } else {
        rateLimitBypassed = true;
      }

      // 9. Plan lockout — after rate limiting, which is the cheaper guard against
      // a locked-out client hammering the api, and before the allow audit so a
      // 402 never leaves an "allow" row behind.
      const capabilityPlanKey =
        options.planExempt || !PLAN_GATED_METHODS.has(request.method.toUpperCase())
          ? undefined
          : PLAN_GATED_CAPABILITIES.get(capability);
      const planKeys: PlanFlag[] = [
        ...(auth.keyContext ? (['owlette.api_keys'] as const) : []),
        ...(capabilityPlanKey ? [capabilityPlanKey] : []),
      ];
      let plan: Plan | undefined;
      if (planKeys.length > 0) {
        // site data in hand, so the owner costs no read and enforcement off costs none at all.
        const resolved = await measured(
          timing,
          'plan',
          ahead?.plan ?? resolveSitePlan(siteId, outcome.facts.siteData),
        );
        plan = resolved;
        const missing = planKeys.find((key) => !entitled(resolved, key));
        if (missing) {
          denyAudit(siteId, {
            correlationId,
            actor,
            capability,
            target: { kind: targetKind, id: targetId } as AuditTarget,
            outcome: 'deny',
            denyReason: 'plan_locked',
            metadata: { route: request.nextUrl.pathname, method: request.method, entitlement: missing },
          });
          return problemPlanRequired(PLAN_REQUIRED_DETAIL[missing], missing);
        }
      }

      // 10. Allow audit — BLOCKING. Failure -> 503, handler not called.
      const bypassMeta: Record<string, unknown> = { route: request.nextUrl.pathname, method: request.method };
      if (enforcementBypassed) bypassMeta.enforcement_bypassed = enforcementBypassed;
      else if (rateLimitBypassed) bypassMeta.enforcement_bypassed = 'rate_limit';
      // let in on the fallback: the row says what was asked beside what was held
      if (capability !== options.capability) bypassMeta.asked = options.capability;

      try {
        await measured(timing, 'allowaudit', writeAuditEntryBlocking(siteId, {
          correlationId,
          actor,
          capability,
          target: { kind: targetKind, id: targetId } as AuditTarget,
          outcome: 'allow',
          metadata: bypassMeta,
          enforcementBypassed: Boolean(enforcementBypassed) || rateLimitBypassed,
        }));
      } catch (err) {
        logger.error('[authorizedSiteHandler] allow-audit write failed; refusing handler', {
          context: 'authorizedHandler',
          data: {
            correlationId,
            siteId,
            err: err instanceof Error ? err.message : String(err),
          },
        });
        return serviceUnavailable('audit log unavailable; refusing privileged action');
      }

      // 11. Invoke handler.
      try {
        const ctx: SiteHandlerContext<TAhead> = {
          actor,
          siteId,
          correlationId,
          auth,
          scopeCheck,
          plan,
          timing,
          ...(ahead ? { ahead: ahead.reads } : {}),
        };
        const response = await handler(request, ctx, { params: routeParamsPromise as Promise<TParams> });
        if (rateLimitResult) {
          Object.entries(headersForRateLimit(rateLimitResult)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
        }
        return response;
      } catch (err) {
        // Best-effort error audit, then re-throw for the framework's handler.
        denyAudit(siteId, {
          correlationId,
          actor,
          capability,
          target: { kind: targetKind, id: targetId } as AuditTarget,
          outcome: 'error',
          errorCode: err instanceof Error ? err.name : 'handler_error',
          metadata: { route: request.nextUrl.pathname, method: request.method },
        });
        throw err;
      }
    }

    return async function authorizedRoute(
      request: NextRequest,
      routeContext?: { params: Promise<TParams> },
    ): Promise<NextResponse> {
      const capabilityHeld = options.readAhead ? deferred<Capability | null>() : undefined;
      try {
        if (!options.serverTiming) return await runRoute(request, routeContext, undefined, capabilityHeld);
        // refusals carry it too: where a refused request spent its time is half the point
        const timing = new ServerTiming();
        const response = await runRoute(request, routeContext, timing, capabilityHeld);
        response.headers.set('Server-Timing', timing.header());
        return response;
      } finally {
        // answered before the capability step, or thrown: the reads waiting on it are let go
        capabilityHeld?.resolve(null);
      }
    };
  };
}

/**
 * For routes mutating platform state (installer, global settings, user roles).
 * Audits to `global/audit_log/{entryId}` — there is no governing site.
 * Requires `actor.role === 'superadmin'`; SystemActor goes via `systemInvoker`.
 */
export function authorizedPlatformHandler<TParams extends Record<string, string | undefined> = Record<string, string | undefined>>(
  options: PlatformHandlerOptions,
) {
  return function wrap(handler: PlatformRouteHandler<TParams>) {
    return async function authorizedRoute(
      request: NextRequest,
      routeContext?: { params: Promise<TParams> },
    ): Promise<NextResponse> {
      const correlationId = generateCorrelationId();
      const targetKind: AuditTargetKind = options.targetKind ?? 'site';
      // Resolved once so deny/allow/error rows all name the same target;
      // falls back to the platform sentinel when there is no resource.
      const targetId = options.targetIdParam
        ? (await extractRouteParam(
            (routeContext?.params ?? Promise.resolve({} as TParams)) as Promise<Record<string, string | undefined>>,
            options.targetIdParam,
          )) ?? PLATFORM_TARGET_ID
        : PLATFORM_TARGET_ID;
      const auditTarget = { kind: targetKind, id: targetId } as AuditTarget;

      let auth: ResolvedAuth;
      try {
        auth = await resolveAuth(request);
      } catch (err) {
        if (err instanceof ApiAuthError) return authErrorToResponse(err);
        throw err;
      }

      let actor: UserActor;
      try {
        actor = await loadUserActor(auth);
      } catch (err) {
        if (err instanceof ApiAuthError) return authErrorToResponse(err);
        logger.error('[authorizedPlatformHandler] failed to load user actor', {
          context: 'authorizedHandler',
          data: { err: err instanceof Error ? err.message : String(err) },
        });
        return serviceUnavailable('could not load user record');
      }

      const apiKeyScope = options.apiKeyScope ?? { resource: 'user' as ApiKeyResource, permission: 'admin' as ApiKeyPermission };

      // Role gate: platform endpoints require superadmin.
      if (actor.role !== 'superadmin') {
        platformDenyAudit({
          correlationId,
          actor,
          capability: options.capability,
          target: auditTarget,
          outcome: 'deny',
          denyReason: 'role_insufficient',
          metadata: { route: request.nextUrl.pathname, method: request.method },
        });
        return problemForbidden('superadmin access required');
      }

      const config = await securityConfig.read();

      // API-key scope check — ALWAYS runs (sessions/id-tokens bypass inside requireScope).
      let scopeCheck: ScopeCheckResult;
      try {
        scopeCheck = requireScope(auth, apiKeyScope.resource, '*', apiKeyScope.permission);
      } catch (err) {
        if (err instanceof ApiAuthError) {
          platformDenyAudit({
            correlationId,
            actor,
            capability: options.capability,
            target: auditTarget,
            outcome: 'deny',
            denyReason: 'scope_insufficient',
            metadata: { route: request.nextUrl.pathname, method: request.method },
          });
          return authErrorToResponse(err);
        }
        throw err;
      }

      const enforcementBypassed: 'capability' | 'rate_limit' | undefined = !config.capability_enforcement
        ? 'capability'
        : undefined;
      if (config.capability_enforcement) {
        const ok = hasCapability(actor as Actor, options.capability);
        if (!ok) {
          platformDenyAudit({
            correlationId,
            actor,
            capability: options.capability,
            target: auditTarget,
            outcome: 'deny',
            denyReason: 'capability_missing',
            metadata: { route: request.nextUrl.pathname, method: request.method },
          });
          return problemForbidden('capability not granted');
        }
      }

      let rateLimitBypassed = false;
      let rateLimitResult: RateLimitResult | null = null;
      if (config.rate_limit_enforcement) {
        // No siteId here; a synthetic one keeps the counter partitioned.
        const rl = await checkRateLimit(
          actor as Actor,
          options.capability,
          PLATFORM_RATE_LIMIT_SITE_ID,
        );
        rateLimitResult = rl;
        if (!rl.ok) {
          platformDenyAudit({
            correlationId,
            actor,
            capability: options.capability,
            target: auditTarget,
            outcome: 'deny',
            denyReason: 'rate_limited',
            metadata: {
              route: request.nextUrl.pathname,
              method: request.method,
              retryAfterSec: rl.retryAfterSec,
            },
          });
          return problemRateLimited(
            rl.retryAfterSec,
            undefined,
            headersForRateLimit(rl),
          );
        }
      } else {
        rateLimitBypassed = true;
      }

      const bypassMeta: Record<string, unknown> = { route: request.nextUrl.pathname, method: request.method };
      if (enforcementBypassed) bypassMeta.enforcement_bypassed = enforcementBypassed;
      else if (rateLimitBypassed) bypassMeta.enforcement_bypassed = 'rate_limit';

      try {
        await writePlatformAuditBlocking({
          correlationId,
          actor,
          capability: options.capability,
          target: auditTarget,
          outcome: 'allow',
          metadata: bypassMeta,
          enforcementBypassed: Boolean(enforcementBypassed) || rateLimitBypassed,
        });
      } catch (err) {
        logger.error('[authorizedPlatformHandler] allow-audit write failed; refusing handler', {
          context: 'authorizedHandler',
          data: {
            correlationId,
            err: err instanceof Error ? err.message : String(err),
          },
        });
        return serviceUnavailable('audit log unavailable; refusing privileged action');
      }

      try {
        const response = await handler(request, { actor, correlationId, auth, scopeCheck }, routeContext);
        if (rateLimitResult) {
          Object.entries(headersForRateLimit(rateLimitResult)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
        }
        return response;
      } catch (err) {
        platformDenyAudit({
          correlationId,
          actor,
          capability: options.capability,
          target: auditTarget,
          outcome: 'error',
          errorCode: err instanceof Error ? err.name : 'handler_error',
          metadata: { route: request.nextUrl.pathname, method: request.method },
        });
        throw err;
      }
    };
  };
}
