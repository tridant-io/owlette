/** @jest-environment node */

import { createMockRequest } from './helpers/utils';

// Jest hoists mock factories above lexical initializers; `var` keeps this
// backing store available when route modules invoke authorizedSiteHandler.
// eslint-disable-next-line no-var
var mockAuthorizedOptions: Array<Record<string, unknown>> | undefined;
let mockKeyContext: { keyId: string; environment: 'live' | 'test'; maxToolTier?: 1 | 2 | 3 } | null;
const mockRunDisplayTool = jest.fn();

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: <H,>(handler: H): H => handler }));
jest.mock('@/lib/idempotency', () => ({
  withIdempotency: async (
    request: Request,
    _ctx: unknown,
    _rawBody: string,
    handler: () => Promise<Response>,
    options?: { requireKey?: boolean },
  ) => {
    if (options?.requireKey && !request.headers.get('Idempotency-Key')) {
      const { NextResponse } = jest.requireActual('next/server');
      return NextResponse.json({ status: 400, code: 'idempotency_key_required' }, { status: 400 });
    }
    return handler();
  },
}));
jest.mock('@/lib/authorizedHandler.server', () => ({
  authorizedSiteHandler: (options: Record<string, unknown>) => {
    mockAuthorizedOptions ??= [];
    mockAuthorizedOptions.push(options);
    return (handler: (...args: unknown[]) => unknown) =>
      async (request: Request, routeContext: { params: Promise<{ siteId: string; machineId: string }> }) => {
        const params = await routeContext.params;
        return handler(
          request,
          {
            actor: { type: 'user', userId: 'admin-uid', role: 'admin', siteRoles: { [params.siteId]: 'admin' } },
            siteId: params.siteId,
            correlationId: 'corr-test',
            auth: { userId: 'admin-uid', keyContext: mockKeyContext },
            scopeCheck: { isLegacy: false },
          },
          routeContext,
        );
      };
  },
}));
jest.mock('@/lib/actions/displayTools.server', () => ({
  runDisplayTool: (...args: unknown[]) => mockRunDisplayTool(...args),
}));
jest.mock('@/lib/actions/executeMachineCommand.server', () => {
  class ExecuteMachineCommandError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      readonly detail: string,
      readonly entitlement?: string,
    ) {
      super(detail);
    }
  }
  return { ExecuteMachineCommandError };
});

import { GET as getLayout } from '@/app/api/sites/[siteId]/machines/[machineId]/displays/route';
import { GET as getModes, PUT as putModes } from '@/app/api/sites/[siteId]/machines/[machineId]/displays/modes/route';
import { ExecuteMachineCommandError } from '@/lib/actions/executeMachineCommand.server';

const routeContext = () => ({ params: Promise.resolve({ siteId: 'site-a', machineId: 'TEC-B4A' }) });
const BASE = 'http://localhost/api/sites/site-a/machines/TEC-B4A/displays';
const DISPLAYS = [{ display_id: 'aaaa', width: 1280, height: 720, refresh_hz: 60 }];

function put(body: unknown, headers: Record<string, string> = { 'Idempotency-Key': 'k-1' }) {
  return putModes(createMockRequest(`${BASE}/modes`, { method: 'PUT', body: body as Record<string, unknown>, headers }), routeContext());
}

beforeEach(() => {
  mockKeyContext = { keyId: 'key_1', environment: 'live', maxToolTier: 2 };
  mockRunDisplayTool.mockReset().mockResolvedValue({
    status: 'answered',
    commandId: 'cmd_1',
    result: { platform: 'windows', monitors: [] },
  });
});

describe('the gates the display routes ask for', () => {
  it('reads take a machine read key and anyone who may view the machine; the set takes write and exec', () => {
    const gates = (mockAuthorizedOptions ?? []).map((o) => [o.capability, (o.apiKeyScope as { permission: string }).permission]);
    expect(gates).toEqual([
      ['MACHINE_VIEW', 'read'],
      ['MACHINE_VIEW', 'read'],
      ['MACHINE_EXEC_COMMAND', 'write'],
    ]);
    for (const options of mockAuthorizedOptions ?? []) {
      expect(options).toMatchObject({ targetKind: 'machine', targetIdParam: 'machineId' });
      expect(options).not.toHaveProperty('admitsNonMembers');
    }
  });
});

describe('GET displays and GET displays/modes', () => {
  it.each([
    ['displays', getLayout, 'get_display_layout'],
    ['displays/modes', getModes, 'get_display_modes'],
  ] as const)("%s answers with the tool's answer", async (path, handler, tool) => {
    const res = await handler(createMockRequest(`http://localhost/api/sites/site-a/machines/TEC-B4A/${path}`), routeContext());

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, data: { platform: 'windows', monitors: [] } });
    const [ctx, calledTool, params, options] = mockRunDisplayTool.mock.calls[0];
    expect(calledTool).toBe(tool);
    expect(params).toEqual({});
    expect(ctx).toMatchObject({ siteId: 'site-a', machineId: 'TEC-B4A', auditActor: 'apiKey:key_1' });
    expect(options).toEqual({ endpoint: `/api/sites/site-a/machines/TEC-B4A/${path}`, method: 'GET' });
  });

  it('names a signed-in person as the actor', async () => {
    mockKeyContext = null;

    await getLayout(createMockRequest(BASE), routeContext());

    expect(mockRunDisplayTool.mock.calls[0][0].auditActor).toBe('user:admin-uid');
  });

  it('hands back the command to poll when the machine has not answered yet', async () => {
    mockRunDisplayTool.mockResolvedValue({ status: 'pending', commandId: 'cmd_9' });

    const res = await getModes(createMockRequest(`${BASE}/modes`), routeContext());

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toEqual({ ok: true, data: { commandId: 'cmd_9', status: 'pending' } });
  });
});

