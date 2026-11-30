/**
 * Action core: queue a remote command on a machine. Shared by the public route
 * and server-side callers (hoot tool dispatch via `invokeAsSystem`, jobs).
 *
 * Owns allowlist enforcement, the plan gate, the offline check, the machine's hoot
 * switch, the published-installer check, the command-id mint, the
 * `stampCommand` lifecycle write and the audit emission. Auth, capability,
 * rate-limit and idempotency belong to the wrapper — this ASSUMES it runs
 * inside an `authorizedSiteHandler` / `invokeAsSystem` frame with the actor's
 * right to the site/machine already established.
 *
 * The allowlist is deliberately narrow: everything outside it 400s with
 * `unsupported_command_type` so api-key callers can't spawn arbitrary commands.
 */

import { getAdminDb } from '@/lib/firebase-admin';
import { stampCommand } from '@/lib/commandLifecycle';
import { emitMutation } from '@/lib/auditLogClient';
import { hasActiveHoursGuard, HELD_RESTART_UNSUPPORTED_REASON, OVERRIDE_REASON_MAX } from '@/lib/activeHours';
import { isSiteMember, MEMBERS_ONLY_CHANGE, type Actor } from '@/lib/capabilities';
import { callTier } from '@/lib/hoot/launchChange';
import { keyedHash, toolCallHash } from '@/lib/hoot/launchAudit.server';
import { isPublishedInstaller } from '@/lib/latestInstaller.server';
import { machineOnlineState } from '@/lib/machineOnline';
import { PLAN_REQUIRED_DETAIL, requireEntitlement, type PlanFlag } from '@/lib/plan.server';
import { toolTierOf } from '@/lib/mcp-tools';
import { SCREENS_MEMBERS_ONLY } from '@/lib/screenshotStorage.server';
import { toolParamRefusal } from '@/lib/toolParamValidation';
import { FieldValue } from 'firebase-admin/firestore';

/**
 * Command types this action will queue. Names must match the agent handlers in
 * `agent/src/owlette_service.py` exactly.
 */
export const ALLOWED_COMMAND_TYPES: ReadonlySet<string> = new Set<string>([
  'reboot_machine',
  'shutdown_machine',
  'cancel_reboot',
  'dismiss_reboot_pending',
  'capture_screenshot',
  'restart_process',
  'start_process',
  'stop_process',
  'kill_process',
  'set_launch_mode',
  'apply_display_topology',
  'ack_display_topology',
  'enumerate_display_modes',
  'test_display_apply',
  'mcp_tool_call',
  'cancel_mcp_tool',
  'update_owlette',
]);

/**
 * queued only by a route that passes `dashboardOnly`, never through the allowlist
 * above: that one also serves api keys, talon outputs and the like, and these
 * tell a caller what is on a machine's disk.
 */
const DASHBOARD_ONLY_COMMAND_TYPES: ReadonlySet<string> = new Set<string>(['check_path']);

// the types every plan may queue: every plan keeps updating, and anything
// already running can always be stopped.
// dismissing a pending reboot also resets the relaunch counters crash-restart needs.
const PLAN_FREE_COMMAND_TYPES: ReadonlySet<string> = new Set<string>([
  'update_owlette',
  'cancel_reboot',
  'dismiss_reboot_pending',
  'cancel_mcp_tool',
]);

/**
 * what a person without a member row on the site (a superadmin) may queue on its
 * machines: keep the agent current, start, stop, restart or kill a configured
 * process (the agent acts only on one its config names), reboot or stop a reboot,
 * and run or stop a tool call that only reads, the tier hoot gives them (adr 0021).
 */
const NON_MEMBER_COMMAND_TYPES: ReadonlySet<string> = new Set<string>([
  'update_owlette',
  'reboot_machine',
  'cancel_reboot',
  'dismiss_reboot_pending',
  'restart_process',
  'start_process',
  'stop_process',
  'kill_process',
  'mcp_tool_call',
  'cancel_mcp_tool',
]);

/**
 * why a person without a member row on the site may not queue this command, or
 * null when they may or are a member. a system or machine actor answers to its
 * own grant, never to a member row.
 */
export function nonMemberCommandRefusal(
  actor: Actor,
  siteId: string,
  cmdType: string,
  payload: Record<string, unknown>,
): ExecuteMachineCommandError | null {
  if (actor.type !== 'user' || isSiteMember(actor, siteId)) return null;
  const toolName = cmdType === 'mcp_tool_call' ? String(payload.tool_name) : null;
  if (cmdType === 'capture_screenshot' || toolName === 'capture_screenshot') {
    return new ExecuteMachineCommandError(403, 'members_only', SCREENS_MEMBERS_ONLY);
  }
  // a launch change is tier 3 whatever its tool's tier, as everywhere
  const allowed =
    NON_MEMBER_COMMAND_TYPES.has(cmdType) &&
    (toolName === null || callTier(toolName, payload.tool_params ?? {}, toolTierOf(toolName)) === 1);
  return allowed ? null : new ExecuteMachineCommandError(403, 'members_only', MEMBERS_ONLY_CHANGE);
}

