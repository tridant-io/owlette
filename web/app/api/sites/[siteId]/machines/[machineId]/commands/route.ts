/**
 * POST /api/sites/{siteId}/machines/{machineId}/commands — queue a remote
 * command. A thin authorized shim over `executeMachineCommand`; request shape,
 * idempotency, api-key scope, RFC 7807 errors and the 202 envelope are all
 * unchanged public contract.
 */
import { NextRequest, NextResponse } from 'next/server';
import { problem, problemFromError, problemValidation, ProblemType } from '@/lib/apiErrors';
import { commandErrorToProblem, unsupportedCommandType } from '@/lib/machineCommandProblem';
import { applyAuthDeprecations, readAndParseJsonBody } from '../../../../../_shared';
import { withIdempotency } from '@/lib/idempotency';
import {
  authorizedSiteHandler,
  type SiteHandlerContext,
  type SiteRouteHandler,
} from '@/lib/authorizedHandler.server';
import { normalizeMaxToolTier } from '@/lib/apiKeyTypes';
import { Capability } from '@/lib/capabilities';
import { callTier, registryValueRefusal } from '@/lib/hoot/launchChange';
import { toolTierOf } from '@/lib/mcp-tools';
import { checkScheduleSize, validateScheduleBlocks } from '@/lib/processPayloadValidation';
import { requestSignInCeremony, stepUpReadsOpen } from '@/lib/swoop/stepUp.server';
import {
  ALLOWED_COMMAND_TYPES,
  executeMachineCommand,
  ExecuteMachineCommandError,
  nonMemberCommandRefusal,
  parseActiveHoursOverride,
} from '@/lib/actions/executeMachineCommand.server';

interface RouteParams {
  [key: string]: string | undefined;
  siteId: string;
  machineId: string;
}

interface CommandBody {
  type?: unknown;
  params?: unknown;
  timeout_seconds?: unknown;
}

const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 600;

type NormalizedCommand =
  | {
      ok: true;
      type: string;
      payload: Record<string, unknown>;
      activeHoursOverride?: { reason: string };
    }
  | { ok: false; response: NextResponse };

/** the types the agent's active-hours guard refuses without an override. */
const ACTIVE_HOURS_GUARDED_TYPES: ReadonlySet<string> = new Set<string>([
  'reboot_machine',
  'shutdown_machine',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyOptionalString(
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  key: string,
): NextResponse | null {
  const value = input[key];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0) {
    return problemValidation(`params.${key} must be a non-empty string when provided`, {
      [`body.params.${key}`]: ['must be a non-empty string'],
    });
  }
  output[key] = value;
  return null;
}

function copyOptionalPositiveInteger(
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  key: string,
  min = 0,
): NextResponse | null {
  const value = input[key];
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) {
    return problemValidation(`params.${key} must be >= ${min} when provided`, {
      [`body.params.${key}`]: [`must be >= ${min}`],
    });
  }
  output[key] = Math.floor(n);
  return null;
}

