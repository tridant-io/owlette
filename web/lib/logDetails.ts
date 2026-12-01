/**
 * the logs page's details column, for the rows whose `details` is a line of
 * `key=value` fields for the agent's own reading: swoop's (`log_event` in
 * `agent/src/swoop_manager.py`). each becomes plain words, without the pid or
 * exit code; the session id moves to the expanded row. a row this cannot read
 * is null, and the page shows its details as they were written.
 */

import { failureCause } from '@/lib/swoop/machineFailure';

export interface LogDetailsView {
  /** what the details column says */
  summary: string;
  /** the swoop session the row is about */
  sid?: string;
  /** the machine's whole account of a failure, when `summary` says its cause instead */
  hostDetail?: string;
}

/**
 * the words for a swoop end or refusal reason: the agent's exit names and
 * refusals (`agent/src/swoop_spawn.py`), the streamer's own exit-0 reasons
 * (`PROTOCOL.md` §6) and the agent's kill reasons. a reason missing here is
 * said with its underscores as spaces.
 */
const SWOOP_REASON_WORDS = new Map<string, string>([
  ['idle', 'nobody watching'],
  ['kill', 'stopped'],
  // the kill command from the dashboard: `swoop_kill sid=<sid>` or `swoop_kill any`
  ['swoop_kill', 'stopped'],
  ['local_tray', 'stopped on the machine'],
  ['service_stop', 'agent stopped'],
  ['session_change', 'replaced by a new session'],
  ['session_cap', 'time limit reached'],
  ['signal_lost', 'lost the connection to the server'],
  ['error', 'streamer error'],
  ['no_encoder', 'no video encoder'],
  ['no_capture_source', 'could not capture the screen'],
  ['signaling_unreachable', 'could not reach the server'],
  ['version_mismatch', 'streamer version does not match the agent'],
  ['bundle_invalid', 'rejected the session the server sent'],
  ['internal_error', 'streamer internal error'],
  ['unknown', 'streamer exited unexpectedly'],
  ['backoff', 'waiting after a failed start'],
  ['spawn_rate_ceiling', 'too many starts in a short time'],
  ['not_installed', 'swoop is not installed'],
  ['install_unverified', 'the swoop install failed its integrity check'],
  ['no_console_session', 'nobody is signed in on the machine'],
  ['bundle_unavailable', 'could not fetch the session from the server'],
  ['spawn_failed', 'the streamer would not start'],
  ['desktop_not_running', 'the owlette desktop app is not running'],
]);

/** the streamer's failing exits, whose row says so when an older agent sent no detail with it. */
const EXIT_FAILURES: ReadonlySet<string> = new Set([
  'bundle_invalid',
  'version_mismatch',
  'no_capture_source',
  'no_encoder',
  'signaling_unreachable',
  'internal_error',
  'unknown',
]);

// a kill reason may hold spaces (`swoop_kill sid=…`), so ` exit=` is what ends it
const SESSION_END = /^sid=(\S+) reason=(.+?) exit=\S+(?: (.+))?$/;
const SESSION_START = /^sid=(\S+) pid=\S+$/;
const TOKEN_REFRESHED = /^sid=(\S+)$/;
const TOKEN_REFRESH_FAILED = /^sid=(\S+) error=(\S+)$/;
const SPAWN_REFUSED = /^reason=(\S+)(?: detail=(.+))?$/;
const SESSION_IGNORED = /^sid=(\S+) reason=served running=\S+$/;
const KILL_IGNORED = /^sid=(\S+) running=\S+$/;

function reasonWords(reason: string): string {
  const code = reason.split(' ')[0];
  return SWOOP_REASON_WORDS.get(code) ?? code.split('_').join(' ');
}

function sessionEnd(details: string): LogDetailsView | null {
  const match = SESSION_END.exec(details);
  if (!match) return null;
  const [, sid, reason, detail] = match;
  const ended = reason === 'normal' ? 'ended' : `ended: ${reasonWords(reason)}`;
  if (detail === undefined) {
    return { summary: EXIT_FAILURES.has(reason) ? `${ended} (no detail recorded)` : ended, sid };
  }
  const cause = failureCause(detail);
  return cause === null
    ? { summary: `${ended}: ${detail}`, sid }
    : { summary: `${ended}: ${cause.replace(/\.$/, '')}`, sid, hostDetail: detail };
}

/** plain words for a row's details, or null to show them as they were written. */
export function formatLogDetails(action: string, details: string): LogDetailsView | null {
  let match: RegExpExecArray | null;
  switch (action) {
    case 'swoop_session_end':
      return sessionEnd(details);
    case 'swoop_session_start':
      match = SESSION_START.exec(details);
      return match ? { summary: 'started', sid: match[1] } : null;
    case 'swoop_token_refreshed':
      match = TOKEN_REFRESHED.exec(details);
      return match ? { summary: 'session token refreshed', sid: match[1] } : null;
    case 'swoop_token_refresh_failed':
      match = TOKEN_REFRESH_FAILED.exec(details);
      return match ? { summary: `session token refresh failed (${match[2]})`, sid: match[1] } : null;
    case 'swoop_spawn_refused':
      match = SPAWN_REFUSED.exec(details);
      if (!match) return null;
      return {
        summary: `refused to start: ${reasonWords(match[1])}${match[2] !== undefined ? `: ${match[2]}` : ''}`,
      };
    case 'swoop_session_ignored':
      match = SESSION_IGNORED.exec(details);
      return match ? { summary: 'ignored: that session already ran', sid: match[1] } : null;
    case 'swoop_kill_ignored':
      match = KILL_IGNORED.exec(details);
      return match ? { summary: 'stop ignored: that session is no longer running', sid: match[1] } : null;
    default:
      return null;
  }
}
