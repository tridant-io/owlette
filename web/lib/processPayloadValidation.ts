import type { PublicProcessConfig, ScheduleBlock } from '@/lib/processConfig.server';
import { MAX_PATH_VALUE_CHARS } from '@/lib/pathCheck';

export const VALID_PROCESS_LAUNCH_MODES = ['off', 'always', 'scheduled'] as const;
export type ProcessLaunchMode = (typeof VALID_PROCESS_LAUNCH_MODES)[number];

export interface ProcessPayloadValidationError {
  status: 400;
  code: string;
  detail: string;
}

export type ProcessPayloadValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ProcessPayloadValidationError };

export type ValidatedCreateProcessFields = Pick<
  PublicProcessConfig,
  | 'name'
  | 'exe_path'
  | 'file_path'
  | 'cwd'
  | 'priority'
  | 'visibility'
  | 'time_delay'
  | 'time_to_init'
  | 'relaunch_attempts'
  | 'launch_mode'
  | 'schedules'
  | 'schedulePresetId'
>;

export type ValidatedUpdateProcessFields = Partial<
  Pick<
    PublicProcessConfig,
    | 'name'
    | 'exe_path'
    | 'file_path'
    | 'cwd'
    | 'priority'
    | 'visibility'
    | 'time_delay'
    | 'time_to_init'
    | 'relaunch_attempts'
    | 'launch_mode'
    | 'schedules'
    | 'schedule'
    | 'schedulePresetId'
    | 'autolaunch'
  >
>;

export interface ValidatedScheduleBody {
  mode: ProcessLaunchMode;
  blocks: ScheduleBlock[] | null;
}

const STRING_FIELDS = [
  'name',
  'exe_path',
  'file_path',
  'cwd',
  'priority',
  'visibility',
  'time_delay',
  'time_to_init',
  'relaunch_attempts',
] as const;

type StringField = (typeof STRING_FIELDS)[number];
type CappedField = StringField | 'schedulePresetId';

// every process on a machine lives in one config document, which tops out at
// 1 MiB, so one oversized value would leave the machine's config unwritable. the
// paths take what the path check takes; the arguments field holds a command line;
// a preset id is one the preset routes take.
export const PROCESS_FIELD_MAX_LENGTH: Record<CappedField, number> = {
  name: 200,
  exe_path: MAX_PATH_VALUE_CHARS,
  file_path: 4096,
  cwd: MAX_PATH_VALUE_CHARS,
  priority: 64,
  visibility: 64,
  time_delay: 64,
  time_to_init: 64,
  relaunch_attempts: 64,
  schedulePresetId: 128,
};

// the same document holds every schedule, twice where the schedule route mirrors
// it: at these caps 50 processes with every field and schedule full come to about
// 0.7 MiB of ascii.
export const MAX_PROCESSES_PER_MACHINE = 50;
export const SCHEDULE_LIMITS = { blocks: 10, ranges: 10, blockName: 64 } as const;
// a schedule preset's own words, capped as a talon's are
export const SCHEDULE_PRESET_LIMITS = { name: 80, description: 500 } as const;

const CREATE_ALLOWED_FIELDS = new Set<string>([
  ...STRING_FIELDS,
  'launch_mode',
  'schedules',
  'schedulePresetId',
]);

const UPDATE_ALLOWED_FIELDS = new Set<string>([
  ...STRING_FIELDS,
  'launch_mode',
  'schedules',
  'schedule',
  'schedulePresetId',
  'autolaunch',
]);

// the agent builds a clock time from each end of a range every tick, and an hour
// or minute no clock has raises there and ends its main loop. `9:00` was always
// accepted and works on the agent, so it still is: it is stored as `09:00`, the
// form both schedule editors write.
const CLOCK_TIME_RE = /^(\d{1,2}):(\d{1,2})$/;

function clockTime(value: unknown): string | null {
  const match = typeof value === 'string' ? CLOCK_TIME_RE.exec(value) : null;
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return `${match[1].padStart(2, '0')}:${match[2].padStart(2, '0')}`;
}

// the agent matches a day by its lowercase three-letter name, so `Monday` was
// stored and silently never ran. a day written in full or in capitals is plainly
// that day and is stored as the name the agent matches; anything else is refused.
const DAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function scheduleDay(value: unknown): string | null {
  const typed = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const day = DAY_NAMES.find((name) => typed === name || typed === name.slice(0, 3));
  return day ? day.slice(0, 3) : null;
}

// seconds as a person types them. the agent hands both fields to float() at every
// launch, and versions in the field raise on anything it refuses, which ends their
// main loop: so nothing float() refuses is stored. empty is a cleared form field.
const SECONDS_DEFAULTS = { time_delay: '0', time_to_init: '10' } as const;
const SECONDS_RE = /^(\d+(\.\d*)?|\.\d+)$/;
type SecondsField = keyof typeof SECONDS_DEFAULTS;

