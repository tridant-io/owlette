/**
 * shared pieces of the display routes. each route is a thin layer over one of
 * hoot's display tools, run through `runDisplayTool`: the machine's answer comes
 * back in the response when it arrives inside the wait, and as a command id to
 * poll when it does not.
 */

import { NextResponse } from 'next/server';
import { problem, problemFromError, ProblemType } from '@/lib/apiErrors';
import { applyAuthDeprecations } from '@/app/api/_shared';
import type { SiteHandlerContext, SiteRouteHandler } from '@/lib/authorizedHandler.server';
import { normalizeMaxToolTier } from '@/lib/apiKeyTypes';
import { Capability } from '@/lib/capabilities';
import { withIdempotency } from '@/lib/idempotency';
import { commandErrorToProblem } from '@/lib/machineCommandProblem';
import { ExecuteMachineCommandError } from '@/lib/actions/executeMachineCommand.server';
import { runDisplayTool, type DisplayTool, type DisplayToolOutcome } from '@/lib/actions/displayTools.server';
import { toolTierOf } from '@/lib/mcp-tools';

export interface DisplayRouteParams {
  [key: string]: string | undefined;
  siteId: string;
  machineId: string;
}

type Method = 'GET' | 'PUT';

/** who may call: a read takes whoever may view the machine, a set whoever may command it. */
export function displayGate(method: Method) {
  const writes = method === 'PUT';
  return {
    capability: writes ? Capability.MACHINE_EXEC_COMMAND : Capability.MACHINE_VIEW,
    siteIdParam: 'path' as const,
    targetKind: 'machine' as const,
    targetIdParam: 'machineId',
    apiKeyScope: {
      resource: 'machine' as const,
      idParam: 'machineId',
      permission: writes ? ('write' as const) : ('read' as const),
    },
  };
}

/**
 * the machine's refusals, as public codes (docs/api/errors#displays). 422: the
 * request does not fit the displays. 409: the machine's state, or a change that
 * did not take. an answer with any other `error` goes out as `display_tool_failed`,
 * so nothing the machine words becomes a code.
 */
const REFUSALS: Readonly<Record<string, 409 | 422>> = {
  invalid_request: 422,
  duplicate_display: 422,
  display_not_connected: 422,
  unsupported_mode: 422,
  unsupported_scale: 422,
  displays_disabled: 409,
  restore_off: 409,
  display_enumeration_failed: 409,
  display_mirrored: 409,
  display_asleep: 409,
  hdr_active: 409,
  layout_ambiguous: 409,
  mosaic_active: 409,
  apply_in_progress: 409,
  display_cooldown: 409,
  verify_failed: 409,
  scale_failed: 409,
  apply_failed: 409,
  commit_failed: 409,
  apply_timeout: 409,
  helper_failed: 409,
  agent_lacks_tool: 409,
  unsupported_on_platform: 409,
};

function outcomeResponse(outcome: DisplayToolOutcome, ctx: SiteHandlerContext): NextResponse {
  if (outcome.status === 'pending') {
    return applyAuthDeprecations(
      NextResponse.json({ ok: true, data: { commandId: outcome.commandId, status: 'pending' } }, { status: 202 }),
      ctx.scopeCheck,
    );
  }
  if (outcome.status === 'answered') {
    return applyAuthDeprecations(NextResponse.json({ ok: true, data: outcome.result }), ctx.scopeCheck);
  }
  const { error, message, displayId, reverted } = outcome.refusal;
  const known = typeof error === 'string' && error in REFUSALS;
  const code = known ? (error as string) : 'display_tool_failed';
  const status = known ? REFUSALS[code] : 409;
  return problem({
    ...(typeof displayId === 'string' ? { displayId } : {}),
    ...(typeof reverted === 'boolean' ? { reverted } : {}),
    commandId: outcome.commandId,
    type: status === 422 ? ProblemType.ValidationFailed : ProblemType.Conflict,
    title: code.replace(/_/g, ' '),
    status,
    code,
    detail: typeof message === 'string' ? message : String(error ?? code),
  });
}

/**
 * a key runs a display tool up to its `maxToolTier`, as on the commands route:
 * a route of its own must not open what the key's cap refuses there.
 */
function tierRefusal(tool: DisplayTool, ctx: SiteHandlerContext): NextResponse | null {
  const key = ctx.auth.keyContext;
  if (!key) return null;
  const tier = toolTierOf(tool);
  const maxToolTier = normalizeMaxToolTier(key.maxToolTier);
  if (tier <= maxToolTier) return null;
  return problem({
    type: ProblemType.Forbidden,
    title: 'forbidden',
    status: 403,
    detail: `this call is tier ${tier} and this api key's maxToolTier is ${maxToolTier}. the key's owner can raise it on the api keys page.`,
    code: 'max_tool_tier_exceeded',
  });
}

export function displayRoute(tool: DisplayTool, method: Method, path: string): SiteRouteHandler<DisplayRouteParams> {
  return async (request, ctx, routeContext) => {
    try {
      const refusal = tierRefusal(tool, ctx);
      if (refusal) return refusal;
      const { machineId } = await routeContext.params;
      const run = async (toolParams: Record<string, unknown>) => {
        try {
          const outcome = await runDisplayTool(
            {
              siteId: ctx.siteId,
              machineId,
              actor: ctx.actor,
              auditActor: ctx.auth.keyContext ? `apiKey:${ctx.auth.keyContext.keyId}` : `user:${ctx.actor.userId}`,
              correlationId: ctx.correlationId,
            },
            tool,
            toolParams,
            { endpoint: `/api/sites/${ctx.siteId}/machines/${machineId}/${path}`, method },
          );
          return outcomeResponse(outcome, ctx);
        } catch (error) {
          if (error instanceof ExecuteMachineCommandError) return commandErrorToProblem(error);
          throw error;
        }
      };
      if (method === 'GET') return await run({});

      const rawBody = await request.text();
      return await withIdempotency(
        request,
        { userId: ctx.actor.userId, environment: ctx.auth.keyContext?.environment ?? 'unknown' },
        rawBody,
        async () => {
          let body: unknown;
          try {
            body = JSON.parse(rawBody);
          } catch {
            body = null;
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return problem({
              type: ProblemType.ValidationFailed,
              title: 'validation failed',
              status: 400,
              code: 'validation_failed',
              detail: 'the body must be a json object with a `displays` list.',
            });
          }
          // the tool's own rule refuses a missing list or a field it does not take
          return run({ ...(body as Record<string, unknown>) });
        },
        { requireKey: true },
      );
    } catch (error) {
      return problemFromError(error, `sites/[siteId]/machines/[machineId]/${path}:${method}`);
    }
  };
}
