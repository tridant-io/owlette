/**
 * Neutralise user-controlled text before it reaches a log sink.
 *
 * Log forging: machine names, process names, chat ids and nonces all arrive
 * from request bodies and agent registration, and they land inside `console.*`
 * template literals. A value containing a newline lets its author append
 * whatever they like as a fresh, well-formed-looking log line - which is how a
 * reader, an alerting rule, or an incident responder gets told a story that
 * never happened. C0/C1 control characters do the same to a terminal.
 *
 * Deliberately NOT a general-purpose escaper: it keeps text readable, because a
 * log nobody can read is its own kind of failure. Newlines become a visible
 * escaped token rather than vanishing, so a flattened value is obvious at a
 * glance instead of silently joining two lines.
 *
 * Dependency-free on purpose - the hoot turn runner is a hot path and should
 * not pull Sentry in just to flatten a string.
 */

/** C0 (U+0000-U+001F) and C1 (U+007F-U+009F) ranges - unwanted in a log line. */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Cap a single field so a pathological value cannot flood the log. */
export const MAX_LOG_FIELD_LENGTH = 512;

/**
 * Flatten `value` to a single-line, control-character-free string.
 *
 * Non-strings are stringified first so callers can pass ids, numbers, or an
 * unknown caught error without a cast at every site.
 */
export function sanitizeForLog(value: unknown): string {
  const raw = typeof value === 'string' ? value : String(value);

  // Order matters: escape newlines into a visible token FIRST. Stripping
  // control characters first would delete them and silently join two lines,
  // which is the exact forgery this is meant to prevent.
  const flattened = raw
    .replace(/\r\n/g, '\\n')
    .replace(/[\r\n]/g, '\\n')
    .replace(CONTROL_CHARS, '');

  return flattened.length > MAX_LOG_FIELD_LENGTH
    ? `${flattened.slice(0, MAX_LOG_FIELD_LENGTH)}...[truncated]`
    : flattened;
}

// in order: the json rule before the others, so none of them leaves part of the quoted input behind.
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  // v8 quotes the start of the text it could not parse, which is often a request body
  [/'[\s\S]', (?:\.\.\.)?"[\s\S]*"(?:\.\.\.)? is not valid JSON/g, '[input] is not valid JSON'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[jwt]'],
  [/\b(Bearer|Basic)\s+[^\s,;'"]+/gi, '$1 [redacted]'],
  [/\bowk_[\w-]+/g, '[redacted]'],
  // a header holds several values (cookies, a scheme and its credentials), so all of the rest goes
  [/\b(authorization|(?:set-)?cookie)(["']?\s*[:=]\s*)[^\r\n]*/gi, '$1$2[redacted]'],
  [
    /\b((?:x-api-|api[_-]?)key|(?:access|refresh|id)?[_-]?token|client[_-]?secret|secret|password)(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
    '$1$2[redacted]',
  ],
  // only from the start of a run, or a long run is rescanned from every character
  [/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/\b[0-9a-fA-F]{32,}\b/g, '[redacted]'],
];

// a slash ends a run, so a firestore path or a file path stays readable
const LONG_RUN = /[\w+=-]{32,}/g;
// mixed case with digits: refresh tokens, oauth codes, signatures
const isOpaque = (run: string) => /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run);

// the rules see no more than a log line can use, so a long message costs no more than a short one
const SCRUB_LIMIT = 4 * MAX_LOG_FIELD_LENGTH;

/**
 * Take out what an error message can carry that must never reach a log: tokens,
 * credentials, api keys, emails and quoted request input. Best effort, so a
 * caller still never logs a request, its headers or its body.
 */
export function scrubSecrets(text: string): string {
  // cut at a space, so no secret is left half there for the rules to miss
  const bounded =
    text.length > SCRUB_LIMIT ? `${text.slice(0, SCRUB_LIMIT).replace(/\S+$/, '')}...[truncated]` : text;
  return SECRETS.reduce((scrubbed, [pattern, replacement]) => scrubbed.replace(pattern, replacement), bounded).replace(
    LONG_RUN,
    (run) => (isOpaque(run) ? '[redacted]' : run),
  );
}

const STACK_FRAMES = 5;

/**
 * One log field for a caught error: its name and message, then its top stack
 * frames, scrubbed and flattened. Built from those fields alone, never from the
 * error object, whose own properties can hold a request or a response.
 */
export function describeErrorForLog(error: unknown): string {
  if (!(error instanceof Error)) return sanitizeForLog(scrubSecrets(String(error)));
  // the stack's first lines repeat the message, so only the frames are taken from it
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, STACK_FRAMES)
    .map((line) => line.trim());
  const summary = sanitizeForLog(scrubSecrets(`${error.name}: ${error.message}`));
  return frames.length > 0 ? `${summary} | ${sanitizeForLog(scrubSecrets(frames.join(' | ')))}` : summary;
}
