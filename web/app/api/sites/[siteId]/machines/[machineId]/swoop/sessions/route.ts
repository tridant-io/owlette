/**
 * POST /api/sites/{siteId}/machines/{machineId}/swoop/sessions — start a swoop
 * session, or join the one already running on the machine, and hand the
 * browser everything it needs to connect.
 *
 * One streamer per machine serves every viewer (PROTOCOL.md §6, §11), so a
 * second person, or a second tab, joins the running session with a viewer, a
 * lease, a token and a key of its own. A new sid would end the session for
 * everyone in it: the agent replaces the session it serves with the one it is
 * asked for.
 *
 * The response carries the viewer's own JWT and its per-viewer key `k`. It
 * NEVER carries `K_session`, and nothing secret is ever put in a url — the
 * signaling url names a room and nothing else (PROTOCOL.md §11).
 *
 * The two notifications that follow the write — the doorbell ring and the
 * polled Firestore command — carry the opaque `sid` and nothing else, and
 * neither one failing withholds a session the caller is entitled to. The
 * answer waits for the command to be written, the only one of the two that
 * outlives this process.
 */

import { NextRequest, NextResponse, after } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  problem,
  problemFromError,
  problemValidation,
  ProblemType,
} from '@/lib/apiErrors';
import { applyAuthDeprecations, readAndParseJsonBody } from '@/app/api/_shared';
import { ApiAuthError } from '@/lib/apiAuth.server';
import {
  authorizedSiteHandler,
  type ReadAheadTarget,
  type SiteRouteHandler,
} from '@/lib/authorizedHandler.server';
import { Capability, hasCapability } from '@/lib/capabilities';
import logger from '@/lib/logger';
import { measured } from '@/lib/serverTiming';
import { machineOnlineState } from '@/lib/machineOnline';
import {
  evaluateSwoopAccess,
  hasEnrolledFactor,
  stepUpRevokedAt,
  stepUpWindowState,
  SWOOP_LEASE_SECONDS,
  SWOOP_MAX_VIEWERS,
  loadSwoopSettings,
  type SwoopIntent,
} from '@/lib/swoop/policy.server';
import {
  controlNetwork,
  networkAdmitsFreshCeremony,
  networkAdmitsWindow,
} from '@/lib/swoop/networks.server';
import {
  openStepUpFromFreshCeremony,
  openStepUpFromProof,
  requestSignInCeremony,
} from '@/lib/swoop/stepUp.server';
import { viewerKeyForResponse } from '@/lib/swoop/keys.server';
import { mintViewerToken, canonicalizeFingerprint } from '@/lib/swoop/tokens.server';
import { STUN_ONLY, mintTurnCredentials } from '@/lib/swoop/turn.server';
import { ringDoorbell } from '@/lib/swoop/signal.server';
import {
  continuityInherits,
  mintContinuity,
  parseContinuity,
  type Continuity,
} from '@/lib/swoop/continuity.server';
import {
  enterSwoopSession,
  getSwoopSession,
  markSwoopContinuityUsed,
  removeSwoopViewers,
  syncMachineSwoopViewers,
  type SwoopSessionViewer,
} from '@/lib/swoop/sessionStore.server';
import { requestSwoopSession } from '@/lib/actions/requestSwoopSession.server';
import {
  recordSwoopDenied,
  recordSwoopNetworkCheck,
  recordSwoopSessionStarted,
} from '@/lib/swoop/audit.server';
import {
  apiKeyRefusal,
  decisionProblem,
  mintSwoopId,
  swoopGate,
  swoopNotConfigured,
  viewerSignalUrl,
  type SwoopRouteParams,
} from '../_shared';