/** the plan key a gated type needs: a tool call is hoot's, every other type is control. */
function commandPlanKey(cmdType: string): PlanFlag {
  return cmdType === 'mcp_tool_call' ? 'owlette.hoot' : 'owlette.control';
}

export interface ExecuteMachineCommandInput {
  /** Command type — must be in `ALLOWED_COMMAND_TYPES`. */
  type: string;
  /**
   * Per-type fields, merged into the command envelope as-is — the caller owns
   * validation, this does NOT re-validate. Reserved keys (see
   * `RESERVED_PAYLOAD_KEYS`) are overwritten with canonical values.
   */
  payload: Record<string, unknown>;
  /**
   * a person's approval to act inside the machine's active hours, written onto
   * the envelope as `activeHoursOverride: { reason, approvedBy: ctx.auditActor }`;
   * refused for any actor but `user:` and `apiKey:`, so `system:` and a granted
   * machine's `machine:` never carry one (ADR 0013, ADR 0017).
   */
  activeHoursOverride?: { reason: string };
  /** added to the `machine_command_dispatched` audit row. */
  auditAttributes?: Record<string, unknown>;
}

export interface ExecuteMachineCommandResult {
  commandId: string;
}

export interface ExecuteMachineCommandContext {
  siteId: string;
  /** Target machine within `siteId`. */
  machineId: string;
  /** Acting principal: a person without a member row on the site queues only `nonMemberCommandRefusal`'s allowlist. */
  actor: Actor;
  /** Audit-actor descriptor: `user:<uid>`, `apiKey:<keyId>`, `system:<name>` or `machine:<machineId>`. */
  auditActor: string;
  /**
   * Stamped into the envelope so the agent write-back correlates with the
   * originating audit row.
   */
  correlationId?: string;
}

export class ExecuteMachineCommandError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  /** set on a `plan_required` refusal: the plan key it lacks. */
  readonly entitlement?: PlanFlag;
  constructor(status: number, code: string, detail: string, entitlement?: PlanFlag) {
    super(detail);
    this.name = 'ExecuteMachineCommandError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.entitlement = entitlement;
  }
}

/**
 * the agent honours an active-hours override only as the server set it, from a
 * typed option, so every param bag that becomes a command (a client body, a
 * model's tool input) drops these names first.
 */
export const ACTIVE_HOURS_OVERRIDE_KEYS: readonly string[] = [
  'activeHoursOverride',
  'active_hours_override',
  'override_active_hours',
  'override_reason',
];

const ACTIVE_HOURS_OVERRIDE_KEY_SET: ReadonlySet<string> = new Set<string>(ACTIVE_HOURS_OVERRIDE_KEYS);

export function stripActiveHoursOverride(params: Record<string, unknown>): Record<string, unknown> {
  return omitKeys(params, ACTIVE_HOURS_OVERRIDE_KEY_SET);
}

/** the envelope field the agent honours, set only by the server. */
export interface ActiveHoursOverride {
  reason: string;
  /** the approving actor, `user:<uid>` or `apiKey:<keyId>`. */
  approvedBy: string;
}

export type ParsedActiveHoursOverride =
  | { ok: true; override?: { reason: string } }
  | { ok: false; error: string };

/**
 * parse a caller's `active_hours_override` field: exactly `{ reason }`, the
 * reason trimmed to 1-500 characters. undefined or null means no override.
 */
export function parseActiveHoursOverride(value: unknown): ParsedActiveHoursOverride {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'must be an object { reason }' };
  }
  const unknownKeys = Object.keys(value).filter((key) => key !== 'reason');
  if (unknownKeys.length > 0) {
    return { ok: false, error: `unknown field(s): ${unknownKeys.join(', ')}` };
  }
  const reason = (value as { reason?: unknown }).reason;
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, error: 'reason is required and must be a non-empty string' };
  }
  if (trimmed.length > OVERRIDE_REASON_MAX) {
    return { ok: false, error: `reason must be at most ${OVERRIDE_REASON_MAX} characters` };
  }
  return { ok: true, override: { reason: trimmed } };
}

export type ResolvedActiveHoursOverride =
  | { ok: true; override?: ActiveHoursOverride }
  | { ok: false; code: 'validation_failed' | 'active_hours_override_not_allowed'; error: string };

/**
 * a caller's `active_hours_override` as the envelope value, `approvedBy` the
 * actor. only a person approves one: a dashboard user or an api key's owner,
 * never `system:` or `machine:`. undefined or null means no override.
 */
