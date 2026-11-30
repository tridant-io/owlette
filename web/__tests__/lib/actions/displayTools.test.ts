/** @jest-environment node */

const mockExecute = jest.fn();
const mockLookup = jest.fn();

jest.mock('@/lib/firebase-admin', () => ({ getAdminDb: jest.fn(() => ({})) }));
jest.mock('@/lib/actions/executeMachineCommand.server', () => ({
  executeMachineCommand: (...args: unknown[]) => mockExecute(...args),
}));
jest.mock('@/lib/commandStatus.server', () => ({
  lookupCommandStatus: (...args: unknown[]) => mockLookup(...args),
}));

import { runDisplayTool } from '@/lib/actions/displayTools.server';
import type { ExecuteMachineCommandContext } from '@/lib/actions/executeMachineCommand.server';

const CTX = {
  siteId: 'site-a',
  machineId: 'TEC-B4A',
  actor: { type: 'user', userId: 'u1' },
  auditActor: 'apiKey:key_1',
} as unknown as ExecuteMachineCommandContext;
const ROUTE = { endpoint: '/api/sites/site-a/machines/TEC-B4A/displays/modes', method: 'PUT', pollMs: 1 };
const DISPLAYS = { displays: [{ display_id: 'aaaa', width: 1280, height: 720 }] };

beforeEach(() => {
  mockExecute.mockReset().mockResolvedValue({ commandId: 'cmd_1' });
  mockLookup.mockReset();
});

describe('runDisplayTool', () => {
  it('queues the tool call hoot queues, as a display route', async () => {
    mockLookup.mockResolvedValue({ status: 'completed', result: '{"platform":"windows","displays":[]}' });

    await runDisplayTool(CTX, 'set_display_modes', DISPLAYS, ROUTE);

    const [ctx, input, options] = mockExecute.mock.calls[0];
    expect(ctx).toBe(CTX);
    expect(input).toEqual({
      type: 'mcp_tool_call',
      payload: { tool_name: 'set_display_modes', tool_params: DISPLAYS },
      auditAttributes: { endpoint: ROUTE.endpoint, method: 'PUT' },
    });
    expect(options.displayRoute).toBe(true);
  });

  it("answers with the tool's own answer once the machine has it", async () => {
    mockLookup
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'in_progress' })
      .mockResolvedValue({ status: 'completed', result: '{"platform":"windows","monitors":[{"displayId":"aaaa"}]}' });

    await expect(runDisplayTool(CTX, 'get_display_layout', {}, ROUTE)).resolves.toEqual({
      status: 'answered',
      commandId: 'cmd_1',
      result: { platform: 'windows', monitors: [{ displayId: 'aaaa' }] },
    });
    expect(mockLookup).toHaveBeenCalledTimes(3);
  });

  it('reads an answer that carries an error as the machine refusing, with everything it said', async () => {
    const refusal = {
      error: 'verify_failed',
      message: 'display aaaa came up at 1280x720 60 hz, not 1280x720 59 hz',
      displayId: 'aaaa',
      reverted: true,
    };
    mockLookup.mockResolvedValue({ status: 'completed', result: JSON.stringify(refusal) });

    await expect(runDisplayTool(CTX, 'set_display_modes', DISPLAYS, ROUTE)).resolves.toEqual({
      status: 'refused',
      commandId: 'cmd_1',
      refusal,
    });
  });

  it('reads a failed command as a refusal too', async () => {
    mockLookup.mockResolvedValue({ status: 'failed', error: 'Error: executing command mcp_tool_call: boom' });

    const outcome = await runDisplayTool(CTX, 'get_display_modes', {}, ROUTE);

    expect(outcome).toMatchObject({ status: 'refused', refusal: { error: 'display_tool_failed' } });
  });

  it('does not pass off an answer that is not a json object as the displays', async () => {
    mockLookup.mockResolvedValue({ status: 'completed', result: 'Unknown command type: mcp_tool_call' });

    const outcome = await runDisplayTool(CTX, 'get_display_layout', {}, ROUTE);

    expect(outcome).toMatchObject({ status: 'refused', refusal: { error: 'display_tool_failed' } });
  });

  it('keeps waiting, and keeps the command id, when one read of the queue fails', async () => {
    mockLookup
      .mockRejectedValueOnce(new Error('firestore unavailable'))
      .mockResolvedValue({ status: 'completed', result: '{"platform":"windows","displays":[]}' });

    const outcome = await runDisplayTool(CTX, 'get_display_modes', {}, ROUTE);

    expect(outcome).toMatchObject({ status: 'answered', commandId: 'cmd_1' });
  });

  it('hands back the command id when the machine has not answered inside the wait', async () => {
    mockLookup.mockResolvedValue({ status: 'in_progress' });

    await expect(runDisplayTool(CTX, 'set_display_modes', DISPLAYS, { ...ROUTE, waitMs: 15 })).resolves.toEqual({
      status: 'pending',
      commandId: 'cmd_1',
    });
  });

  it('lets a refusal to queue reach the route as it is', async () => {
    const offline = Object.assign(new Error('offline'), { status: 409, code: 'machine_offline' });
    mockExecute.mockRejectedValue(offline);

    await expect(runDisplayTool(CTX, 'get_display_layout', {}, ROUTE)).rejects.toBe(offline);
    expect(mockLookup).not.toHaveBeenCalled();
  });
});
