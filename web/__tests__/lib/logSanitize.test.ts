/**
 * Guard for log forging.
 *
 * Machine names, process names, chat ids and nonces reach `console.*` template
 * literals from request bodies and agent registration. A newline in any of them
 * lets its author append a fresh, well-formed-looking log line — the reason
 * CodeQL flags `js/log-injection` across the hoot routes.
 */

import { MAX_LOG_FIELD_LENGTH, sanitizeForLog, scrubSecrets } from '@/lib/logSanitize';

describe('scrubSecrets', () => {
  it('keeps what says where an error happened', () => {
    const text =
      'No document to update: projects/p/databases/(default)/documents/sites/site-A/machines/TD-WALL-01 ' +
      'at handler (/app/web/.next/server/app/api/agent/auth/device-code/authorize/route.js:1:2345)';
    expect(scrubSecrets(text)).toBe(text);
  });

  it.each([
    ['a token in a query', 'GET /x?token=s3cr3tValue&site=a', 'GET /x?token=[redacted]&site=a'],
    ['a json credential', '{"refresh_token":"1//0gAbc"}', '{"refresh_token":"[redacted]"}'],
    ['a cookie header', 'cookie: __session=abc123', 'cookie: [redacted]'],
    ['every cookie in a header', 'cookie: a=1; sid=hunter2value', 'cookie: [redacted]'],
    ['an authorization header of any scheme', 'Authorization: Token abc123', 'Authorization: [redacted]'],
    ['an x-api-key header', 'x-api-key: owk_abc', 'x-api-key: [redacted]'],
    ['a long hex secret', `key ${'a1b2c3d4'.repeat(8)} refused`, 'key [redacted] refused'],
  ])('takes out %s', (_label, text, scrubbed) => {
    expect(scrubSecrets(text)).toBe(scrubbed);
  });

  // it runs on a request's error path, so a long message must not hold the request up
  it.each([
    ['a long run with digits', 'a1'.repeat(100_000)],
    ['a long run of one letter', 'x'.repeat(100_000)],
    ['a long run with no domain', `${'a'.repeat(100_000)}@`],
  ])('scrubs %s at once, and keeps only the start', (_label, text) => {
    const started = Date.now();
    const scrubbed = scrubSecrets(text);
    expect(Date.now() - started).toBeLessThan(500);
    expect(scrubbed.length).toBeLessThan(4 * MAX_LOG_FIELD_LENGTH + 20);
  });

  it('cuts a long message at a space, so no secret is left half there', () => {
    const scrubbed = scrubSecrets(`${'word '.repeat(407)}AMf-vBxZ3k9Qp2LmN8rT5wY1aH6sD4fG7jK0cV2bN5mX8qW3eR6tY9uI1oP4aS7dF0gH3jK6l`);
    expect(scrubbed).not.toContain('AMf');
    expect(scrubbed.endsWith('...[truncated]')).toBe(true);
  });
});

describe('sanitizeForLog', () => {
  it('defuses a forged log line', () => {
    const forged = 'ok\n2026-01-01 [INFO] admin granted superadmin';
    const out = sanitizeForLog(forged);

    expect(out).not.toContain('\n');
    // Flattened, not deleted: the injected text must stay visible so a reader
    // can see what was attempted rather than it silently joining the line.
    expect(out).toBe('ok\\n2026-01-01 [INFO] admin granted superadmin');
  });

  it('flattens CR, LF and CRLF alike', () => {
    expect(sanitizeForLog('a\rb')).toBe('a\\nb');
    expect(sanitizeForLog('a\nb')).toBe('a\\nb');
    expect(sanitizeForLog('a\r\nb')).toBe('a\\nb');
  });

  it('strips C0 and C1 control characters', () => {
    expect(sanitizeForLog('a\u0000b')).toBe('ab');
    expect(sanitizeForLog('a\u007Fb')).toBe('ab');
    // ESC would otherwise let a value emit terminal escape sequences.
    expect(sanitizeForLog('a\u001B[31mred')).toBe('a[31mred');
  });

  it('leaves ordinary text untouched', () => {
    expect(sanitizeForLog('TD-WALL-01 / TouchDesigner.exe')).toBe(
      'TD-WALL-01 / TouchDesigner.exe',
    );
  });

  it('caps a pathological value so it cannot flood the log', () => {
    const out = sanitizeForLog('x'.repeat(MAX_LOG_FIELD_LENGTH + 400));
    expect(out.startsWith('x'.repeat(MAX_LOG_FIELD_LENGTH))).toBe(true);
    expect(out.endsWith('...[truncated]')).toBe(true);
    expect(out.length).toBe(MAX_LOG_FIELD_LENGTH + '...[truncated]'.length);
  });

  it('does not truncate a value at the limit', () => {
    const exact = 'y'.repeat(MAX_LOG_FIELD_LENGTH);
    expect(sanitizeForLog(exact)).toBe(exact);
  });

  it('stringifies non-strings so call sites need no cast', () => {
    expect(sanitizeForLog(42)).toBe('42');
    expect(sanitizeForLog(undefined)).toBe('undefined');
    expect(sanitizeForLog(new Error('boom\nforged'))).toBe('Error: boom\\nforged');
  });
});