interface SessionBody {
  control?: unknown;
  fp?: unknown;
  clientCaps?: unknown;
  mfaProof?: unknown;
  /** the continuity token of this tab's previous control session, in place of a proof. */
  continuity?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** how long the answer waits on the doorbell ring: the queued command is what it must have. */
const RING_WAIT_MS = 300;

/** settles when `work` does or after `ms`, whichever is first. `work` goes on either way, and must not reject. */
function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** lets `work` finish after the answer has gone. it must not reject. */
function finishAfterAnswer(work: Promise<unknown>): void {
  try {
    // keeps a serverless instance (vercel's waitUntil) alive until it lands
    after(work);
  } catch {
    // outside a request scope (a test) nothing ends the process early, and the work is already on its way
  }
}

/**
 * what a control decision reads: the login session's ceremony, then the
 * network and the window side by side, since the window needs only the
 * ceremony's answer and the network needs neither.
 */
async function controlReads(
  request: NextRequest,
  target: { userId: string; siteId: string; machineId: string },
) {
  const ceremony = await requestSignInCeremony(request, target.userId);
  const [binding, stepUpWindow] = await Promise.all([
    controlNetwork(request, target.userId),
    stepUpWindowState({ ...target, sessionPassedCeremony: ceremony.sessionPassedCeremony }),
  ]);
  return { ceremony, binding, stepUpWindow };
}

/**
 * everything the decision reads, started together: no read here waits on
 * another's answer. only reads, so the wrapper may start them while it is still
 * checking the caller (`readAhead`), and the handler starts them itself for a
 * caller nothing was read ahead for.
 */
function sessionReads(target: Omit<ReadAheadTarget, 'machineId'> & { machineId: string }) {
  const { request, userId, siteId, machineId } = target;
  return {
    settings: loadSwoopSettings(siteId, target.plan),
    machine: getAdminDb().collection('sites').doc(siteId).collection('machines').doc(machineId).get(),
    // Only control reads the window, and a watch request never opens, extends,
    // touches one or even reads the login session — the two intents share no
    // state at all. So these wait to hear that the caller holds control.
    control: target.capability.then((held) =>
      held === Capability.MACHINE_REMOTE_CONTROL ? controlReads(request, { userId, siteId, machineId }) : null,
    ),
  };
}
type SessionReads = ReturnType<typeof sessionReads>;

const coreHandler: SiteRouteHandler<SwoopRouteParams, SessionReads> = async (request, ctx, { params }) => {
  try {
    const { machineId } = await params;
    const siteId = ctx.siteId;
    const userId = ctx.actor.userId;
    // Every swoop refusal below is recorded on the session's own trail as well
    // as the wrapper's decision row, because `sites/{siteId}/logs` — which a
    // site admin can bulk-delete — must never be where a session is evidenced.
    const auditBase = { siteId, machineId, actor: ctx.actor, correlationId: ctx.correlationId };

    const keyRefusal = apiKeyRefusal(ctx);
    if (keyRefusal) {
      // The watch bar: the body is still unparsed here, and a key clears neither.
      recordSwoopDenied({
        ...auditBase,
        event: 'session_denied',
        denyReason: 'api_key_not_permitted',
        ctl: false,
      });
      return keyRefusal;
    }

    const parsed = await readAndParseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = (parsed.body ?? {}) as SessionBody;

    const fp = canonicalizeFingerprint(body.fp);
    if (!fp) {
      return problemValidation('field `fp` is required', {
        fp: ['the browser dtls fingerprint, as `<hash-func> <HEX:WITH:COLONS>`'],
      });
    }
    if (body.clientCaps !== undefined && !isPlainObject(body.clientCaps)) {
      return problemValidation('field `clientCaps` must be an object', {
        clientCaps: ['expected the result of the browser capability probe'],
      });
    }

    // a control ask from someone who may only watch came in on the watch bar
    // (the control handler's fallback) and is answered as the watch it is, in
    // this one request, rather than refused for the page to ask again.
    const intent: SwoopIntent =
      body.control === true && hasCapability(ctx.actor, Capability.MACHINE_REMOTE_CONTROL, siteId, machineId)
        ? 'control'
        : 'view';

    // read ahead of the checks for a signed-in caller, and here for anyone
    // else; either way the checks below still refuse in their own order.
    const control = intent === 'control';
    const reads =
      ctx.ahead ??
      sessionReads({
        request,
        userId,
        siteId,
        machineId,
        plan: ctx.plan === undefined ? undefined : Promise.resolve(ctx.plan),
        capability: Promise.resolve(control ? Capability.MACHINE_REMOTE_CONTROL : null),
      });
    const [gate, controlState, machineSnap] = await measured(
      ctx.timing,
      'gate',
      Promise.all([
        swoopGate({ ctx, machineId, intent, settings: reads.settings }),
        control ? reads.control.then((read) => read ?? controlReads(request, { userId, siteId, machineId })) : null,
        reads.machine,
      ]),
    );
    const ceremony = controlState?.ceremony ?? null;
    const binding = controlState?.binding ?? null;
    const stepUpWindow = controlState?.stepUpWindow ?? null;
    // An open window counts only from a network this user verified, once the
    // binding is enforced; until then the check is only recorded.
    if (binding?.network && binding.mode !== 'off') {
      recordSwoopNetworkCheck({
        ...auditBase,
        mode: binding.mode,
        network: binding.network,
        match: binding.verified,
        windowNetwork: stepUpWindow?.network ?? null,
      });
    }
    const stepUpOpen = stepUpWindow?.open === true && binding !== null && networkAdmitsWindow(binding);

    let decision = evaluateSwoopAccess({ ...gate, stepUpOpen });
    // A second factor this sign-in passed minutes ago is the step-up for this
    // machine: it opens the window, on the record, and the decision is taken
    // again. Asked only when the window is the one thing refusing control.
    if (
      !decision.ok &&
      decision.code === 'step_up_required' &&
      ceremony &&
      binding &&
      networkAdmitsFreshCeremony(binding, ceremony.ceremonyNetwork) &&
      (await openStepUpFromFreshCeremony({ ...auditBase, userId, ceremony, network: binding.network }))
    ) {
      decision = evaluateSwoopAccess({ ...gate, stepUpOpen: true });
    }
    // A tab that held control keeps it for its own life: the continuity token
    // of its last control session stands in for the ceremony, once, for the
    // same user on the same machine, unless that session was killed, closed
    // or revoked, or a kill on the machine came after it started. A last
    // factor removed since still closes the door.
    let inheritedFrom: { sid: string; viewerId: string } | null = null;
    if (
      !decision.ok &&
      decision.code === 'step_up_required' &&
      body.continuity !== undefined &&
      (await hasEnrolledFactor(userId))
    ) {
      const presented = parseContinuity(body.continuity);
      const verdict = presented
        ? continuityInherits({
            record: await getSwoopSession(siteId, machineId, presented.sid),
            userId,
            hash: presented.hash,
            revokedAt: await stepUpRevokedAt(siteId, machineId),
          })
        : null;
      if (presented && verdict?.ok) {
        inheritedFrom = { sid: presented.sid, viewerId: verdict.viewerId };
        decision = evaluateSwoopAccess({ ...gate, stepUpOpen: true });
      } else {
        recordSwoopDenied({
          ...auditBase,
          event: 'step_up_failed',
          denyReason: verdict && !verdict.ok ? `continuity_${verdict.reason}` : 'continuity_malformed',
          ctl: true,
        });
      }
    }
    // The one refusal the caller can answer inside this same request: a live
    // ceremony opens the window and the decision is taken again.
    if (!decision.ok && decision.code === 'step_up_required' && body.mfaProof !== undefined) {
      const opened = await measured(
        ctx.timing,
        'stepup',
        openStepUpFromProof({
          userId,
          siteId,
          machineId,
          proof: body.mfaProof,
          network: binding?.network ?? null,
        }),
      );
      if (!opened.ok) {
        recordSwoopDenied({
          ...auditBase,
          event: 'step_up_failed',
          denyReason: opened.reason,
          ctl: true,
        });
        return opened.response;
      }
      decision = evaluateSwoopAccess({ ...gate, stepUpOpen: true });
    }
    if (!decision.ok) {
      recordSwoopDenied({
        ...auditBase,
        event: 'session_denied',
        denyReason: decision.code,
        ctl: control,
      });
      return decisionProblem(decision);
    }

    const signalUrl = viewerSignalUrl(siteId, machineId);
    if (!signalUrl) return swoopNotConfigured();

    // Never ring a machine that has not dialled in: whoever names a room first
    // homes its durable object permanently, so a ring to an absent agent pins
    // the room next to this api's colo forever (spike 0.4 §7).
    // removed from the site, or left it from its own tray: the page says the
    // machine has left on this code, rather than retrying or echoing the sentence.
    if (!machineSnap.exists) {
      return problem({
        type: ProblemType.NotFound,
        title: 'not found',
        status: 404,
        detail: 'machine not found',
        code: 'machine_not_found',
      });
    }
    const machineData = machineSnap.data() ?? {};
    // read as the dashboard reads it: a flag stuck true over a dead agent, or an asleep machine, never rings
    if (machineOnlineState(machineData, Math.floor(Date.now() / 1000)) !== 'online') {
      return problem({
        type: ProblemType.Conflict,
        title: 'machine offline',
        status: 409,
        detail: 'this machine is offline; swoop cannot reach it until it reconnects.',
        code: 'machine_offline',
      });
    }

    // asked for now, beside the entry, its record and the notifications:
    // nothing it returns is handed over unless they land, and it never throws.
    const turnMint = measured(ctx.timing, 'turn', mintTurnCredentials({ siteId }));

    const now = Date.now();
    const viewerId = mintSwoopId();
    const viewer: SwoopSessionViewer = {
      viewerId,
      uid: userId,
      ctl: decision.ctl,
      joinedAt: now,
      leaseExpiresAt: now + SWOOP_LEASE_SECONDS * 1000,
    };

    // A machine already in a session is joined, never replaced: the agent ends
    // the session it serves for a new sid, for everyone in it. The join or the
    // start is one transaction over the machine's sessions, so two first
    // viewers at once land in one. Only a control session carries continuity:
    // a watch session has no ceremony to carry, and a token for it would
    // inherit nothing. A token names its sid, so one is minted for whichever
    // session this viewer lands in, and kept for the response.
    const minted = new Map<string, Continuity>();
    const continuityFor = (forSid: string): Continuity => {
      const held = minted.get(forSid) ?? mintContinuity(forSid);
      minted.set(forSid, held);
      return held;
    };
    const entry = await measured(
      ctx.timing,
      'enter',
      enterSwoopSession({
        siteId,
        machineId,
        viewer,
        createdBy: `user:${userId}`,
        newSid: mintSwoopId(),
        ...(decision.ctl ? { continuityHash: (forSid: string) => continuityFor(forSid).hash } : {}),
        nowMs: now,
      }),
    );
    if (entry.outcome === 'full') {
      recordSwoopDenied({ ...auditBase, event: 'session_denied', denyReason: 'session_full', ctl: decision.ctl });
      // a 409, which the page waits out on its reconnect ladder: a seat comes back when someone leaves.
      return problem({
        type: ProblemType.Conflict,
        title: 'session full',
        status: 409,
        detail: `${SWOOP_MAX_VIEWERS} people are already in this machine's swoop session, the most it serves at once. you'll be let in when one of them leaves.`,
        code: 'session_full',
      });
    }
    const { sid } = entry;
    const joined = entry.outcome === 'joined';
    const continuity = decision.ctl ? continuityFor(sid) : null;

    // Blocking, and before this viewer is handed anything that admits it — its
    // token and the machine's notification: a control session that starts
    // unrecorded is the failure this trail exists to prevent, so an audit that
    // cannot be written refuses the session instead.
    try {
      await measured(
        ctx.timing,
        'audit',
        recordSwoopSessionStarted({ ...auditBase, sid, viewerId, ctl: decision.ctl, joined }),
      );
    } catch (err) {
      logger.error('[swoop/sessions] session audit write failed; refusing to start', {
        context: 'swoop/sessions',
        data: {
          siteId,
          machineId,
          err: err instanceof Error ? err.message : String(err),
        },
      });
      // the seat taken above admits nobody yet, and is given up again; a session
      // started for it ends with it, unless someone has joined it since.
      await removeSwoopViewers({
        siteId,
        machineId,
        sid,
        viewerIds: [viewerId],
        ...(joined ? {} : { endWhenEmpty: { endReason: 'error' as const } }),
      }).catch((cleanup: unknown) => {
        logger.warn('[swoop/sessions] the unrecorded seat could not be given up; its lease ends it', {
          context: 'swoop/sessions',
          data: { siteId, machineId, err: cleanup instanceof Error ? cleanup.message : String(cleanup) },
        });
      });
      return problem({
        type: ProblemType.ServiceUnavailable,
        title: 'service unavailable',
        status: 503,
        detail: 'audit log unavailable; refusing to start a swoop session.',
        code: 'audit_unavailable',
      });
    }

    // the seat is kept, so the machine's badge counts it. not waited for: a
    // whole recount, which every later session event makes again, so one lost
    // with the process leaves the badge behind only until the next. started
    // here and no earlier, so it never runs beside the give-up above, whose
    // own recount it could land after.
    finishAfterAnswer(syncMachineSwoopViewers(siteId, machineId));

    // Both notifications carry the sid alone, and both are best effort: the
    // ring is the fast path and the queued command is the 2-5 s fallback, so
    // one failing still leaves the other (plan.md D11). A join sends them too.
    // The agent returns at once for the sid it is running, and an agent that
    // restarted under the session, an update, has no streamer for the sid its
    // viewers come back to until it is asked. Started here, as soon as the
    // record and its audit are down, and together. The command is the durable
    // one, a ring misses a doorbell that is reconnecting and dies with the
    // process on a deploy, so the answer waits for its write; the ring gets a
    // moment, and is logged whenever it lands.
    const ring = ringDoorbell({ siteId, machineId, sid }).then(
      (rung) => {
        if (!rung.ok) {
          logger.warn('[swoop/sessions] doorbell ring failed; falling back to the polled command', {
            context: 'swoop/sessions',
            data: { siteId, machineId, reason: rung.reason },
          });
        }
      },
      // it answers a typed failure and never throws; nothing is left unhandled if that changes
      () => undefined,
    );
    finishAfterAnswer(ring);
    // `ring`, `command` and `turn` run side by side: their Server-Timing
    // phases overlap, so they do not add up to the total. `ring` is how long
    // the answer waited on it, never more than the bound. neither part rejects.
    const notified = Promise.all([
      measured(ctx.timing, 'ring', settledWithin(ring, RING_WAIT_MS)),
      measured(
        ctx.timing,
        'command',
        // the machine as read above, so the queue does not read it again
        requestSwoopSession(
          {
            type: 'swoop_session_requested',
            sid,
            siteId,
            machineId,
            actor: ctx.actor,
            auditActor: `user:${userId}`,
            correlationId: ctx.correlationId,
          },
          { machineData },
        ).catch((err: unknown) => {
          logger.warn('[swoop/sessions] fallback command could not be queued', {
            context: 'swoop/sessions',
            data: { siteId, machineId, err: err instanceof Error ? err.message : String(err) },
          });
        }),
      ),
    ]);

    if (inheritedFrom) {
      // spent here and no earlier: a machine that read offline or an audit that
      // could not be written refused the request, and the page retries it with
      // the same token.
      await markSwoopContinuityUsed(siteId, machineId, inheritedFrom.sid, inheritedFrom.viewerId, Date.now());
      logger.info('[swoop/sessions] step-up inherited from the tab\'s previous session', {
        context: 'swoop/sessions',
        data: { siteId, machineId, sid, from: inheritedFrom.sid },
      });
    }
    const viewerClaims = { uid: userId, site: siteId, machine: machineId, sid, viewer: viewerId, ctl: decision.ctl, fp };
    const viewerToken = mintViewerToken(viewerClaims);
    // the first lease the page presents when `swoop-control` opens (PROTOCOL.md
    // §10), minted here rather than asked of the lease route a round trip
    // later: the viewer row was seated just now with its lease, which is all a
    // renewal would check again. a jti of its own, so neither token is a replay
    // of the other wherever each is verified.
    const leaseToken = mintViewerToken(viewerClaims);

    await notified;
    const turn = await turnMint;
    if (!turn.ok) {
      logger.warn('[swoop/sessions] turn mint failed; offering stun only', {
        context: 'swoop/sessions',
        data: { siteId, machineId, reason: turn.reason },
      });
    }

    return applyAuthDeprecations(
      NextResponse.json(
        {
          ok: true,
          data: {
            sid,
            viewerId,
            ctl: decision.ctl,
            viewerJwt: viewerToken.token,
            leaseJwt: leaseToken.token,
            k: viewerKeyForResponse(sid, viewerId),
            iceServers: turn.ok ? turn.iceServers : STUN_ONLY,
            signalUrl,
            // When the lease must be renewed, not when the jwt lapses — the
            // token is spent once at connect, the lease is what keeps the
            // session alive (PROTOCOL.md §10).
            expiresAt: viewer.leaseExpiresAt,
            // whether this viewer joined a session already running on the machine.
            joined,
            ...(continuity ? { continuity: continuity.token } : {}),
          },
        },
        { status: 201 },
      ),
      ctx.scopeCheck,
    );
  } catch (err) {
    // `assertActiveUser` throws this on a soft-deleted account during the
    // step-up ceremony; its own status and code are the answer.
    if (err instanceof ApiAuthError) {
      return problem({
        type: ProblemType.Forbidden,
        title: 'forbidden',
        status: err.status,
        detail: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    return problemFromError(err, 'sites/[siteId]/machines/[machineId]/swoop/sessions:POST');
  }
};

const sharedHandlerOptions = {
  // a grant is one click, and it is waited on: its reads overlap its checks
  readAhead: (target: ReadAheadTarget) =>
    // this route's path always names a machine
    sessionReads({ ...target, machineId: target.machineId as string }),
  siteIdParam: 'path' as const,
  // phase timings for measuring this route from a real browser; names only
  serverTiming: true,
  targetKind: 'machine' as const,
  targetIdParam: 'machineId',
  apiKeyScope: {
    resource: 'machine' as const,
    idParam: 'machineId',
    permission: 'write' as const,
  },
};

// someone who may only watch is let in on the watch bar and given a watch session
const controlHandler = authorizedSiteHandler<SwoopRouteParams, SessionReads>({
  capability: Capability.MACHINE_REMOTE_CONTROL,
  fallbackCapability: Capability.MACHINE_REMOTE_VIEW,
  ...sharedHandlerOptions,
})(coreHandler);

const viewHandler = authorizedSiteHandler<SwoopRouteParams, SessionReads>({
  capability: Capability.MACHINE_REMOTE_VIEW,
  ...sharedHandlerOptions,
})(coreHandler);

export async function POST(
  request: NextRequest,
  routeContext: { params: Promise<SwoopRouteParams> },
): Promise<NextResponse> {
  // One read of the body. Peeking on a clone and letting the handler read the
  // original again is two reads of one streamed body, which failed now and
  // then in production ("could not read request body", 2026-09-23). The bytes
  // are read here once and handed on in a fresh request; anything that is not
  // an explicit `control: true` takes the watch bar, and the core handler
  // re-derives the intent from the body it parses itself.
  let raw: string | null = null;
  try {
    raw = await request.text();
  } catch {
    // Unreadable here is unreadable there: let the handler report it.
  }
  let control = false;
  if (raw !== null) {
    try {
      control = (JSON.parse(raw) as { control?: unknown })?.control === true;
    } catch {
      // An unparseable body is a watch request as far as the bar goes; the
      // core handler emits the validation error.
    }
  }
  const handler = control ? controlHandler : viewHandler;
  if (raw === null) return handler(request, routeContext);
  const replay = new NextRequest(request.url, {
    method: request.method,
    headers: request.headers,
    body: raw,
  });
  return handler(replay, routeContext);
}