function normalizeCommandBody(body: CommandBody): NormalizedCommand {
  if (typeof body.type !== 'string' || body.type.trim().length === 0) {
    return {
      ok: false,
      response: problemValidation('field `type` is required and must be a non-empty string', {
        'body.type': ['required non-empty string'],
      }),
    };
  }

  const cmdType = body.type.trim();
  if (!ALLOWED_COMMAND_TYPES.has(cmdType)) {
    return { ok: false, response: unsupportedCommandType(cmdType) };
  }

  const rawParams = body.params;
  if (rawParams !== undefined && rawParams !== null && !isPlainObject(rawParams)) {
    return {
      ok: false,
      response: problemValidation('field `params` must be an object when provided', {
        'body.params': ['must be an object'],
      }),
    };
  }
  const inputParams = (rawParams ?? {}) as Record<string, unknown>;

  let timeoutSeconds = DEFAULT_TIMEOUT_S;
  if (body.timeout_seconds !== undefined && body.timeout_seconds !== null) {
    const n = Number(body.timeout_seconds);
    if (!Number.isFinite(n) || n <= 0) {
      return {
        ok: false,
        response: problemValidation('timeout_seconds must be a positive number when provided', {
          'body.timeout_seconds': ['must be > 0'],
        }),
      };
    }
    timeoutSeconds = Math.min(Math.floor(n), MAX_TIMEOUT_S);
  }

  const payload: Record<string, unknown> = { timeout_seconds: timeoutSeconds };

  const override = parseActiveHoursOverride(inputParams.active_hours_override);
  if (!override.ok) {
    return {
      ok: false,
      response: problemValidation(`params.active_hours_override: ${override.error}`, {
        'body.params.active_hours_override': [override.error],
      }),
    };
  }
  if (override.override && !ACTIVE_HOURS_GUARDED_TYPES.has(cmdType)) {
    return {
      ok: false,
      response: problemValidation(
        'params.active_hours_override is only accepted for reboot_machine and shutdown_machine',
        { 'body.params.active_hours_override': ['not accepted for this command type'] },
      ),
    };
  }

  if (cmdType === 'reboot_machine' || cmdType === 'shutdown_machine') {
    const error = copyOptionalPositiveInteger(inputParams, payload, 'delay_seconds', 0);
    if (error) return { ok: false, response: error };
    const when = inputParams.when;
    if (when !== undefined) {
      if (cmdType !== 'reboot_machine') {
        return {
          ok: false,
          response: problemValidation('params.when is only accepted for reboot_machine', {
            'body.params.when': ['not accepted for shutdown_machine'],
          }),
        };
      }
      if (when !== 'now' && when !== 'after_active_hours') {
        return {
          ok: false,
          response: problemValidation('params.when must be "now" or "after_active_hours"', {
            'body.params.when': ['invalid value'],
          }),
        };
      }
      // an override restarts inside the window and a deferral waits it out; one call can't mean both.
      if (when === 'after_active_hours' && override.override) {
        return {
          ok: false,
          response: problemValidation(
            'params.active_hours_override cannot be combined with params.when "after_active_hours"',
            {
              'body.params.when': ['conflicts with active_hours_override'],
              'body.params.active_hours_override': ['conflicts with when "after_active_hours"'],
            },
          ),
        };
      }
      payload.when = when;
    }
  } else if (cmdType === 'capture_screenshot') {
    const monitor = inputParams.monitor;
    if (monitor !== undefined) {
      if (typeof monitor === 'string') {
        if (monitor !== 'all' && monitor !== 'primary') {
          return {
            ok: false,
            response: problemValidation(
              'params.monitor must be "all", "primary", or a non-negative integer',
              { 'body.params.monitor': ['invalid value'] },
            ),
          };
        }
        payload.monitor = monitor;
      } else if (typeof monitor === 'number') {
        if (!Number.isFinite(monitor) || monitor < 0 || !Number.isInteger(monitor)) {
          return {
            ok: false,
            response: problemValidation(
              'params.monitor must be a non-negative integer when numeric',
              { 'body.params.monitor': ['invalid value'] },
            ),
          };
        }
        payload.monitor = monitor;
      } else {
        return {
          ok: false,
          response: problemValidation(
            'params.monitor must be "all", "primary", or a non-negative integer',
            { 'body.params.monitor': ['invalid value'] },
          ),
        };
      }
    }
  } else if (cmdType === 'dismiss_reboot_pending') {
    const error = copyOptionalString(inputParams, payload, 'process_name');
    if (error) return { ok: false, response: error };
  } else if (
    cmdType === 'restart_process' ||
    cmdType === 'start_process' ||
    cmdType === 'stop_process' ||
    cmdType === 'kill_process'
  ) {
    for (const key of ['process_name', 'process_id']) {
      const error = copyOptionalString(inputParams, payload, key);
      if (error) return { ok: false, response: error };
    }
    if (payload.process_name === undefined && payload.process_id === undefined) {
      return {
        ok: false,
        response: problemValidation(
          'params.process_name or params.process_id is required for process commands',
          {
            'body.params.process_name': ['required when process_id is omitted'],
            'body.params.process_id': ['required when process_name is omitted'],
          },
        ),
      };
    }
  } else if (cmdType === 'set_launch_mode') {
    const processNameError = copyOptionalString(inputParams, payload, 'process_name');
    if (processNameError) return { ok: false, response: processNameError };
    if (payload.process_name === undefined) {
      return {
        ok: false,
        response: problemValidation('params.process_name is required for set_launch_mode', {
          'body.params.process_name': ['required'],
        }),
      };
    }
    const modeError = copyOptionalString(inputParams, payload, 'mode');
    if (modeError) return { ok: false, response: modeError };
    if (payload.mode === undefined) {
      return {
        ok: false,
        response: problemValidation('params.mode is required for set_launch_mode', {
          'body.params.mode': ['required'],
        }),
      };
    }
    if (inputParams.schedules !== undefined) {
      if (!Array.isArray(inputParams.schedules)) {
        return {
          ok: false,
          response: problemValidation('params.schedules must be an array when provided', {
            'body.params.schedules': ['must be an array'],
          }),
        };
      }
      // the dashboard's rules: the agent stores these as sent, so nothing after this holds them.
      // a larger schedule a machine already has stays when the command leaves them out.
      const refuse = (detail: string) => ({
        ok: false as const,
        response: problemValidation(detail, { 'body.params.schedules': [detail] }),
      });
      const checked = validateScheduleBlocks(inputParams.schedules);
      if (!checked.ok) return refuse(checked.error.detail);
      const sized = checkScheduleSize(checked.value, null);
      if (!sized.ok) return refuse(sized.error.detail);
      payload.schedules = checked.value;
    }
    const presetError = copyOptionalString(inputParams, payload, 'schedulePresetId');
    if (presetError) return { ok: false, response: presetError };
  } else if (cmdType === 'apply_display_topology') {
    if (!isPlainObject(inputParams.layout)) {
      return {
        ok: false,
        response: problemValidation('params.layout is required and must be an object', {
          'body.params.layout': ['required object'],
        }),
      };
    }
    payload.layout = inputParams.layout;
    const error = copyOptionalString(inputParams, payload, 'applyId');
    if (error) return { ok: false, response: error };
    if (payload.applyId === undefined) {
      return {
        ok: false,
        response: problemValidation('params.applyId is required for apply_display_topology', {
          'body.params.applyId': ['required'],
        }),
      };
    }
  } else if (cmdType === 'ack_display_topology') {
    const error = copyOptionalString(inputParams, payload, 'applyId');
    if (error) return { ok: false, response: error };
    if (payload.applyId === undefined) {
      return {
        ok: false,
        response: problemValidation('params.applyId is required for ack_display_topology', {
          'body.params.applyId': ['required'],
        }),
      };
    }
  } else if (cmdType === 'mcp_tool_call') {
    const toolNameError = copyOptionalString(inputParams, payload, 'tool_name');
    if (toolNameError) return { ok: false, response: toolNameError };
    if (payload.tool_name === undefined) {
      return {
        ok: false,
        response: problemValidation('params.tool_name is required for mcp_tool_call', {
          'body.params.tool_name': ['required'],
        }),
      };
    }
    if (inputParams.tool_params !== undefined) {
      if (!isPlainObject(inputParams.tool_params)) {
        return {
          ok: false,
          response: problemValidation('params.tool_params must be an object when provided', {
            'body.params.tool_params': ['must be an object'],
          }),
        };
      }
      payload.tool_params = inputParams.tool_params;
    }
    const chatIdError = copyOptionalString(inputParams, payload, 'chat_id');
    if (chatIdError) return { ok: false, response: chatIdError };
  } else if (cmdType === 'cancel_mcp_tool') {
    const error = copyOptionalString(inputParams, payload, 'target_command_id');
    if (error) return { ok: false, response: error };
    if (payload.target_command_id === undefined) {
      return {
        ok: false,
        response: problemValidation('params.target_command_id is required for cancel_mcp_tool', {
          'body.params.target_command_id': ['required'],
        }),
      };
    }
  } else if (cmdType === 'update_owlette') {
    for (const key of ['installer_url', 'deployment_id', 'target_version', 'checksum_sha256']) {
      const error = copyOptionalString(inputParams, payload, key);
      if (error) return { ok: false, response: error };
    }
  }

  return { ok: true, type: cmdType, payload, activeHoursOverride: override.override };
}