export function resolveActiveHoursOverride(value: unknown, actor: string): ResolvedActiveHoursOverride {
  const parsed = parseActiveHoursOverride(value);
  if (!parsed.ok) return { ok: false, code: 'validation_failed', error: parsed.error };
  if (!parsed.override) return { ok: true };
  if (!/^(user|apiKey):./.test(actor)) {
    return {
      ok: false,
      code: 'active_hours_override_not_allowed',
      error: 'an active-hours override needs a person: only user: and apiKey: actors may carry one',
    };
  }
  return { ok: true, override: { ...parsed.override, approvedBy: actor } };
}

/** Dropped from `input.payload` so a caller can't spoof queuedBy/status/lifecycle or an override. */
const RESERVED_PAYLOAD_KEYS: ReadonlySet<string> = new Set<string>([
  'type',
  'status',
  'timestamp',
  'siteId',
  'machineId',
  'queuedBy',
  'createdAt',
  'expiresAt',
  'auditCorrelationId',
  ...ACTIVE_HOURS_OVERRIDE_KEYS,
]);

function omitKeys(params: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (keys.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function stripReservedKeys(payload: Record<string, unknown>): Record<string, unknown> {
  const out = omitKeys(payload, RESERVED_PAYLOAD_KEYS);
  // mcp_tool_call nests the caller's tool input one level down.
  const toolParams = out.tool_params;
  if (toolParams !== null && typeof toolParams === 'object' && !Array.isArray(toolParams)) {
    out.tool_params = stripActiveHoursOverride(toolParams as Record<string, unknown>);
  }
  return out;
}

/**
 * what a tool call adds to its audit row: which tool, its parameter names, and a keyed hash
 * of the call, never the values, the same fields hoot's own rows carry.
 * the parameter check has already refused any name no tool has, so the name is short and known.
 */
function toolCallAuditAttributes(payload: Record<string, unknown>): Record<string, unknown> {
  const toolName = String(payload.tool_name);
  const toolParams = (payload.tool_params ?? {}) as Record<string, unknown>;
  return {
    toolName,
    paramNames: Object.keys(toolParams),
    paramsHash: keyedHash(toolCallHash(toolName, toolParams)),
  };
}

export interface ExecuteMachineCommandOptions {
  /** Injected Firestore for tests; production omits it. */
  db?: ReturnType<typeof getAdminDb>;
  /** Override the wall-clock `now`, which mints the command id and ages the heartbeat for the online check. */
  now?: () => number;
  /** the caller is a session-only dashboard route, and may queue `DASHBOARD_ONLY_COMMAND_TYPES`. */
  dashboardOnly?: boolean;
  /**
   * the caller is one of the display routes, queueing one of `DISPLAY_ROUTE_TOOLS`
   * as its own, not as hoot: the call needs `owlette.control` rather than
   * `owlette.hoot`, and runs with hoot switched off on the machine.
   */
  displayRoute?: boolean;
}

/** the tools the display routes may queue without hoot. */
const DISPLAY_ROUTE_TOOLS: ReadonlySet<string> = new Set<string>([
  'get_display_layout',
  'get_display_modes',
  'set_display_modes',
]);

export async function executeMachineCommand(
  ctx: ExecuteMachineCommandContext,
  input: ExecuteMachineCommandInput,
  options: ExecuteMachineCommandOptions = {},
): Promise<ExecuteMachineCommandResult> {
  // ── input validation ────────────────────────────────────────────────────
  if (typeof ctx.siteId !== 'string' || ctx.siteId.length === 0) {
    throw new ExecuteMachineCommandError(
      400,
      'validation_failed',
      'ctx.siteId is required',
    );
  }
  if (typeof ctx.machineId !== 'string' || ctx.machineId.length === 0) {
    throw new ExecuteMachineCommandError(
      400,
      'validation_failed',
      'ctx.machineId is required',
    );
  }
  if (typeof input.type !== 'string' || input.type.trim().length === 0) {
    throw new ExecuteMachineCommandError(
      400,
      'validation_failed',
      'field `type` is required and must be a non-empty string',
    );
  }
  const cmdType = input.type.trim();
  if (
    !ALLOWED_COMMAND_TYPES.has(cmdType) &&
    !(options.dashboardOnly && DASHBOARD_ONLY_COMMAND_TYPES.has(cmdType))
  ) {
    throw new ExecuteMachineCommandError(
      400,
      'unsupported_command_type',
      `command type '${cmdType}' is not accepted on this endpoint. ` +
        `allowed types: ${[...ALLOWED_COMMAND_TYPES].sort().join(', ')}`,
    );
  }
  if (input.payload === null || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
    throw new ExecuteMachineCommandError(
      400,
      'validation_failed',
      'field `payload` must be an object',
    );
  }
  const ownedByDisplayRoute =
    options.displayRoute === true &&
    cmdType === 'mcp_tool_call' &&
    DISPLAY_ROUTE_TOOLS.has(String(input.payload.tool_name));
  const nonMember = nonMemberCommandRefusal(ctx.actor, ctx.siteId, cmdType, input.payload);
  if (nonMember) throw nonMember;
  const resolvedOverride = resolveActiveHoursOverride(input.activeHoursOverride, ctx.auditActor);
  if (!resolvedOverride.ok) {
    throw new ExecuteMachineCommandError(
      400,
      resolvedOverride.code,
      `activeHoursOverride: ${resolvedOverride.error}`,
    );
  }
  const activeHoursOverride = resolvedOverride.override;
  if (!PLAN_FREE_COMMAND_TYPES.has(cmdType)) {
    const planKey = ownedByDisplayRoute ? 'owlette.control' : commandPlanKey(cmdType);
    if (await requireEntitlement(ctx.siteId, planKey)) {
      throw new ExecuteMachineCommandError(402, 'plan_required', PLAN_REQUIRED_DETAIL[planKey], planKey);
    }
  }

  const safePayload = stripReservedKeys(input.payload);
  if (cmdType === 'mcp_tool_call') {
    const refusal = toolParamRefusal(String(safePayload.tool_name), safePayload.tool_params ?? {});
    if (refusal) throw new ExecuteMachineCommandError(400, 'tool_params_invalid', refusal);
  }
  const { siteId, machineId } = ctx;
  const now = options.now ? options.now() : Date.now();

  // ── machine offline check ───────────────────────────────────────────────
  const db = options.db ?? getAdminDb();
  const machineRef = db
    .collection('sites')
    .doc(siteId)
    .collection('machines')
    .doc(machineId);
  const machineSnap = await machineRef.get();
  if (!machineSnap.exists) {
    throw new ExecuteMachineCommandError(
      404,
      'not_found',
      `machine ${machineId} not found on site ${siteId}`,
    );
  }
  const machineData = machineSnap.data() ?? {};
  // the dashboard's reading: a flag stuck true over a dead agent, or an asleep machine, is not online
  if (machineOnlineState(machineData, Math.floor(now / 1000)) !== 'online') {
    throw new ExecuteMachineCommandError(
      409,
      'machine_offline',
      `machine ${machineId} is currently offline; commands cannot be queued ` +
        `until it reconnects`,
    );
  }
  if (cmdType === 'reboot_machine' && safePayload.when === 'after_active_hours' && !hasActiveHoursGuard(machineData)) {
    throw new ExecuteMachineCommandError(409, 'held_restart_unsupported', HELD_RESTART_UNSUPPORTED_REASON);
  }
  if (cmdType === 'mcp_tool_call' && !ownedByDisplayRoute && machineData.cortexEnabled === false) {
    throw new ExecuteMachineCommandError(
      423,
      'hoot_disabled',
      `hoot is switched off on machine ${machineId}, so its tools can't run there`,
    );
  }
  if (
    cmdType === 'update_owlette' &&
    !(await isPublishedInstaller(db, {
      url: safePayload.installer_url,
      checksum: safePayload.checksum_sha256,
      version: safePayload.target_version,
    }))
  ) {
    throw new ExecuteMachineCommandError(
      403,
      'installer_not_published',
      'update_owlette takes only a published installer: installer_url and checksum_sha256 must match a file of target_version, or of the latest version when none is named',
    );
  }
  // ahead of the write: a command that can't be audited is never queued
  const toolCallAudit = cmdType === 'mcp_tool_call' ? toolCallAuditAttributes(safePayload) : {};

  // ── write command to pending queue ──────────────────────────────────────
  const commandId = `cmd_${now.toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;

  const pendingRef = db
    .collection('sites')
    .doc(siteId)
    .collection('machines')
    .doc(machineId)
    .collection('commands')
    .doc('pending');

  const stamped = stampCommand(
    {
      type: cmdType,
      ...safePayload,
      ...(activeHoursOverride ? { activeHoursOverride } : {}),
      siteId,
      machineId,
      timestamp: FieldValue.serverTimestamp(),
      status: 'pending',
      queuedBy: ctx.auditActor,
    },
    { auditCorrelationId: ctx.correlationId, now: () => now },
  );

  await pendingRef.set({ [commandId]: stamped }, { merge: true });

  emitMutation({
    kind: 'machine_command_dispatched',
    siteId,
    actor: ctx.auditActor,
    targetId: commandId,
    attributes: {
      commandType: cmdType,
      endpoint: `/api/sites/${siteId}/machines/${machineId}/commands`,
      method: 'POST',
      machineId,
      ...(activeHoursOverride
        ? { activeHoursOverride: true, activeHoursOverrideReason: activeHoursOverride.reason }
        : {}),
      ...toolCallAudit,
      ...input.auditAttributes,
    },
  });

  return { commandId };
}
