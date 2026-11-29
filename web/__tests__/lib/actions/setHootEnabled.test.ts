/** @jest-environment node */

import type { Actor } from '@/lib/capabilities';

const mockUpdate = jest.fn().mockResolvedValue(undefined);
const mockEmitMutation = jest.fn();
let mockMachineExists = true;

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    collection: () => ({
      doc: () => ({
        collection: () => ({
          doc: () => ({ get: async () => ({ exists: mockMachineExists }), update: mockUpdate }),
        }),
      }),
    }),
  }),
}));
jest.mock('@/lib/auditLogClient', () => ({
  emitMutation: (...args: unknown[]) => mockEmitMutation(...args),
}));
jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { setHootEnabled } from '@/lib/actions/setHootEnabled.server';
import { ActionInputError, type ActionContext } from '@/lib/actions/createProcess.server';

const SITE = 'site-a';
const MACHINE = 'mach-1';
const ACTOR: Actor = { type: 'user', userId: 'uid', role: 'admin', siteRoles: { [SITE]: 'admin' } };
const CTX: ActionContext = { siteId: SITE, actor: ACTOR, auditActor: 'user:uid' };

beforeEach(() => {
  jest.clearAllMocks();
  mockMachineExists = true;
});

describe('setHootEnabled', () => {
  it('writes cortexEnabled=true to the machine status doc', async () => {
    const result = await setHootEnabled(CTX, { machineId: MACHINE, enabled: true });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ cortexEnabled: true });
    expect(result).toEqual({ machineId: MACHINE, enabled: true });
  });

  it('writes cortexEnabled=false to disable', async () => {
    await setHootEnabled(CTX, { machineId: MACHINE, enabled: false });
    expect(mockUpdate).toHaveBeenCalledWith({ cortexEnabled: false });
  });

  it('rejects non-boolean enabled', async () => {
    await expect(
      // @ts-expect-error — testing runtime validation
      setHootEnabled(CTX, { machineId: MACHINE, enabled: 'true' }),
    ).rejects.toThrow(ActionInputError);
  });

  it('emits an audit with verb=set_cortex_enabled', async () => {
    await setHootEnabled(CTX, { machineId: MACHINE, enabled: true });
    expect(mockEmitMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'process_mutated',
        targetId: MACHINE,
        attributes: expect.objectContaining({
          verb: 'set_cortex_enabled',
          method: 'PATCH',
          enabled: true,
        }),
      }),
    );
  });

  it('does not write or audit when validation fails', async () => {
    await expect(
      // @ts-expect-error — testing runtime validation
      setHootEnabled(CTX, { machineId: MACHINE, enabled: 1 }),
    ).rejects.toThrow();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockEmitMutation).not.toHaveBeenCalled();
  });
});

describe('a machine the site does not have', () => {
  it('is refused with 404 machine_not_found, and nothing is written', async () => {
    mockMachineExists = false;
    await expect(setHootEnabled(CTX, { machineId: MACHINE, enabled: true })).rejects.toMatchObject({
      status: 404,
      code: 'machine_not_found',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
