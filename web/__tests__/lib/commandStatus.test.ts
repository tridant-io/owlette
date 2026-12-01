/** @jest-environment node */

jest.mock('@/lib/screenshotStorage.server', () => ({
  isMachineScreenshotPath: jest.fn(),
  issueScreenshotReadUrl: jest.fn(),
}));

import { lookupCommandStatus, olderAgentRefusal } from '@/lib/commandStatus.server';

const OLD_LAYOUT = '{"schemaVersion": 1, "signatureHash": "b2df7a334c9f3963c0c2f81abd44ad7c", "capturedAt": 1796048979, "monitors": [{"id": "00000000-000105A9:413957", "edidHash": "1d7d7cc72281ed07", "friendlyName": "DELL P2415Q", "position": {"x": 0, "y": 0}, "resolution": {"width": 3840, "height": 2160}, "refreshHz": 60, "rotation": 0, "scalePct": 150, "primary": true, "connectionType": "dp"}], "mosaicActive": false, "enumerationFailed": false}';
// an agent before 4.2.12 on macOS or Linux fails importing the windows display module
const OLD_NON_WINDOWS_LAYOUT = '{"error": "LUID size mismatch: expected 8 bytes, got 16. CCD bindings rely on the Windows x64 ABI."}';
const NOT_ON_THIS_PLATFORM = {
  error: 'agent_lacks_tool',
  message: 'the owlette agent on this machine is older than the display tools, which run only on windows for now',
};

describe('olderAgentRefusal', () => {
  it('says what an agent without the tool means', () => {
    expect(olderAgentRefusal({ error: 'Unknown tool: set_display_modes' })).toEqual({
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine is older than set_display_modes; update the agent to use it',
    });
  });

  // an agent before 4.2.12 has a get_display_layout of its own, with no display ids
  it('reads an older agent\'s display layout as the tool missing, not as the layout', () => {
    expect(olderAgentRefusal(JSON.parse(OLD_LAYOUT))).toEqual({
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine answers get_display_layout without display ids; update the agent to use it',
    });
  });

  it('reads an older macOS or Linux agent\'s display layout failure as the tool missing', () => {
    expect(olderAgentRefusal(JSON.parse(OLD_NON_WINDOWS_LAYOUT))).toEqual(NOT_ON_THIS_PLATFORM);
  });

  it.each([
    [{ error: 'size mismatch: got 10 expected 12' }],
    [{ error: 'LUID size mismatch: expected 8 bytes, got 16.' }],
    [{ platform: 'windows', monitors: [] }],
    [{ platform: 'macos', monitors: [{ displayId: '37D8832A' }] }],
    [{ monitors: [{ name: 'a process monitor' }] }],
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

  it('gives the poll route, the display routes and hoot mcp agent_lacks_tool for an older layout', async () => {
    const lookup = await lookupCommandStatus(
      dbWith({ cmd_1: { type: 'mcp_tool_call', status: 'completed', result: OLD_LAYOUT } }),
      's1', 'm1', 'cmd_1',
    );

    expect(lookup?.status).toBe('completed');
    expect(JSON.parse(lookup?.result as string)).toEqual({
      error: 'agent_lacks_tool',
      message: 'the owlette agent on this machine answers get_display_layout without display ids; update the agent to use it',
    });
  });

  it('gives the poll route, the display routes and hoot mcp agent_lacks_tool for an older macOS or Linux layout', async () => {
    const lookup = await lookupCommandStatus(
      dbWith({ cmd_1: { type: 'mcp_tool_call', status: 'completed', result: OLD_NON_WINDOWS_LAYOUT } }),
      's1', 'm1', 'cmd_1',
    );

    expect(lookup?.status).toBe('completed');
    expect(JSON.parse(lookup?.result as string)).toEqual(NOT_ON_THIS_PLATFORM);
  });
});
