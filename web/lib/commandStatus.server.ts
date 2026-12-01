/**
 * one queued command's state, merged from the machine's `pending` and
 * `completed` queue documents. the public poll route and the fleet's call
 * reader share this reading, so a command reads the same through both.
 *
 * progress markers (`running`, `downloading`, `installing`) live on the
 * `completed` doc as non-terminal and surface as `in_progress`; only a status
 * `isTerminalCommandStatus` accepts resolves the command. a finished
 * screenshot gets a fresh 1-hour signed read url in `result.screenshot_url` on
 * every read by a caller who may see the screen; the url itself is never persisted. a registry read's values whose
 * names look like secrets are left out, as hoot leaves them out.
 */
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import { isTerminalCommandStatus } from '@/lib/commandLifecycle';
import { withoutSecretRegistryValues } from '@/lib/hoot/launchChange';
import { isMachineScreenshotPath, issueScreenshotReadUrl } from '@/lib/screenshotStorage.server';

export const COMMAND_ID_RE = /^cmd_[A-Za-z0-9_-]{1,80}$/;

export type CommandStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface CommandStatusLookup {
  status: CommandStatus;
  /** the queue entry as last written. */
  data: Record<string, unknown>;
  /**
   * a completed command's result: the agent's sentence, or its object with a
   * signed `screenshot_url` and `expires_at` for a screenshot. absent when empty.
   */
  result?: Record<string, unknown> | string;
  /** a failed command's error, when the agent wrote one. */
  error?: string;
}