function isSecondsField(field: string): field is SecondsField {
  return field in SECONDS_DEFAULTS;
}

function validationError(code: string, detail: string): ProcessPayloadValidationResult<never> {
  return { ok: false, error: { status: 400, code, detail } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLaunchMode(value: unknown): value is ProcessLaunchMode {
  return typeof value === 'string' && VALID_PROCESS_LAUNCH_MODES.includes(value as ProcessLaunchMode);
}

function assertNoForbiddenIds(body: Record<string, unknown>): ProcessPayloadValidationResult<undefined> {
  if ('processId' in body || 'id' in body) {
    return validationError('forbidden_field', 'Cannot set `processId` or `id`.');
  }
  return { ok: true, value: undefined };
}

function assertAllowedFields(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): ProcessPayloadValidationResult<undefined> {
  const unknown = Object.keys(body).find((key) => key !== 'processId' && key !== 'id' && !allowed.has(key));
  if (unknown) {
    return validationError('unknown_field', `Field \`${unknown}\` is not allowed.`);
  }
  return { ok: true, value: undefined };
}

// an edit passes the stored process, and a value equal to the stored one passes at
// any length: the agent writes the config document too, so a process may already
// hold a longer value, and the edit form sends every field back with the one that
// changed.
function checkProcessFieldLengths(
  fields: Partial<Record<CappedField, unknown>>,
  stored: Partial<Record<CappedField, unknown>>,
): ProcessPayloadValidationResult<undefined> {
  for (const [field, max] of Object.entries(PROCESS_FIELD_MAX_LENGTH) as [CappedField, number][]) {
    const value = fields[field];
    if (typeof value === 'string' && value.length > max && value !== stored[field]) {
      return validationError('invalid_field', `\`${field}\` must be ${max} characters or fewer.`);
    }
  }
  return { ok: true, value: undefined };
}

// a schedule equal to the stored one passes at any size, as a text field does: the
// agent writes schedules too (the desktop app, a set_launch_mode command). both go
// through validateScheduleBlocks, so equal means equal as stored.
export function checkScheduleSize(
  blocks: ScheduleBlock[] | null | undefined,
  stored: unknown,
  fieldName = 'schedules',
): ProcessPayloadValidationResult<undefined> {
  if (!blocks) return { ok: true, value: undefined };
  const storedBlocks = stored == null ? null : validateScheduleBlocks(stored);
  if (storedBlocks?.ok && JSON.stringify(storedBlocks.value) === JSON.stringify(blocks)) {
    return { ok: true, value: undefined };
  }
  if (blocks.length > SCHEDULE_LIMITS.blocks) {
    return validationError('invalid_field', `\`${fieldName}\` may hold at most ${SCHEDULE_LIMITS.blocks} blocks.`);
  }
  for (const [index, block] of blocks.entries()) {
    if (block.ranges.length > SCHEDULE_LIMITS.ranges) {
      return validationError(
        'invalid_field',
        `\`${fieldName}[${index}].ranges\` may hold at most ${SCHEDULE_LIMITS.ranges} ranges.`,
      );
    }
    if (block.name !== undefined && block.name.length > SCHEDULE_LIMITS.blockName) {
      return validationError(
        'invalid_field',
        `\`${fieldName}[${index}].name\` must be ${SCHEDULE_LIMITS.blockName} characters or fewer.`,
      );
    }
  }
  return { ok: true, value: undefined };
}

/** the caps a process write is held to, against the process as stored (nothing, for a new one). */
export function checkProcessCaps(
  fields: Partial<Pick<PublicProcessConfig, CappedField | 'schedules' | 'schedule'>>,
  stored: Partial<PublicProcessConfig> = {},
): ProcessPayloadValidationResult<undefined> {
  const lengths = checkProcessFieldLengths(fields, stored);
  if (!lengths.ok) return lengths;
  const schedules = checkScheduleSize(fields.schedules, stored.schedules);
  if (!schedules.ok) return schedules;
  return checkScheduleSize(fields.schedule?.blocks, stored.schedule?.blocks, 'schedule.blocks');
}

function readString(
  body: Record<string, unknown>,
  key: StringField,
  options: { required?: boolean; nonEmpty?: boolean } = {},
): ProcessPayloadValidationResult<string | undefined> {
  const value = body[key];
  if (value === undefined) {
    if (options.required) return validationError('missing_field', `Field \`${key}\` is required.`);
    return { ok: true, value: undefined };
  }
  if (typeof value !== 'string') {
    return validationError('invalid_field', `Field \`${key}\` must be a string.`);
  }
  if (options.nonEmpty && value.trim().length === 0) {
    return validationError('missing_field', `Field \`${key}\` is required.`);
  }
  return { ok: true, value };
}

function readSeconds(
  body: Record<string, unknown>,
  key: SecondsField,
): ProcessPayloadValidationResult<string | undefined> {
  const result = readString(body, key);
  if (!result.ok || result.value === undefined) return result;
  const typed = result.value.trim();
  if (typed === '') return { ok: true, value: SECONDS_DEFAULTS[key] };
  if (!SECONDS_RE.test(typed)) {
    return validationError('invalid_field', `Field \`${key}\` must be a number of seconds, zero or more.`);
  }
  return { ok: true, value: typed };
}

export function validateScheduleBlocks(
  value: unknown,
  fieldName = 'schedules',
  options: { required?: boolean; nonEmpty?: boolean } = {},
): ProcessPayloadValidationResult<ScheduleBlock[] | null> {
  if (value === undefined || value === null) {
    if (options.required) {
      return validationError('missing_schedules', `Field \`${fieldName}\` is required.`);
    }
    return { ok: true, value: null };
  }
  if (!Array.isArray(value)) {
    return validationError('invalid_field', `Field \`${fieldName}\` must be an array.`);
  }
  if (options.nonEmpty && value.length === 0) {
    return validationError('missing_schedules', `Field \`${fieldName}\` must be non-empty.`);
  }

  const cleaned: ScheduleBlock[] = [];
  for (const [blockIndex, block] of value.entries()) {
    if (!isPlainObject(block)) {
      return validationError('invalid_field', `Field \`${fieldName}[${blockIndex}]\` must be an object.`);
    }

    const days = Array.isArray(block.days) ? block.days.map(scheduleDay) : null;
    if (days === null || !days.every((day): day is string => day !== null)) {
      return validationError(
        'invalid_field',
        `Field \`${fieldName}[${blockIndex}].days\` must be an array of \`mon\` … \`sun\`.`,
      );
    }
    if (!Array.isArray(block.ranges) || block.ranges.length === 0) {
      return validationError(
        'invalid_field',
        `Field \`${fieldName}[${blockIndex}].ranges\` must be a non-empty array.`,
      );
    }

    const ranges: ScheduleBlock['ranges'] = [];
    for (const [rangeIndex, range] of block.ranges.entries()) {
      const start = isPlainObject(range) ? clockTime(range.start) : null;
      const stop = isPlainObject(range) ? clockTime(range.stop) : null;
      if (start === null || stop === null) {
        return validationError(
          'invalid_field',
          `Field \`${fieldName}[${blockIndex}].ranges[${rangeIndex}]\` must include start and stop as 24-hour \`HH:MM\`.`,
        );
      }
      ranges.push({ start, stop });
    }

    // a day written two ways reads as one day
    const cleanBlock: ScheduleBlock = { days: [...new Set(days)], ranges };
    if (block.name !== undefined) {
      if (typeof block.name !== 'string') {
        return validationError('invalid_field', `Field \`${fieldName}[${blockIndex}].name\` must be a string.`);
      }
      cleanBlock.name = block.name;
    }
    if (block.colorIndex !== undefined) {
      if (typeof block.colorIndex !== 'number' || !Number.isFinite(block.colorIndex)) {
        return validationError(
          'invalid_field',
          `Field \`${fieldName}[${blockIndex}].colorIndex\` must be a number.`,
        );
      }
      cleanBlock.colorIndex = block.colorIndex;
    }
    cleaned.push(cleanBlock);
  }

  return { ok: true, value: cleaned };
}

function validateScheduleObject(value: unknown): ProcessPayloadValidationResult<PublicProcessConfig['schedule']> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (!isPlainObject(value)) {
    return validationError('invalid_field', 'Field `schedule` must be an object or null.');
  }
  if (!isLaunchMode(value.mode)) {
    return validationError(
      'invalid_field',
      `Field \`schedule.mode\` must be one of: ${VALID_PROCESS_LAUNCH_MODES.join(', ')}.`,
    );
  }
  const blocks = validateScheduleBlocks(value.blocks, 'schedule.blocks', {
    required: value.mode === 'scheduled',
    nonEmpty: value.mode === 'scheduled',
  });
  if (!blocks.ok) return blocks;
  return {
    ok: true,
    value: blocks.value ? { mode: value.mode, blocks: blocks.value } : { mode: value.mode },
  };
}

export function validateCreateProcessFields(
  body: Record<string, unknown>,
): ProcessPayloadValidationResult<ValidatedCreateProcessFields> {
  const ids = assertNoForbiddenIds(body);
  if (!ids.ok) return ids;
  const allowed = assertAllowedFields(body, CREATE_ALLOWED_FIELDS);
  if (!allowed.ok) return allowed;

  const name = readString(body, 'name', { required: true, nonEmpty: true });
  if (!name.ok) return name;
  const exePath = readString(body, 'exe_path', { required: true, nonEmpty: true });
  if (!exePath.ok) return exePath;

  const value: ValidatedCreateProcessFields = {
    name: name.value as string,
    exe_path: exePath.value as string,
    file_path: '',
    cwd: '',
    priority: 'Normal',
    visibility: 'Show',
    ...SECONDS_DEFAULTS,
    relaunch_attempts: '3',
    launch_mode: 'off',
    schedules: null,
  };

  for (const field of STRING_FIELDS) {
    if (field === 'name' || field === 'exe_path') continue;
    const result = isSecondsField(field) ? readSeconds(body, field) : readString(body, field);
    if (!result.ok) return result;
    if (result.value !== undefined) value[field] = result.value;
  }

  if (body.launch_mode !== undefined) {
    if (!isLaunchMode(body.launch_mode)) {
      return validationError(
        'invalid_field',
        `Field \`launch_mode\` must be one of: ${VALID_PROCESS_LAUNCH_MODES.join(', ')}.`,
      );
    }
    value.launch_mode = body.launch_mode;
  }

  const schedules = validateScheduleBlocks(body.schedules, 'schedules', {
    required: value.launch_mode === 'scheduled',
    nonEmpty: value.launch_mode === 'scheduled',
  });
  if (!schedules.ok) return schedules;
  value.schedules = schedules.value;

  if (body.schedulePresetId !== undefined) {
    if (body.schedulePresetId !== null && typeof body.schedulePresetId !== 'string') {
      return validationError('invalid_field', 'Field `schedulePresetId` must be a string or null.');
    }
    value.schedulePresetId = body.schedulePresetId;
  }

  const caps = checkProcessCaps(value);
  if (!caps.ok) return caps;

  return { ok: true, value };
}

export function validateUpdateProcessFields(
  body: Record<string, unknown>,
): ProcessPayloadValidationResult<ValidatedUpdateProcessFields> {
  const ids = assertNoForbiddenIds(body);
  if (!ids.ok) return ids;
  const allowed = assertAllowedFields(body, UPDATE_ALLOWED_FIELDS);
  if (!allowed.ok) return allowed;
  if (Object.keys(body).length === 0) {
    return validationError('no_fields', 'Request body must contain at least one field to update.');
  }

  const value: ValidatedUpdateProcessFields = {};
  for (const field of STRING_FIELDS) {
    if (!(field in body)) continue;
    const result = isSecondsField(field)
      ? readSeconds(body, field)
      : readString(body, field, { nonEmpty: field === 'name' || field === 'exe_path' });
    if (!result.ok) return result;
    value[field] = result.value;
  }

  if (body.launch_mode !== undefined) {
    if (!isLaunchMode(body.launch_mode)) {
      return validationError(
        'invalid_field',
        `Field \`launch_mode\` must be one of: ${VALID_PROCESS_LAUNCH_MODES.join(', ')}.`,
      );
    }
    value.launch_mode = body.launch_mode;
  }

  if (body.schedules !== undefined) {
    const schedules = validateScheduleBlocks(body.schedules, 'schedules', {
      required: body.launch_mode === 'scheduled',
      nonEmpty: body.launch_mode === 'scheduled',
    });
    if (!schedules.ok) return schedules;
    value.schedules = schedules.value;
  }

  if (body.schedule !== undefined) {
    const schedule = validateScheduleObject(body.schedule);
    if (!schedule.ok) return schedule;
    value.schedule = schedule.value;
  }

  if (body.schedulePresetId !== undefined) {
    if (body.schedulePresetId !== null && typeof body.schedulePresetId !== 'string') {
      return validationError('invalid_field', 'Field `schedulePresetId` must be a string or null.');
    }
    value.schedulePresetId = body.schedulePresetId;
  }

  if (body.autolaunch !== undefined) {
    if (typeof body.autolaunch !== 'boolean') {
      return validationError('invalid_field', 'Field `autolaunch` must be a boolean.');
    }
    value.autolaunch = body.autolaunch;
  }

  return { ok: true, value };
}

export function validateProcessScheduleBody(
  body: Record<string, unknown>,
): ProcessPayloadValidationResult<ValidatedScheduleBody> {
  const unknown = Object.keys(body).find((key) => key !== 'mode' && key !== 'blocks');
  if (unknown) {
    return validationError('unknown_field', `Field \`${unknown}\` is not allowed.`);
  }
  if (!isLaunchMode(body.mode)) {
    return validationError(
      'invalid_field',
      `Field \`mode\` must be one of: ${VALID_PROCESS_LAUNCH_MODES.join(', ')}.`,
    );
  }

  const blocks = validateScheduleBlocks(body.blocks, 'blocks', {
    required: body.mode === 'scheduled',
    nonEmpty: body.mode === 'scheduled',
  });
  if (!blocks.ok) return blocks;

  return { ok: true, value: { mode: body.mode, blocks: blocks.value } };
}
