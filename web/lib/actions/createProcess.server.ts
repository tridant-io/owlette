/**
 * Action core: create a new process on a machine. Extracted from the POST in
 * `.../machines/[machineId]/processes/route.ts` so the public route and server-side
 * callers (hoot tool dispatch, scheduled jobs) share it.
 *
 * Validates, runs the transactional `withProcessLock` write, emits the audit event.
 * Auth, capability and rate limit belong to the wrapper — this assumes an
 * `authorizedSiteHandler` (or `invokeAsSystem`) call frame.
 */
import {
  withProcessLock,
  generateProcessId,
  ProcessConfigError,
  type PublicProcessConfig,
} from '@/lib/processConfig.server';
import { emitMutation } from '@/lib/auditLogClient';
import { getAdminDb } from '@/lib/firebase-admin';
import logger from '@/lib/logger';
import type { Actor } from '@/lib/capabilities';
import { MAX_PROCESSES_PER_MACHINE, validateCreateProcessFields } from '@/lib/processPayloadValidation';

export class ActionInputError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * 404 `machine_not_found` unless the site has the machine, for an action that
 * writes for it: an `update` on a missing machine throws, and a merge `set`
 * creates the document it was meant to change.
 */
export async function assertMachineExists(siteId: string, machineId: string): Promise<void> {
  const snap = await getAdminDb().collection('sites').doc(siteId).collection('machines').doc(machineId).get();
  if (!snap.exists) {
    throw new ActionInputError(404, 'machine_not_found', `machine ${machineId} not found on site ${siteId}`);
  }
}

export interface CreateProcessInput {
  machineId: string;
  name: string;
  exe_path: string;
  file_path?: string;
  cwd?: string;
  priority?: string;
  visibility?: string;
  time_delay?: string;
  time_to_init?: string;
  relaunch_attempts?: string;
  launch_mode?: 'off' | 'always' | 'scheduled';
  schedules?: PublicProcessConfig['schedules'];
  schedulePresetId?: string | null;
}

export interface CreateProcessResult {
  processId: string;
}

export interface ActionContext {
  siteId: string;
  actor: Actor;
  /** Audit actor string ("user:<uid>" or "apiKey:<keyId>"). */
  auditActor: string;
}

export async function createProcess(
  ctx: ActionContext,
  input: CreateProcessInput,
): Promise<CreateProcessResult> {
  const { machineId, ...fields } = input;
  const validation = validateCreateProcessFields(fields as Record<string, unknown>);
  if (!validation.ok) {
    throw new ActionInputError(
      validation.error.status,
      validation.error.code,
      validation.error.detail,
    );
  }
  const processInput = validation.value;

  const newProcessId = generateProcessId();
  const launchMode = processInput.launch_mode ?? 'off';

  await withProcessLock(ctx.siteId, machineId, (processes) => {
    // a machine with more, from its agent, keeps them; it only takes no new one
    if (processes.length >= MAX_PROCESSES_PER_MACHINE) {
      throw new ActionInputError(
        409,
        'too_many_processes',
        `a machine holds at most ${MAX_PROCESSES_PER_MACHINE} processes.`,
      );
    }
    const newProcess: PublicProcessConfig = {
      id: newProcessId,
      processId: newProcessId,
      name: processInput.name,
      exe_path: processInput.exe_path,
      file_path: processInput.file_path ?? '',
      cwd: processInput.cwd ?? '',
      priority: processInput.priority ?? 'Normal',
      visibility: processInput.visibility ?? 'Show',
      time_delay: processInput.time_delay ?? '0',
      time_to_init: processInput.time_to_init ?? '10',
      relaunch_attempts: processInput.relaunch_attempts ?? '3',
      autolaunch: launchMode !== 'off',
      launch_mode: launchMode,
      schedules: processInput.schedules ?? null,
      ...(processInput.schedulePresetId !== undefined
        ? { schedulePresetId: processInput.schedulePresetId }
        : {}),
    };
    return {
      processes: [...processes, newProcess],
      result: newProcessId,
    };
  });

  emitMutation({
    kind: 'process_mutated',
    siteId: ctx.siteId,
    actor: ctx.auditActor,
    targetId: newProcessId,
    attributes: {
      verb: 'create',
      endpoint: 'processes',
      method: 'POST',
      machineId,
    },
  });

  logger.info(`Process created: ${processInput.name} on ${machineId}`, {
    context: 'actions/createProcess',
  });

  return { processId: newProcessId };
}

export { ProcessConfigError };
