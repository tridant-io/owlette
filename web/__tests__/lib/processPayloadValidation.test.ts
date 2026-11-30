/** @jest-environment node */

import {
  validateCreateProcessFields,
  validateScheduleBlocks,
  validateUpdateProcessFields,
} from '@/lib/processPayloadValidation';

// the agent hands both fields to float() at every launch. versions in the field
// raise on anything it refuses, which ends their main loop, so none is stored.
describe.each([
  ['time_delay', '0'],
  ['time_to_init', '10'],
] as const)('%s', (field, fallback) => {
  const created = (typed: string) =>
    validateCreateProcessFields({ name: 'app', exe_path: 'C:\\app.exe', [field]: typed });

  it.each(['', '   '])('stores the default for a cleared field (%p)', (typed) => {
    expect(validateUpdateProcessFields({ [field]: typed })).toEqual({
      ok: true,
      value: { [field]: fallback },
    });
    const create = created(typed);
    expect(create.ok && create.value[field]).toBe(fallback);
  });

  it.each([
    ['0', '0'],
    ['2.5', '2.5'],
    [' 30 ', '30'],
    ['.5', '.5'],
  ])('keeps %p as %p', (typed, stored) => {
    expect(validateUpdateProcessFields({ [field]: typed })).toEqual({
      ok: true,
      value: { [field]: stored },
    });
    const create = created(typed);
    expect(create.ok && create.value[field]).toBe(stored);
  });

  it.each(['soon', '-5', '5s', 'NaN', 'Infinity', '1,5'])('refuses %p', (typed) => {
    for (const result of [validateUpdateProcessFields({ [field]: typed }), created(typed)]) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('invalid_field');
        expect(result.error.detail).toContain(field);
      }
    }
  });
});

// every process on a machine lives in one config document, which tops out at 1 MiB,
// so one oversized value would leave the machine's config unwritable.
describe.each([
  ['name', 200],
  ['exe_path', 1024],
  ['file_path', 4096],
  ['cwd', 1024],
  ['priority', 64],
  ['visibility', 64],
  ['time_delay', 64],
  ['time_to_init', 64],
  ['relaunch_attempts', 64],
] as const)('a new process\'s %s', (field, limit) => {
  // digits, so the seconds fields read it as a number of seconds
  const created = (length: number) =>
    validateCreateProcessFields({ name: 'app', exe_path: 'C:\\app.exe', [field]: '1'.repeat(length) });

  it(`takes ${limit} characters`, () => {
    expect(created(limit).ok).toBe(true);
  });

  it(`refuses ${limit + 1} characters, naming the field and its limit`, () => {
    const result = created(limit + 1);
    expect(result).toEqual({
      ok: false,
      error: {
        status: 400,
        code: 'invalid_field',
        detail: `\`${field}\` must be ${limit} characters or fewer.`,
      },
    });
  });
});

function block(start: string, stop: string) {
  return [{ days: ['mon'], ranges: [{ start, stop }] }];
}

describe('validateScheduleBlocks', () => {
  it.each([
    ['00:00', '23:59'],
    ['09:00', '17:00'],
    ['22:00', '01:00'],
  ])('accepts %s to %s', (start, stop) => {
    expect(validateScheduleBlocks(block(start, stop))).toEqual({
      ok: true,
      value: [{ days: ['mon'], ranges: [{ start, stop }] }],
    });
  });

  // a time already stored unpadded must not start blocking saves of its process:
  // the edit form sends the schedules it loaded straight back.
  it('stores an unpadded time padded', () => {
    expect(validateScheduleBlocks(block('9:00', '17:5'))).toEqual({
      ok: true,
      value: [{ days: ['mon'], ranges: [{ start: '09:00', stop: '17:05' }] }],
    });
  });

  // the agent builds a clock time from each end of a range every tick. an hour or
  // minute no clock has raises there, and that ends the agent's main loop.
  it.each([
    ['24:00', '17:00'],
    ['09:00', '24:00'],
    ['09:60', '17:00'],
    ['-1:00', '17:00'],
    ['09:00:00', '17:00'],
    ['nine', '17:00'],
  ])('refuses %s to %s', (start, stop) => {
    const result = validateScheduleBlocks(block(start, stop));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_field');
      expect(result.error.detail).toContain('schedules[0].ranges[0]');
    }
  });

  // the agent matches a day by its lowercase three-letter name; anything else was
  // stored and silently never ran.
  it('stores a day written another way as its three-letter name', () => {
    const days = ['mon', 'Tue', 'WEDNESDAY', ' thursday ', 'sun'];
    expect(validateScheduleBlocks([{ days, ranges: [{ start: '09:00', stop: '17:00' }] }])).toEqual({
      ok: true,
      value: [{ days: ['mon', 'tue', 'wed', 'thu', 'sun'], ranges: [{ start: '09:00', stop: '17:00' }] }],
    });
  });

  it.each([['funday'], ['mo'], ['tues'], ['']])('refuses the day %p', (day) => {
    const result = validateScheduleBlocks([{ days: ['mon', day], ranges: [{ start: '09:00', stop: '17:00' }] }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_field');
      expect(result.error.detail).toContain('schedules[0].days');
    }
  });
});

// a machine's processes and their schedules share its one config document, which
// tops out at 1 MiB, so a schedule's size and its preset id are capped like the text fields.
describe("a new process's schedule", () => {
  const range = { start: '09:00', stop: '17:00' };
  const ranges = (count: number) => Array.from({ length: count }, () => range);
  const blocks = (count: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: count }, () => ({ days: ['mon'], ranges: [range], ...extra }));
  const created = (schedules: unknown, extra: Record<string, unknown> = {}) =>
    validateCreateProcessFields({ name: 'app', exe_path: 'C:\app.exe', launch_mode: 'scheduled', schedules, ...extra });

  it('takes 10 blocks of 10 ranges, each named in 64 characters', () => {
    expect(created(blocks(10, { ranges: ranges(10), name: 'n'.repeat(64) })).ok).toBe(true);
  });

  it.each([
    ['11 blocks', blocks(11), '`schedules` may hold at most 10 blocks.'],
    ['11 ranges in a block', blocks(1, { ranges: ranges(11) }), '`schedules[0].ranges` may hold at most 10 ranges.'],
    ['a 65-character block name', blocks(1, { name: 'n'.repeat(65) }), '`schedules[0].name` must be 64 characters or fewer.'],
  ])('refuses %s, naming the field and its limit', (_label, schedules, detail) => {
    expect(created(schedules)).toEqual({ ok: false, error: { status: 400, code: 'invalid_field', detail } });
  });

  it('stores a day named twice once', () => {
    const result = created([{ days: ['mon', 'Monday', 'tue'], ranges: [range] }]);
    expect(result.ok && result.value.schedules?.[0].days).toEqual(['mon', 'tue']);
  });

  it('takes a 128-character schedulePresetId and refuses 129', () => {
    expect(created(blocks(1), { schedulePresetId: 'p'.repeat(128) }).ok).toBe(true);
    expect(created(blocks(1), { schedulePresetId: 'p'.repeat(129) })).toEqual({
      ok: false,
      error: { status: 400, code: 'invalid_field', detail: '`schedulePresetId` must be 128 characters or fewer.' },
    });
  });
});
