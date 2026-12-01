/**
 * the display routes' one action: run a display tool on a machine and wait for
 * its answer. it queues the same tool call hoot does, so the routes and the
 * tools cannot answer differently; unlike hoot's, it needs `owlette.control`
 * and runs with hoot switched off on the machine.
 */
import { getAdminDb } from '@/lib/firebase-admin';
import { lookupCommandStatus } from '@/lib/commandStatus.server';
import logger from '@/lib/logger';
import {
  executeMachineCommand,
  type ExecuteMachineCommandContext,
} from './executeMachineCommand.server';

export type DisplayTool = 'get_display_layout' | 'get_display_modes' | 'set_display_modes';

export type DisplayToolOutcome =
  /** the machine answered: `result` is the tool's own answer. */
  | { status: 'answered'; commandId: string; result: Record<string, unknown> }
  /** the machine answered that it would not, or could not. `refusal` is its answer, `error` and `message` included. */
  | { status: 'refused'; commandId: string; refusal: Record<string, unknown> }
  /** no answer inside the wait. the command is still queued or running; poll it. */
  | { status: 'pending'; commandId: string };

/** how long a route waits for the machine before handing back the command id to poll. */
export const DISPLAY_TOOL_WAIT_MS = 45_000;
const POLL_MS = 1_000;

/** a tool answers with a json object. anything else is not an answer a caller can use. */
function answerOf(result: unknown): Record<string, unknown> {
  let parsed = result;
  if (typeof result === 'string') {
    try {
      parsed = JSON.parse(result);
    } catch {
      parsed = null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : { error: 'display_tool_failed', message: 'the machine answered with something that is not a display answer' };
}

export async function runDisplayTool(
  ctx: ExecuteMachineCommandContext,
  tool: DisplayTool,
  toolParams: Record<string, unknown>,
  options: { endpoint: string; method: string; waitMs?: number; pollMs?: number; db?: ReturnType<typeof getAdminDb> },
): Promise<DisplayToolOutcome> {
  const db = options.db ?? getAdminDb();
  const { commandId } = await executeMachineCommand(
    ctx,
    {
      type: 'mcp_tool_call',
      payload: { tool_name: tool, tool_params: toolParams },
      auditAttributes: { endpoint: options.endpoint, method: options.method },
    },
    { db, displayRoute: true },
  );

  const deadline = Date.now() + (options.waitMs ?? DISPLAY_TOOL_WAIT_MS);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? POLL_MS));
    let lookup;
    try {
      lookup = await lookupCommandStatus(db, ctx.siteId, ctx.machineId, commandId);
    } catch (error) {
      // the command is queued: a read that failed must not cost the caller its id
      logger.warn(`display tool ${tool}: reading ${commandId} failed, still waiting: ${String(error)}`, {
        context: 'actions/displayTools',
      });
      continue;
    }
    if (lookup?.status === 'failed') {
      return {
        status: 'refused',
        commandId,
        refusal: { error: 'display_tool_failed', message: lookup.error ?? 'the machine could not run the command' },
      };
    }
    if (lookup?.status === 'completed') {
      const answer = answerOf(lookup.result);
      return typeof answer.error === 'string'
        ? { status: 'refused', commandId, refusal: answer }
        : { status: 'answered', commandId, result: answer };
    }
  }
  return { status: 'pending', commandId };
}
