/**
 * the reasons a machine ends a session with before it shows a picture, and
 * what the page says for each. the agent posts them as `session_ended` (a
 * refusal to spawn, or the streamer's exit reason) so the record carries
 * them; the viewer reads the record when its retry is due and stops on one
 * of these instead of asking again — asking every few seconds is what trips
 * the machine's spawn ceiling (elm-fort laptop, 2026-10-15: five
 * `no_capture_source` deaths, then `spawn_rate_ceiling`, shown as
 * "connecting" for as long as the tab was open).
 *
 * the keys are the agent's `REFUSAL_*` and `EXIT_REASONS` names in
 * `agent/src/swoop_spawn.py`. a name there that is missing here is recorded
 * as `host_exit` and retried as before: `desktop_not_running` and
 * `no_console_session` are left out on purpose, since the service relaunches
 * the desktop app on its own and someone signing in clears the other.
 */
export const MACHINE_FAILURE_COPY = {
  no_capture_source: "this machine can't capture its screen right now. its display may be asleep or off, or its screen-capture service did not answer.",
  no_encoder: "this machine has no video encoder swoop can use at its display's size.",
  spawn_failed: "this machine's agent could not start the swoop streamer.",
  spawn_rate_ceiling: 'this machine refused: too many swoop starts in a short time. it accepts another in about ten minutes.',
  bundle_unavailable: "this machine's agent could not fetch the session from the server.",
  not_installed: 'swoop is not installed on this machine.',
  install_unverified: "this machine's swoop install did not pass its integrity check.",
  version_mismatch: "this machine's swoop streamer does not match its agent version.",
  bundle_invalid: 'this machine rejected the session the server sent it.',
} as const;

export type SwoopMachineFailureReason = keyof typeof MACHINE_FAILURE_COPY;

export const MACHINE_FAILURE_REASONS = Object.keys(MACHINE_FAILURE_COPY) as readonly SwoopMachineFailureReason[];

/**
 * a streamer that died at start may have hit a bad moment — a display that
 * was asleep, an encoder busy elsewhere — so these stop the ladder only on
 * the second in a row. every other reason is the agent's own refusal and
 * stops it at once.
 */
const STOPS_ON_REPEAT: ReadonlySet<SwoopMachineFailureReason> = new Set<SwoopMachineFailureReason>([
  'no_capture_source',
  'no_encoder',
  'spawn_failed',
]);

// Windows can list a display that disappears when the streamer opens or
// rebuilds capture. Only an explicit missing output rules out a transient
// capture error. A named output can be one of several displays.
function missingDisplay(detail?: string | null): string | null {
  if (!detail) return null;
  const capture = detailClauses(detail).find((clause) => clause.rung === 'capture')?.text;
  if (capture === 'no attached output to duplicate') return 'no active display detected on this machine.';
  if (capture && /^(?:could not duplicate .+|capture of .+ failed): no attached output named \S+/.test(capture)) {
    return "swoop can't find the selected display.";
  }
  return null;
}

/** the sentence for a recorded end reason, or null when it is not a machine failure. */
export function machineFailureCopy(reason: unknown, detail?: string | null): string | null {
  if (reason === 'no_capture_source') return missingDisplay(detail) ?? MACHINE_FAILURE_COPY.no_capture_source;
  return typeof reason === 'string' && Object.hasOwn(MACHINE_FAILURE_COPY, reason)
    ? MACHINE_FAILURE_COPY[reason as SwoopMachineFailureReason]
    : null;
}

/** whether `reason` ends the ladder, given the reason the session before it ended with. */
export function machineFailureStops(reason: string, previous: string | null, detail?: string | null): boolean {
  if (reason === 'no_capture_source' && missingDisplay(detail)) return true;
  if (machineFailureCopy(reason) === null) return false;
  return !STOPS_ON_REPEAT.has(reason as SwoopMachineFailureReason) || previous === reason;
}

