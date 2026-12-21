/**
 * POST /api/sites/{siteId}/machines/{machineId}/swoop/sessions/{sessionId}/end-report
 *
 * Why a viewer's page ended its session on its own and is reconnecting: an end
 * that is not a decision (`isTransientEnd` in `lib/swoop/backoff.ts`). The
 * machine sees only its viewer's peer close, and a DELETE would end the session
 * the page is coming back to, so the page says why here and this writes one log
 * line. Nothing reaches the machine and nothing is stored. TEC-A4D, 2026-12-20:
 * six drops in an afternoon, and nothing on record named one of them.
 *
 * Any member who may watch the machine may report, about a session of that
 * machine in any state: the machine takes the viewer's seat off the record as
 * soon as it sees the peer close, which can be before the report lands. The
 * body is an allow-list, refused whole on any field outside it.
 */

import { NextResponse } from 'next/server';
import { problemFromError, problemNotFound, problemValidation } from '@/lib/apiErrors';
import { applyAuthDeprecations, readAndParseJsonBody } from '@/app/api/_shared';
import { authorizedSiteHandler, type SiteRouteHandler } from '@/lib/authorizedHandler.server';
import { Capability } from '@/lib/capabilities';
import logger from '@/lib/logger';
import { checkRateLimit, swoopEndReportRateLimit } from '@/lib/rateLimit';
import { applyRateLimitCounters, rateLimitedResponse } from '@/lib/withRateLimit';
import { isTransientEnd } from '@/lib/swoop/backoff';
import { evaluateSwoopAccess } from '@/lib/swoop/policy.server';
import { getSwoopSession } from '@/lib/swoop/sessionStore.server';
import {
  apiKeyRefusal,
  decisionProblem,
  isValidSid,
  swoopGate,
  type SwoopRouteParams,
} from '../../../_shared';

interface SwoopEndReport {
  viewerId: string;
  reason: string;
  /** the page was not on screen when it ended. */
  hidden: boolean;
}

const REPORT_FIELDS: ReadonlySet<string> = new Set<keyof SwoopEndReport>(['viewerId', 'reason', 'hidden']);

function parseReport(body: unknown): { ok: true; report: SwoopEndReport } | { ok: false; response: NextResponse } {
  const refuse = (field: string, expected: string) => ({
    ok: false as const,
    response: problemValidation(`field \`${field}\` is not valid in an end report`, { [field]: [expected] }),
  });
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return refuse('body', 'a json object');
  const fields = body as Record<string, unknown>;
  for (const field of Object.keys(fields)) {
    if (!REPORT_FIELDS.has(field)) return refuse(field, 'not an allowed field');
  }
  if (!isValidSid(fields.viewerId)) return refuse('viewerId', 'the viewer id the session was created with');
  if (typeof fields.reason !== 'string' || !isTransientEnd(fields.reason)) {
    return refuse('reason', 'an end the page reconnects from');
  }
  if (typeof fields.hidden !== 'boolean') return refuse('hidden', 'true or false');
  return { ok: true, report: { viewerId: fields.viewerId, reason: fields.reason, hidden: fields.hidden } };
}

const endReportHandler: SiteRouteHandler<SwoopRouteParams> = async (request, ctx, { params }) => {
  try {
    const keyRefusal = apiKeyRefusal(ctx);
    if (keyRefusal) return keyRefusal;

    const { machineId, sessionId } = await params;
    const siteId = ctx.siteId;
    if (!isValidSid(sessionId)) return problemValidation('invalid session id');

    const parsed = await readAndParseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const read = parseReport(parsed.body);
    if (!read.ok) return read.response;
    const { report } = read;

    const gate = await swoopGate({ ctx, machineId, intent: 'view' });
    const decision = evaluateSwoopAccess({ ...gate, stepUpOpen: false });
    if (!decision.ok) return decisionProblem(decision);

    if (!(await getSwoopSession(siteId, machineId, sessionId))) return problemNotFound('session not found');

    // per caller, so no other member's reports spend the budget of the page whose end it was.
    const rateResult = await checkRateLimit(
      swoopEndReportRateLimit,
      `swoop_end:${siteId}:${machineId}:${sessionId}:${ctx.actor.userId}`,
    );
    if (!rateResult.success) return rateLimitedResponse(rateResult, 'endpoint-rate');

    // the reason goes in the message: a long data object breaks over several
    // log lines, and the first one is what a search finds.
    logger.warn(
      `[swoop/end-report] a viewer page ended its session and is reconnecting: ${report.reason}, page ${report.hidden ? 'hidden' : 'visible'}`,
      { context: 'swoop/end-report', data: { siteId, machineId, sid: sessionId, viewerId: report.viewerId } },
    );

    return applyRateLimitCounters(
      applyAuthDeprecations(new NextResponse(null, { status: 204 }), ctx.scopeCheck),
      rateResult,
    );
  } catch (err) {
    return problemFromError(err, 'sites/[siteId]/machines/[machineId]/swoop/sessions/[sessionId]/end-report:POST');
  }
};

// The watch bar, as on the stall route: any viewer may say why its page left.
export const POST = authorizedSiteHandler<SwoopRouteParams>({
  capability: Capability.MACHINE_REMOTE_VIEW,
  siteIdParam: 'path',
  targetKind: 'machine',
  targetIdParam: 'machineId',
  apiKeyScope: {
    resource: 'machine',
    idParam: 'machineId',
    permission: 'write',
  },
})(endReportHandler);
