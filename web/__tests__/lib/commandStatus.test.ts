/** @jest-environment node */

jest.mock('@/lib/screenshotStorage.server', () => ({
  isMachineScreenshotPath: jest.fn(),
  issueScreenshotReadUrl: jest.fn(),
}));

import { lookupCommandStatus, olderAgentRefusal } from '@/lib/commandStatus.server';

describe('olderAgentRefusal', () => {
  it('says what an agent without the tool means', () => {
    expect(olderAgentRefusal({ error: 'Unknown tool: set_display_modes' })).toEqual({
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine is older than set_display_modes; update the agent to use it',
    });
  });

  it.each([
    [{ platform: 'windows', monitors: [] }],
    [{ error: 'unsupported_mode', message: 'display a does not list 1234x567' }],
    [{ error: 'Unknown tool' }],
    ['a sentence'],
    [null],
  ])('leaves %j as it is', (result) => {
    expect(olderAgentRefusal(result)).toBe(result);
  });
});

describe('lookupCommandStatus', () => {
  function dbWith(completed: Record<string, unknown>) {
    const doc = (data: Record<string, unknown> | null) => ({
      get: async () => ({ exists: data !== null, data: () => data }),
    });
    return {
      collection: () => ({ doc: () => ({ collection: () => ({ doc: () => ({ collection: () => ({
        doc: (name: string) => doc(name === 'completed' ? completed : null),
      }) }) }) }) }),
    } as unknown as FirebaseFirestore.Firestore;
  }

  it('gives the poll route and hoot mcp the same reading of an older agent', async () => {
    const lookup = await lookupCommandStatus(
      dbWith({ cmd_1: { type: 'mcp_tool_call', status: 'completed', result: '{"error": "Unknown tool: get_display_modes"}' } }),
      's1', 'm1', 'cmd_1',
    );

    expect(lookup?.status).toBe('completed');
    expect(JSON.parse(lookup?.result as string).error).toBe('agent_lacks_tool');
  });
});