export async function lookupCommandStatus(
  db: Firestore,
  siteId: string,
  machineId: string,
  commandId: string,
  /** false for a caller who may not see the machine's screen: a screenshot then gets no signed url */
  options: { signScreenshot?: boolean } = {},
): Promise<CommandStatusLookup | null> {
  const commandsCol = db
    .collection('sites')
    .doc(siteId)
    .collection('machines')
    .doc(machineId)
    .collection('commands');

  // Read pending then completed, serially: order stays deterministic for tests
  // and for Firestore's per-collection read budget. The agent moves a command
  // pending → completed on terminal status and writes progress markers only to
  // the completed doc.
  const pendingSnap = await commandsCol.doc('pending').get();
  const completedSnap = await commandsCol.doc('completed').get();

  const lookup = resolveCommand(commandId, pendingSnap, completedSnap);
  if (!lookup) return null;

  const cmd = lookup.data;

  // Mint a fresh signed read url every poll — the doc stores only the storage
  // path, so urls always carry a current expiry.
  let result: Record<string, unknown> | string | undefined;
  if (lookup.status === 'completed' && typeof cmd.result === 'string') {
    // reboot, shutdown and cancel answer with a sentence, not an object; a tool
    // call answers with its json
    result = cmd.type === 'mcp_tool_call' ? withoutSecretValues(cmd.result) : cmd.result;
  } else if (lookup.status === 'completed') {
    const baseResult = (cmd.result && typeof cmd.result === 'object'
      ? (cmd.result as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    result = { ...baseResult };
    const storagePath =
      typeof cmd.screenshot_path === 'string'
        ? cmd.screenshot_path
        : typeof baseResult.screenshot_path === 'string'
          ? (baseResult.screenshot_path as string)
          : typeof baseResult.storage_path === 'string'
            ? (baseResult.storage_path as string)
            : typeof cmd.storage_path === 'string'
              ? cmd.storage_path
              : null;
    // the agent writes this path, so only this machine's own screenshots are signed
    if (options.signScreenshot !== false && isMachineScreenshotPath(storagePath, siteId, machineId)) {
      const signed = await issueScreenshotReadUrl(storagePath);
      if (signed) {
        result.screenshot_url = signed.url;
        result.expires_at = signed.expiresAt;
      }
    }
  }

  // a cancelled hoot tool carries its reason in `error`; everything else the
  // agent cancels carries it in `result`
  const errorVal =
    typeof cmd.error === 'string' ? cmd.error : cmd.status === 'cancelled' ? cmd.result : undefined;
  const error =
    lookup.status === 'failed' && typeof errorVal === 'string' && errorVal.length > 0
      ? errorVal
      : undefined;

  return {
    status: lookup.status,
    data: cmd,
    ...(result && (typeof result === 'string' || Object.keys(result).length > 0) ? { result } : {}),
    ...(error ? { error } : {}),
  };
}

/** the windows display module's struct-size check, which fails on any other platform's ABI. */
const WINDOWS_ONLY_DISPLAY_MODULE = /^[A-Z0-9_]+ size mismatch: expected \d+ bytes, got \d+\. CCD bindings rely on the Windows x64 ABI\.$/;

/**
 * an agent older than a tool answers `Unknown tool: <name>` as a completed call.
 * say what that is, so no caller reads it as the tool's own answer.
 *
 * an agent before 4.2.12 also has a `get_display_layout` of its own, whose
 * monitors carry no display ids to hand the other display tools. the completed
 * entry doesn't name its tool, so that answer is known by its shape: a display
 * profile (`monitors` beside a `signatureHash`) with no `platform`, which every
 * agent that has the tool as it is now sends. on macOS and Linux that older
 * tool fails importing the windows display module, and answers with that
 * module's struct-size check.
 */
export function olderAgentRefusal(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const answer = result as Record<string, unknown>;
  const tool = typeof answer.error === 'string' ? /^Unknown tool: ([a-z_]+)$/.exec(answer.error)?.[1] : undefined;
  if (tool) {
    return { error: 'agent_lacks_tool', message: `the owlette agent on this machine is older than ${tool}; update the agent to use it` };
  }
  if (Array.isArray(answer.monitors) && typeof answer.signatureHash === 'string' && !('platform' in answer)) {
    return {
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine answers get_display_layout without display ids; update the agent to use it',
    };
  }
  if (typeof answer.error === 'string' && WINDOWS_ONLY_DISPLAY_MODULE.test(answer.error)) {
    return {
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine is older than the display tools, which run only on windows for now',
    };
  }
  return result;
}

/**
 * a fielded agent lists a registry key's values, secrets included. the
 * completed entry doesn't name its tool, and `values` is only ever a registry
 * read's, so a tool call's json is read as one.
 */
function withoutSecretValues(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json;
  }
  const kept = olderAgentRefusal(withoutSecretRegistryValues('registry_operation', parsed));
  return kept === parsed ? json : JSON.stringify(kept);
}

/**
 * Resolve state from the two queue docs. `completed` wins over `pending`: the
 * agent writes completed and deletes pending, so a brief overlap is possible if
 * the dashboard polls mid-transition.
 */
function resolveCommand(
  commandId: string,
  pendingSnap: DocumentSnapshot,
  completedSnap: DocumentSnapshot,
): { status: CommandStatus; data: Record<string, unknown> } | null {
  const completedAll = (completedSnap.exists ? completedSnap.data() : null) as
    | Record<string, unknown>
    | null;
  const completedEntry = completedAll?.[commandId];
  if (completedEntry && typeof completedEntry === 'object') {
    const data = completedEntry as Record<string, unknown>;
    const rawStatus = data.status;
    // Non-terminal or unrecognized status means still executing — never report
    // completed with an empty result.
    if (!isTerminalCommandStatus(rawStatus)) {
      return { status: 'in_progress', data };
    }
    // Terminal. `cancelled` has no dedicated CommandStatus variant, so it maps
    // to `failed` — the agent's cancellation error then surfaces via `error`.
    const status: CommandStatus =
      rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled'
        ? 'failed'
        : 'completed';
    return { status, data };
  }

  const pendingAll = (pendingSnap.exists ? pendingSnap.data() : null) as
    | Record<string, unknown>
    | null;
  const pendingEntry = pendingAll?.[commandId];
  if (pendingEntry && typeof pendingEntry === 'object') {
    const data = pendingEntry as Record<string, unknown>;
    // Pending always means awaiting agent pickup; progress and terminal states
    // go to the completed doc, handled above.
    return { status: 'pending', data };
  }

  return null;
}