/**
 * Commands that observe a machine's screen without mutating it, so they sit
 * behind the read-class MACHINE_VIEW (which members hold on their sites)
 * instead of MACHINE_EXEC_COMMAND. Everything else stays admin/superadmin.
 */
const VIEW_COMMAND_TYPES: ReadonlySet<string> = new Set<string>(['capture_screenshot']);

/**
 * Who may run this tool here. An api key runs up to its `maxToolTier`; a person
 * runs tier 3 only on an open step-up window for this machine. Tiers come from
 * lib/mcp-tools.ts, where a name nobody classified counts as tier 3, and a call
 * that changes what the machine launches counts as tier 3 whatever its tool's tier,
 * as hoot asks a person for one (ADR 0019).
 */
async function toolCallRefusal(
  request: NextRequest,
  ctx: SiteHandlerContext,
  machineId: string,
  toolName: string,
  toolParams: unknown,
): Promise<NextResponse | null> {
  // the registry values hoot refuses are refused here too, for an agent too old to refuse them itself
  const registryRefusal = registryValueRefusal(toolName, toolParams);
  if (registryRefusal) {
    return problem({
      type: ProblemType.Forbidden,
      title: 'forbidden',
      status: registryRefusal.status,
      detail: registryRefusal.detail,
      code: registryRefusal.error,
    });
  }
  const tier = callTier(toolName, toolParams, toolTierOf(toolName));
  const key = ctx.auth.keyContext;
  if (key) {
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
  if (tier < 3) return null;
  const userId = ctx.actor.userId;
  const ceremony = await requestSignInCeremony(request, userId);
  if (await stepUpReadsOpen(request, { userId, siteId: ctx.siteId, machineId }, ceremony)) return null;
  return problem({
    type: ProblemType.Unauthorized,
    title: 'step-up required',
    status: 401,
    detail: 'this call is tier 3 and needs an open step-up window on this machine. confirm your identity, then try again.',
    code: 'step_up_required',
  });
}

const coreHandler: SiteRouteHandler<RouteParams> = async (request, ctx, { params }) => {
  try {
    const { machineId } = await params;
    const siteId = ctx.siteId;

    const parsed = await readAndParseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = (parsed.body ?? {}) as CommandBody;

    return withIdempotency(
      request,
      {
        userId: ctx.actor.userId,
        environment: ctx.auth.keyContext?.environment ?? 'unknown',
      },
      parsed.raw,
      async () => {
        const normalized = normalizeCommandBody(body);
        if (!normalized.ok) return normalized.response;

        // executeMachineCommand refuses it too; asked first so a tier-3 call is not sent to step-up for nothing
        const nonMember = nonMemberCommandRefusal(ctx.actor, siteId, normalized.type, normalized.payload);
        if (nonMember) return commandErrorToProblem(nonMember);

        if (normalized.type === 'mcp_tool_call') {
          const refusal = await toolCallRefusal(
            request,
            ctx,
            machineId,
            normalized.payload.tool_name as string,
            normalized.payload.tool_params ?? {},
          );
          if (refusal) return refusal;
        }

        try {
          const result = await executeMachineCommand(
            {
              siteId,
              machineId,
              actor: ctx.actor,
              auditActor: ctx.auth.keyContext
                ? `apiKey:${ctx.auth.keyContext.keyId}`
                : `user:${ctx.actor.userId}`,
              correlationId: ctx.correlationId,
            },
            {
              type: normalized.type,
              payload: normalized.payload,
              activeHoursOverride: normalized.activeHoursOverride,
            },
          );

          return applyAuthDeprecations(
            NextResponse.json(
              {
                ok: true,
                data: {
                  commandId: result.commandId,
                  status: 'pending',
                },
              },
              { status: 202 },
            ),
            ctx.scopeCheck,
          );
        } catch (err) {
          if (err instanceof ExecuteMachineCommandError) {
            return commandErrorToProblem(err);
          }
          throw err;
        }
      },
      { requireKey: true },
    );
  } catch (err) {
    return problemFromError(err, 'sites/[siteId]/machines/[machineId]/commands:POST');
  }
};

const sharedHandlerOptions = {
  siteIdParam: 'path' as const,
  // a person without a member row queues only the allowlisted types (executeMachineCommand)
  admitsNonMembers: true,
  targetKind: 'machine' as const,
  targetIdParam: 'machineId',
  apiKeyScope: {
    resource: 'machine' as const,
    idParam: 'machineId',
    permission: 'write' as const,
  },
};

// Mutating commands (reboot, process control, display topology).
const execHandler = authorizedSiteHandler<RouteParams>({
  capability: Capability.MACHINE_EXEC_COMMAND,
  ...sharedHandlerOptions,
})(coreHandler);

// MACHINE_VIEW only, so read-only members can use these. The api-key scope
// stays machine:write — only the user-role bar is lowered.
const viewHandler = authorizedSiteHandler<RouteParams>({
  capability: Capability.MACHINE_VIEW,
  ...sharedHandlerOptions,
})(coreHandler);

export async function POST(
  request: NextRequest,
  routeContext: { params: Promise<RouteParams> },
): Promise<NextResponse> {
  // One read of the body. Peeking at `type` on a clone and letting the handler
  // read the original again is two reads of one streamed body, which refused
  // every update in a 10-machine batch in production ("could not read request
  // body", 2026-11-26), as it did swoop sessions before. The bytes are read here
  // once and handed on in a fresh request. Anything not a view command,
  // unparseable or unknown included, routes to the stricter handler, which also
  // emits the right 400.
  let raw: string | null = null;
  try {
    raw = await request.text();
  } catch {
    // Unreadable here is unreadable there: let the handler report it.
  }
  let cmdType = '';
  if (raw !== null) {
    try {
      const peek = JSON.parse(raw) as { type?: unknown };
      if (typeof peek?.type === 'string') cmdType = peek.type.trim();
    } catch {
      // execHandler's coreHandler emits the proper validation error.
    }
  }
  const handler = VIEW_COMMAND_TYPES.has(cmdType) ? viewHandler : execHandler;
  if (raw === null) return handler(request, routeContext);
  const replay = new NextRequest(request.url, {
    method: request.method,
    headers: request.headers,
    body: raw,
  });
  return handler(replay, routeContext);
}