/**
 * the machine's own account of a failure (`endDetail` on the record): clauses
 * joined by `; `, each `<rung>: <what went wrong>` for an encoder or stage it
 * tried, plus one `display <name> <w>x<h>[@<hz>][ on <adapter>][, driver <ver>]`.
 * the host may cut it short with a trailing `…`.
 */
const DETAIL_RUNGS: ReadonlySet<string> = new Set([
  'nvenc',
  'mf-hw',
  'mf-sw',
  'videotoolbox',
  'scaler',
  'encoder',
  'capture',
  'signaling',
  'error',
]);

interface DetailClause {
  /** a rung from `DETAIL_RUNGS`, or `display` */
  rung: string;
  text: string;
}

function detailClauses(detail: string): DetailClause[] {
  const clauses: DetailClause[] = [];
  for (const part of detail.split('; ')) {
    // the first `: ` only: an error's own text has colons in it
    const colon = part.indexOf(': ');
    const rung = colon > 0 ? part.slice(0, colon) : '';
    if (DETAIL_RUNGS.has(rung)) {
      clauses.push({ rung, text: part.slice(colon + 2) });
    } else if (part.startsWith('display ')) {
      clauses.push({ rung: 'display', text: part.slice('display '.length) });
    } else if (clauses.length > 0) {
      // an error's own text may hold a `; ` too (`… 1280x720 here; asked for 5120x1440`)
      clauses[clauses.length - 1].text += `; ${part}`;
    }
  }
  return clauses;
}

const DISPLAY_ADAPTER = / on (.+?)(?:, driver (.+))?$/;
const NVENC_DRIVER_TOO_OLD = /^driver too old \(.*\bneeds [^:]*: driver (\d+(?:\.\d+)*) or newer\)/;
// nvenc opens its session on the first frame, so a busy encoder usually arrives as `first frame failed: …`
const NVENC_BUSY = /^(?:first frame failed: )?another encode session holds the encoder\b/;
const DRIVER_VERSION = /^\d+(?:\.\d+)+$/;

/** the display's driver, only when it is an nvidia adapter's and was not cut short. */
function nvidiaDriver(clauses: readonly DetailClause[]): string | null {
  const display = clauses.find((clause) => clause.rung === 'display');
  const match = display ? DISPLAY_ADAPTER.exec(display.text) : null;
  if (!match || !/nvidia/i.test(match[1]) || match[2] === undefined) return null;
  return DRIVER_VERSION.test(match[2]) ? match[2] : null;
}

/**
 * the cause of a machine failure in plain words, when the machine's detail
 * names one this page can say plainly; null otherwise, and the page shows the
 * detail as the machine said it. it never claims a cause the detail does not name.
 */
export function failureCause(detail: unknown): string | null {
  if (typeof detail !== 'string') return null;
  if (missingDisplay(detail)) return 'connect or wake a monitor, or plug in a display emulator, then try again.';
  const clauses = detailClauses(detail);
  const nvenc = clauses.find((clause) => clause.rung === 'nvenc');
  if (!nvenc) return null;

  const tooOld = NVENC_DRIVER_TOO_OLD.exec(nvenc.text);
  if (tooOld) {
    const driver = nvidiaDriver(clauses);
    return driver
      ? `nvidia driver ${driver} is too old for swoop's encoder; it needs ${tooOld[1]} or newer.`
      : `this machine's nvidia driver is too old for swoop's encoder; it needs ${tooOld[1]} or newer.`;
  }
  // a fallback that failed for a reason of its own is part of the story, so busy alone is not the cause.
  // `encoder` is the chain running out, not another rung's failure.
  const rungs = clauses.filter((clause) => clause.rung !== 'display' && clause.rung !== 'encoder');
  if (rungs.length === 1 && NVENC_BUSY.test(nvenc.text)) return 'another program is using the nvidia encoder.';
  return null;
}