describe('what the machine words never becomes a code', () => {
  it.each([
    ['an exception text', { error: "'NoneType' object has no attribute 'get'" }],
    ['a code the api uses for something else', { error: 'rate_limited', message: 'try later' }],
    ['fields that would overwrite the problem', { error: 'verify_failed', message: 'm', status: 200, type: 'x', code: 'y' }],
  ])('%s', async (_label, refusal) => {
    mockRunDisplayTool.mockResolvedValue({ status: 'refused', commandId: 'cmd_1', refusal });

    const res = await getLayout(createMockRequest(BASE), routeContext());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.status).toBe(409);
    expect(['display_tool_failed', 'verify_failed']).toContain(body.code);
    expect(body.code === 'verify_failed').toBe(refusal.error === 'verify_failed');
  });
});

describe("an api key's tool tier cap", () => {
  it.each([[1 as const], [undefined]])('a write key capped at tier %s is refused the set', async (maxToolTier) => {
    mockKeyContext = { keyId: 'key_1', environment: 'live', maxToolTier };

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('max_tool_tier_exceeded');
    expect(mockRunDisplayTool).not.toHaveBeenCalled();
  });

  it.each([[2 as const], [3 as const]])('a write key at tier %i sets', async (maxToolTier) => {
    mockKeyContext = { keyId: 'key_1', environment: 'live', maxToolTier };

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(200);
    expect(mockRunDisplayTool).toHaveBeenCalledTimes(1);
  });

  it('a key capped at tier 1 still reads: both reads are tier 1', async () => {
    mockKeyContext = { keyId: 'key_1', environment: 'live' };

    const layout = await getLayout(createMockRequest(BASE), routeContext());
    const modes = await getModes(createMockRequest(`${BASE}/modes`), routeContext());

    expect([layout.status, modes.status]).toEqual([200, 200]);
  });

  it('a signed-in admin has no cap to meet', async () => {
    mockKeyContext = null;

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(200);
  });
});

describe('PUT displays/modes', () => {
  it('sets the displays in the body as one call', async () => {
    const set = { platform: 'windows', displays: [{ displayId: 'aaaa', width: 1280, height: 720 }], layoutStored: true };
    mockRunDisplayTool.mockResolvedValue({ status: 'answered', commandId: 'cmd_1', result: set });

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, data: set });
    const [, tool, params, options] = mockRunDisplayTool.mock.calls[0];
    expect(tool).toBe('set_display_modes');
    expect(params).toEqual({ displays: DISPLAYS });
    expect(options.method).toBe('PUT');
  });

  it('needs an idempotency key', async () => {
    const res = await put({ displays: DISPLAYS }, {});

    expect(res.status).toBe(400);
    expect(mockRunDisplayTool).not.toHaveBeenCalled();
  });

  it.each([['not json at all'], [[1, 2]], [null]])('refuses a body that is not an object: %j', async (body) => {
    const res = await put(body);

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('validation_failed');
    expect(mockRunDisplayTool).not.toHaveBeenCalled();
  });

  it.each([
    ['unsupported_mode', 422],
    ['unsupported_scale', 422],
    ['display_not_connected', 422],
    ['duplicate_display', 422],
    ['restore_off', 409],
    ['verify_failed', 409],
    ['mosaic_active', 409],
    ['display_asleep', 409],
    ['agent_lacks_tool', 409],
    ['display_cooldown', 409],
    ['unsupported_on_platform', 409],
  ])("answers the machine's %s as %i, naming the display and whether it was put back", async (code, status) => {
    mockRunDisplayTool.mockResolvedValue({
      status: 'refused',
      commandId: 'cmd_1',
      refusal: { error: code, message: 'display aaaa is why', displayId: 'aaaa', reverted: true },
    });

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({
      code,
      detail: 'display aaaa is why',
      displayId: 'aaaa',
      reverted: true,
      commandId: 'cmd_1',
    });
  });

  it.each([
    [new ExecuteMachineCommandError(409, 'machine_offline', 'machine TEC-B4A is currently offline'), 409, 'machine_offline'],
    [new ExecuteMachineCommandError(404, 'not_found', 'machine TEC-B4A not found on site site-a'), 404, 'not_found'],
    [new ExecuteMachineCommandError(400, 'tool_params_invalid', 'set_display_modes: displays must be a list'), 400, 'tool_params_invalid'],
    [new ExecuteMachineCommandError(402, 'plan_required', 'remote control is not in this plan', 'owlette.control'), 402, 'plan_required'],
  ])('answers a command that was never queued as it is refused: %#', async (error, status, code) => {
    mockRunDisplayTool.mockRejectedValue(error);

    const res = await put({ displays: DISPLAYS });

    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
  });
});
