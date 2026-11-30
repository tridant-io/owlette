/** @jest-environment node */

/**
 * Unit tests for `web/lib/actions/executeMachineCommand.server.ts`: allowlist
 * enforcement, the plan gate, input validation, machine-doc gating (404/409), command write
 * shape, correlationId propagation, audit payload.
 *
 * Authorization (capability + scope + idempotency) lives in the route shim /
 * `authorizedSiteHandler` and is tested in
 * `web/__tests__/api/sites-machines-commands.test.ts`.
 */

import { FieldValue, Timestamp } from 'firebase-admin/firestore';

// only the plan resolver reads through getAdminDb (the action core takes an
// injected db): the site, for its owner, and the owner's user doc.
const mockAdminCollection = jest.fn((name: string) => ({
  doc: () => ({
    get: async () => ({ data: () => (name === 'sites' ? { owner: 'payer_1' } : { role: 'member' }) }),
  }),
}));
jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({ collection: mockAdminCollection }),
}));
jest.mock('@/lib/auditLogClient', () => ({
  emitMutation: jest.fn(),
}));
const mockGetSiteEntitlements = jest.fn();
jest.mock('@/lib/tridantEntitlements.server', () => ({
  getSiteEntitlements: (siteId: string) => mockGetSiteEntitlements(siteId),
}));

import {
  executeMachineCommand,
  ExecuteMachineCommandError,
  ALLOWED_COMMAND_TYPES,
  nonMemberCommandRefusal,
  parseActiveHoursOverride,
  resolveActiveHoursOverride,
  type ExecuteMachineCommandContext,
} from '@/lib/actions/executeMachineCommand.server';
import { emitMutation } from '@/lib/auditLogClient';
import { machineAuditActor } from '@/lib/actions/auditActor.server';
import { MEMBERS_ONLY_CHANGE, type Actor } from '@/lib/capabilities';
import { SCREENS_MEMBERS_ONLY } from '@/lib/screenshotStorage.server';
import { PLAN_REQUIRED_DETAIL } from '@/lib/plan.server';
import { toolCallHash } from '@/lib/hoot/launchAudit.server';

// the key audit rows hash with
process.env.CORTEX_INTERNAL_SECRET = 'test-secret';

const mockedEmit = emitMutation as jest.MockedFunction<typeof emitMutation>;

// fake firestore

interface SetCall {
  path: string;
  payload: Record<string, unknown>;
  options?: { merge?: boolean };
}

interface FakeDb {
  setCalls: SetCall[];
  setMachine: (data: Record<string, unknown> | null) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
}

const PUBLISHED_UPDATE = {
  installer_url: 'https://example.com/x.exe',
  checksum_sha256: 'abc',
  target_version: '2.11.0',
};

const PUBLISHED_INSTALLER = {
  version: '2.11.0',
  files: { windows_x64: { download_url: 'https://example.com/x.exe', checksum_sha256: 'abc' } },
};

/** a machine doc as a running agent keeps it: the flag, and a fresh heartbeat */
const live = () => ({ online: true, lastHeartbeat: Timestamp.now() });

function buildFakeDb(
  initialMachine: Record<string, unknown> | null = live(),
  installerDocs: Record<string, Record<string, unknown>> = {
    'installer_metadata/latest': PUBLISHED_INSTALLER,
    'installer_metadata/data/versions/2.11.0': PUBLISHED_INSTALLER,
  },
): FakeDb {
  const setCalls: SetCall[] = [];
  let machineData: Record<string, unknown> | null = initialMachine;

  function makeDocRef(docPath: string): unknown {
    return {
      path: docPath,
      collection: (sub: string) => makeCollectionRef(`${docPath}/${sub}`),
      get: async () => {
        // Only the machine doc lookup is exercised by the action core.
        if (
          docPath.startsWith('sites/') &&
          docPath.includes('/machines/') &&
          !docPath.includes('/commands/')
        ) {
          if (machineData === null) return { exists: false, data: () => undefined };
          return { exists: true, data: () => machineData };
        }
        const installerDoc = installerDocs[docPath];
        if (installerDoc) return { exists: true, data: () => installerDoc };
        return { exists: false, data: () => undefined };
      },
      set: async (
        payload: Record<string, unknown>,
        options?: { merge?: boolean },
      ) => {
        setCalls.push({ path: docPath, payload, options });
      },
    };
  }

  function makeCollectionRef(colPath: string): unknown {
    return { doc: (id: string) => makeDocRef(`${colPath}/${id}`) };
  }

  const db = { collection: (name: string) => makeCollectionRef(name) };

  return {
    setCalls,
    setMachine: (data) => {
      machineData = data;
    },
    db,
  };
}

const SITE = 'site-alpha';
const DAY_MS = 24 * 60 * 60 * 1000;
const MACHINE = 'mach_test_1';

const USER_ACTOR: Actor = {
  type: 'user',
  userId: 'user_42',
  role: 'admin',
  siteRoles: { [SITE]: 'admin' },
};

function ctxFor(overrides: Partial<ExecuteMachineCommandContext> = {}): ExecuteMachineCommandContext {
  return {
    siteId: SITE,
    machineId: MACHINE,
    actor: USER_ACTOR,
    auditActor: 'user:user_42',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

// input validation

describe('executeMachineCommand — input validation', () => {
  it('rejects empty siteId', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor({ siteId: '' }),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({
      name: 'ExecuteMachineCommandError',
      status: 400,
      code: 'validation_failed',
    });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('rejects empty machineId', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor({ machineId: '' }),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('rejects empty type', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(ctxFor(), { type: '', payload: {} }, { db: fake.db }),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    await expect(
      executeMachineCommand(ctxFor(), { type: '   ', payload: {} }, { db: fake.db }),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('rejects non-string type', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { type: 123 as any, payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('rejects payload that is not an object', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { type: 'reboot_machine', payload: null as any },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    await expect(
      executeMachineCommand(
        ctxFor(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { type: 'reboot_machine', payload: [1, 2] as any },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    await expect(
      executeMachineCommand(
        ctxFor(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { type: 'reboot_machine', payload: 'string' as any },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    expect(fake.setCalls).toHaveLength(0);
  });
});

// allowlist enforcement

describe('executeMachineCommand — allowlist', () => {
  it('rejects an unknown command type with 400 unsupported_command_type', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'format_drive', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'unsupported_command_type',
    });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  // One pass-through per allowlisted type: only that it clears the gate and
  // reaches the write. Payload normalization is the route shim's job.
  for (const type of [...ALLOWED_COMMAND_TYPES].sort()) {
    it(`accepts ${type} and writes a pending command`, async () => {
      const fake = buildFakeDb();
      const result = await executeMachineCommand(
        ctxFor(),
        {
          type,
          payload:
            type === 'update_owlette' ? PUBLISHED_UPDATE
              : type === 'mcp_tool_call' ? { tool_name: 'get_system_info' }
                : {},
        },
        { db: fake.db, now: () => 1_700_000_000_000 },
      );
      expect(result.commandId).toMatch(/^cmd_/);
      expect(fake.setCalls).toHaveLength(1);
      const call = fake.setCalls[0];
      expect(call.path).toBe(`sites/${SITE}/machines/${MACHINE}/commands/pending`);
      expect(call.options).toEqual({ merge: true });
      const env = call.payload as Record<string, Record<string, unknown>>;
      const cmdId = Object.keys(env)[0];
      expect(env[cmdId].type).toBe(type);
    });
  }

  it('covers the full inventory hit list', () => {
    // A failure here means the allowlist drifted from the route-audit
    // reference and needs a paired update there.
    const expected = [
      'reboot_machine',
      'shutdown_machine',
      'cancel_reboot',
      'dismiss_reboot_pending',
      'capture_screenshot',
      'restart_process',
      'start_process',
      'stop_process',
      'kill_process',
      'set_launch_mode',
      'apply_display_topology',
      'ack_display_topology',
      'enumerate_display_modes',
      'test_display_apply',
      'mcp_tool_call',
      'cancel_mcp_tool',
      'update_owlette',
    ];
    for (const t of expected) {
      expect(ALLOWED_COMMAND_TYPES.has(t)).toBe(true);
    }
    expect(ALLOWED_COMMAND_TYPES.size).toBe(expected.length);
  });
});

// machine doc gating

describe('executeMachineCommand — machine doc gating', () => {
  it('throws 404 not_found when machine doc is absent', async () => {
    const fake = buildFakeDb(null);
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  it('throws 409 machine_offline when machine.online === false', async () => {
    const fake = buildFakeDb({ online: false });
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'machine_offline' });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  // the dashboard's reading (lib/machineOnline.ts): an agent that died leaves the
  // flag true, and an asleep machine is offered no command there either
  it.each([
    ['an agent that died with its flag stuck online', { online: true, lastHeartbeat: Timestamp.fromMillis(Date.now() - 18 * DAY_MS) }],
    ['an asleep machine', { online: true, asleep: true, lastHeartbeat: Timestamp.now() }],
  ])('refuses %s with the offline 409, and queues nothing', async (_label, machine) => {
    const fake = buildFakeDb(machine);
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: 'machine_offline',
      detail: `machine ${MACHINE} is currently offline; commands cannot be queued until it reconnects`,
    });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  describe('a restart held until active hours end', () => {
    const HELD = { type: 'reboot_machine', payload: { when: 'after_active_hours' } };

    it.each([
      ['an agent older than the guard', { ...live(), capabilities: { swoop: 1 } }],
      ['a machine with no capabilities', live()],
      ['a capability that is not 1', { ...live(), agent_version: '4.1.21', capabilities: { activeHoursGuard: true } }],
      ['a Mac, which has no active hours', { ...live(), osFamily: 'macos', capabilities: { keepAwake: 1 } }],
      // the old agent never clears the 1 its newer self wrote
      ['a machine rolled back to 3.3.7', { ...live(), agent_version: '3.3.7', capabilities: { activeHoursGuard: 1 } }],
      ['a capability with no agent version', { ...live(), capabilities: { activeHoursGuard: 1 } }],
    ])('throws 409 held_restart_unsupported on %s, before anything is queued', async (_label, machine) => {
      const fake = buildFakeDb(machine);
      await expect(executeMachineCommand(ctxFor(), HELD, { db: fake.db })).rejects.toMatchObject({
        status: 409,
        code: 'held_restart_unsupported',
        // the neutral reason: api and CLI readers get no advice meant for a model.
        detail: expect.stringMatching(/older than owlette 4\.1\.21.*so nothing was sent\.$/),
      });
      expect(fake.setCalls).toHaveLength(0);
      expect(mockedEmit).not.toHaveBeenCalled();
    });

    it('queues it on an agent that holds it', async () => {
      const fake = buildFakeDb({ ...live(), agent_version: '4.1.21', capabilities: { activeHoursGuard: 1 } });
      await executeMachineCommand(ctxFor(), HELD, { db: fake.db, now: () => 1 });
      const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
      expect(entry).toMatchObject({ type: 'reboot_machine', when: 'after_active_hours' });
    });

    it('leaves a restart now, and a shutdown, to every agent', async () => {
      const fake = buildFakeDb(live());
      for (const input of [
        { type: 'reboot_machine', payload: { when: 'now' } },
        { type: 'reboot_machine', payload: {} },
        { type: 'shutdown_machine', payload: {} },
      ]) {
        await executeMachineCommand(ctxFor(), input, { db: fake.db });
      }
      expect(fake.setCalls).toHaveLength(3);
    });
  });

  it('refuses a machine doc with no flag and no heartbeat, which the dashboard shows offline', async () => {
    const fake = buildFakeDb({});
    await expect(
      executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db }),
    ).rejects.toMatchObject({ status: 409, code: 'machine_offline' });
    expect(fake.setCalls).toHaveLength(0);
  });
});

// command write shape

describe('executeMachineCommand — command write shape', () => {
  it('writes the canonical pending entry with payload + lifecycle stamps', async () => {
    const fake = buildFakeDb();
    const result = await executeMachineCommand(
      ctxFor(),
      {
        type: 'reboot_machine',
        payload: { delay_seconds: 30, timeout_seconds: 60 },
      },
      { db: fake.db, now: () => 1_700_000_000_000 },
    );

    expect(fake.setCalls).toHaveLength(1);
    const call = fake.setCalls[0];
    expect(call.path).toBe(`sites/${SITE}/machines/${MACHINE}/commands/pending`);
    expect(call.options).toEqual({ merge: true });

    const env = call.payload as Record<string, Record<string, unknown>>;
    const keys = Object.keys(env);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toBe(result.commandId);

    const entry = env[result.commandId];
    expect(entry.type).toBe('reboot_machine');
    expect(entry.delay_seconds).toBe(30);
    expect(entry.timeout_seconds).toBe(60);
    expect(entry.siteId).toBe(SITE);
    expect(entry.machineId).toBe(MACHINE);
    expect(entry.status).toBe('pending');
    expect(entry.queuedBy).toBe('user:user_42');

    // Legacy timestamp plus lifecycle stamps from stampCommand.
    expect(entry.timestamp).toBeInstanceOf(
      Object.getPrototypeOf(FieldValue.serverTimestamp()).constructor,
    );
    expect(entry.createdAt).toBeInstanceOf(
      Object.getPrototypeOf(FieldValue.serverTimestamp()).constructor,
    );
    expect(entry.expiresAt).toBeInstanceOf(Timestamp);
  });

  it('uses the formatted apiKey:<keyId> auditActor for queuedBy', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor({ auditActor: 'apiKey:key_test_1' }),
      { type: 'capture_screenshot', payload: {} },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.queuedBy).toBe('apiKey:key_test_1');
  });

  it('strips reserved keys from the payload (defense against caller spoofing)', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'reboot_machine',
        payload: {
          // Caller-supplied values for reserved keys must be ignored.
          type: 'shutdown_machine',
          status: 'completed',
          queuedBy: 'user:attacker',
          siteId: 'other-site',
          machineId: 'other-machine',
          createdAt: 'fake',
          expiresAt: 'fake',
          auditCorrelationId: 'fake',
          // A non-reserved key passes through.
          delay_seconds: 5,
        },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.type).toBe('reboot_machine');
    expect(entry.status).toBe('pending');
    expect(entry.queuedBy).toBe('user:user_42');
    expect(entry.siteId).toBe(SITE);
    expect(entry.machineId).toBe(MACHINE);
    expect(entry.delay_seconds).toBe(5);
  });

  // only the server grants an active-hours override, from a typed option; a
  // caller's payload can never carry one onto the command.
  const OVERRIDE_NAMES = ['activeHoursOverride', 'active_hours_override', 'override_active_hours', 'override_reason'];
  const overrideBag = () => ({
    activeHoursOverride: { reason: 'show is over', approvedBy: 'user:attacker' },
    active_hours_override: { reason: 'show is over' },
    override_active_hours: true,
    override_reason: 'show is over',
  });

  it('strips every active-hours override name from the payload', async () => {
    const fake = buildFakeDb({ ...live(), agent_version: '4.1.21', capabilities: { activeHoursGuard: 1 } });
    await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: { ...overrideBag(), delay_seconds: 5, when: 'after_active_hours' } },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    for (const name of OVERRIDE_NAMES) expect(entry).not.toHaveProperty(name);
    expect(entry.delay_seconds).toBe(5);
    // deferral is not privileged, so it is not reserved.
    expect(entry.when).toBe('after_active_hours');
  });

  it('strips every active-hours override name from mcp_tool_call tool_params', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'mcp_tool_call',
        payload: {
          tool_name: 'manage_windows_update',
          tool_params: { ...overrideBag(), action: 'set_active_hours', start_hour: 9 },
        },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.tool_params).toEqual({ action: 'set_active_hours', start_hour: 9 });
  });

  it('stamps auditCorrelationId when ctx.correlationId is set', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor({ correlationId: 'corr_xyz' }),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.auditCorrelationId).toBe('corr_xyz');
  });

  it('omits auditCorrelationId when ctx.correlationId is not provided', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(entry, 'auditCorrelationId')).toBe(false);
  });

  it('mints a unique commandId derived from the now() override', async () => {
    const fake = buildFakeDb();
    const a = await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1_700_000_000_000 },
    );
    const b = await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1_700_000_000_001 },
    );
    expect(a.commandId).not.toBe(b.commandId);
    expect(a.commandId.startsWith('cmd_')).toBe(true);
    expect(b.commandId.startsWith('cmd_')).toBe(true);
  });
});

// per-type payload pass-through

describe('executeMachineCommand — per-type payload pass-through', () => {
  it('apply_display_topology forwards layout + applyId', async () => {
    const fake = buildFakeDb();
    const layout = { monitors: [{ id: 1, x: 0, y: 0 }] };
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'apply_display_topology',
        payload: { layout, applyId: 'apply_abc' },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.layout).toEqual(layout);
    expect(entry.applyId).toBe('apply_abc');
  });

  it('ack_display_topology forwards applyId', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      { type: 'ack_display_topology', payload: { applyId: 'apply_abc' } },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.applyId).toBe('apply_abc');
  });

  it('update_owlette forwards installer_url + checksum + version', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'update_owlette',
        payload: { ...PUBLISHED_UPDATE, deployment_id: 'dep_1' },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.installer_url).toBe('https://example.com/x.exe');
    expect(entry.checksum_sha256).toBe('abc');
    expect(entry.target_version).toBe('2.11.0');
    expect(entry.deployment_id).toBe('dep_1');
  });

  it('restart_process / start_process / stop_process / kill_process forward process_id + process_name', async () => {
    for (const type of ['restart_process', 'start_process', 'stop_process', 'kill_process'] as const) {
      const fake = buildFakeDb();
      await executeMachineCommand(
        ctxFor(),
        {
          type,
          payload: { process_id: 'p_1', process_name: 'TouchDesigner.exe' },
        },
        { db: fake.db, now: () => 1 },
      );
      const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
      expect(entry.process_id).toBe('p_1');
      expect(entry.process_name).toBe('TouchDesigner.exe');
      expect(entry.type).toBe(type);
    }
  });

  it('set_launch_mode forwards process_name, mode, and schedules', async () => {
    const fake = buildFakeDb();
    const schedules = [{ days: ['mon'], ranges: [{ start: '09:00', stop: '17:00' }] }];
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'set_launch_mode',
        payload: { process_name: 'TouchDesigner.exe', mode: 'scheduled', schedules },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.process_name).toBe('TouchDesigner.exe');
    expect(entry.mode).toBe('scheduled');
    expect(entry.schedules).toEqual(schedules);
  });

  it('mcp_tool_call forwards hoot tool envelope fields', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'mcp_tool_call',
        payload: {
          tool_name: 'get_system_info',
          tool_params: {},
          chat_id: 'chat_1',
          timeout_seconds: 45,
        },
      },
      { db: fake.db, now: () => 1 },
    );
    const entry = Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
    expect(entry.tool_name).toBe('get_system_info');
    expect(entry.tool_params).toEqual({});
    expect(entry.chat_id).toBe('chat_1');
    expect(entry.timeout_seconds).toBe(45);
  });
});

// audit emission

describe('executeMachineCommand — audit emission', () => {
  it('emits machine_command_dispatched with the command type + machine id', async () => {
    const fake = buildFakeDb();
    const result = await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1 },
    );
    expect(mockedEmit).toHaveBeenCalledTimes(1);
    expect(mockedEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'machine_command_dispatched',
        siteId: SITE,
        actor: 'user:user_42',
        targetId: result.commandId,
        attributes: expect.objectContaining({
          commandType: 'reboot_machine',
          method: 'POST',
          machineId: MACHINE,
        }),
      }),
    );
  });

  it('does not emit when validation fails (no write happened)', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'format_drive', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toThrow(ExecuteMachineCommandError);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  it('does not emit when machine is offline (no write happened)', async () => {
    const fake = buildFakeDb({ online: false });
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'reboot_machine', payload: {} },
        { db: fake.db },
      ),
    ).rejects.toThrow(ExecuteMachineCommandError);
    expect(mockedEmit).not.toHaveBeenCalled();
  });
});

// active-hours override (active-hours-guard task 2.3)

describe('executeMachineCommand — active-hours override', () => {
  function entryOf(fake: FakeDb): Record<string, unknown> {
    return Object.values(fake.setCalls[0].payload)[0] as Record<string, unknown>;
  }

  it('writes the trimmed reason with approvedBy = the user actor, and audits it', async () => {
    const fake = buildFakeDb();
    const result = await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {}, activeHoursOverride: { reason: '  show is over  ' } },
      { db: fake.db, now: () => 1 },
    );
    expect(entryOf(fake).activeHoursOverride).toEqual({
      reason: 'show is over',
      approvedBy: 'user:user_42',
    });
    expect(mockedEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: result.commandId,
        attributes: expect.objectContaining({
          activeHoursOverride: true,
          activeHoursOverrideReason: 'show is over',
        }),
      }),
    );
  });

  it('uses the apiKey actor as approvedBy', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor({ auditActor: 'apiKey:key_test_1' }),
      { type: 'shutdown_machine', payload: {}, activeHoursOverride: { reason: 'maintenance' } },
      { db: fake.db, now: () => 1 },
    );
    expect(entryOf(fake).activeHoursOverride).toEqual({
      reason: 'maintenance',
      approvedBy: 'apiKey:key_test_1',
    });
  });

  it('the typed override wins over one smuggled in the payload', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      {
        type: 'reboot_machine',
        payload: { activeHoursOverride: { reason: 'x', approvedBy: 'user:attacker' } },
        activeHoursOverride: { reason: 'mine' },
      },
      { db: fake.db, now: () => 1 },
    );
    expect(entryOf(fake).activeHoursOverride).toEqual({ reason: 'mine', approvedBy: 'user:user_42' });
  });

  it.each(['system:hoot', 'system:talon', ''])(
    'refuses an override from the %p actor and writes nothing',
    async (auditActor) => {
      const fake = buildFakeDb();
      await expect(
        executeMachineCommand(
          ctxFor({ auditActor }),
          { type: 'reboot_machine', payload: {}, activeHoursOverride: { reason: 'show is over' } },
          { db: fake.db },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'active_hours_override_not_allowed' });
      expect(fake.setCalls).toHaveLength(0);
      expect(mockedEmit).not.toHaveBeenCalled();
    },
  );

  it('refuses an override from a granted machine (machine:x) and writes nothing (ADR 0017)', async () => {
    const fake = buildFakeDb();
    const auditActor = machineAuditActor('x');
    expect(auditActor).toBe('machine:x');
    await expect(
      executeMachineCommand(
        ctxFor({
          actor: { type: 'machine', siteId: SITE, machineId: 'x', maxTier: 3, machineIds: null },
          auditActor,
        }),
        { type: 'reboot_machine', payload: {}, activeHoursOverride: { reason: 'show is over' } },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'active_hours_override_not_allowed' });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty reason', { reason: '' }],
    ['a blank reason', { reason: '   ' }],
    ['an over-long reason', { reason: 'x'.repeat(501) }],
    ['a non-string reason', { reason: 42 }],
    ['an unknown key', { reason: 'ok', approvedBy: 'user:attacker' }],
  ])('rejects %s with 400 and writes nothing', async (_label, override) => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { type: 'reboot_machine', payload: {}, activeHoursOverride: override as any },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_failed' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('accepts a 500-character reason', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      { type: 'reboot_machine', payload: {}, activeHoursOverride: { reason: 'x'.repeat(500) } },
      { db: fake.db, now: () => 1 },
    );
    expect((entryOf(fake).activeHoursOverride as { reason: string }).reason).toHaveLength(500);
  });

  it('without an override the envelope and the audit carry none', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor({ auditActor: 'system:hoot' }),
      { type: 'reboot_machine', payload: {} },
      { db: fake.db, now: () => 1 },
    );
    expect(entryOf(fake)).not.toHaveProperty('activeHoursOverride');
    const attributes = mockedEmit.mock.calls[0][0].attributes;
    expect(attributes).not.toHaveProperty('activeHoursOverride');
    expect(attributes).not.toHaveProperty('activeHoursOverrideReason');
  });
});

describe('parseActiveHoursOverride', () => {
  it('treats undefined and null as no override', () => {
    expect(parseActiveHoursOverride(undefined)).toEqual({ ok: true });
    expect(parseActiveHoursOverride(null)).toEqual({ ok: true });
  });

  it('trims the reason', () => {
    expect(parseActiveHoursOverride({ reason: ' late show ' })).toEqual({
      ok: true,
      override: { reason: 'late show' },
    });
  });

  it.each([true, 'reason', 1, ['reason']])('rejects the non-object %p', (value) => {
    expect(parseActiveHoursOverride(value)).toMatchObject({ ok: false });
  });
});

describe('resolveActiveHoursOverride', () => {
  it('stamps the approving person on the trimmed reason', () => {
    expect(resolveActiveHoursOverride({ reason: ' late show ' }, 'user:u1')).toEqual({
      ok: true,
      override: { reason: 'late show', approvedBy: 'user:u1' },
    });
    expect(resolveActiveHoursOverride({ reason: 'late show' }, 'apiKey:k1')).toEqual({
      ok: true,
      override: { reason: 'late show', approvedBy: 'apiKey:k1' },
    });
  });

  it.each(['system:hoot', 'system:talon', 'machine:x', 'user:', ''])('refuses an override from the %p actor', (actor) => {
    expect(resolveActiveHoursOverride({ reason: 'late show' }, actor)).toMatchObject({
      ok: false,
      code: 'active_hours_override_not_allowed',
    });
  });

  it('needs no person when there is no override', () => {
    expect(resolveActiveHoursOverride(undefined, 'system:hoot')).toEqual({ ok: true });
    expect(resolveActiveHoursOverride(null, 'system:hoot')).toEqual({ ok: true });
  });

  it('reports a malformed override as a validation error, whoever sent it', () => {
    expect(resolveActiveHoursOverride({ reason: '  ' }, 'system:hoot')).toMatchObject({
      ok: false,
      code: 'validation_failed',
    });
  });
});

// plan gate: remote commands need the site's owlette.control

describe('executeMachineCommand — plan gate', () => {
  const ENV_KEYS = ['PLAN_ENFORCEMENT', 'TRIDANT_API_URL', 'TRIDANT_LICENSE_KEY'] as const;
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  const FREE = {
    ok: true,
    resolved: false,
    standing: 'expired',
    inGoodStanding: false,
    ent: { 'owlette.machines': '1', 'owlette.sites': '1', 'owlette.control': '0', 'owlette.hoot': '0' },
    epoch: 0,
  };
  const CORE = { ...FREE, resolved: true, standing: 'active', ent: { ...FREE.ent, 'owlette.control': '1' } };
  const PLAN_FREE_TYPES = ['update_owlette', 'cancel_reboot', 'dismiss_reboot_pending', 'cancel_mcp_tool'];

  function enforce(): void {
    process.env.PLAN_ENFORCEMENT = 'on';
    process.env.TRIDANT_API_URL = 'https://tridant.test';
    process.env.TRIDANT_LICENSE_KEY = 'test-key';
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    mockGetSiteEntitlements.mockResolvedValue(FREE);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('enforcement off: queues a gated type without reading anything for the plan', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
    expect(mockGetSiteEntitlements).not.toHaveBeenCalled();
    expect(mockAdminCollection).not.toHaveBeenCalled();
  });

  for (const type of [...ALLOWED_COMMAND_TYPES].filter((t) => !PLAN_FREE_TYPES.includes(t)).sort()) {
    it(`free: refuses ${type} with 402 plan_required and writes nothing`, async () => {
      enforce();
      const fake = buildFakeDb();
      // hoot's tool calls are hoot's (pro); every other gated type is control (core).
      const entitlement = type === 'mcp_tool_call' ? 'owlette.hoot' : 'owlette.control';
      await expect(
        executeMachineCommand(ctxFor(), { type, payload: {} }, { db: fake.db }),
      ).rejects.toMatchObject({
        name: 'ExecuteMachineCommandError',
        status: 402,
        code: 'plan_required',
        detail: PLAN_REQUIRED_DETAIL[entitlement],
        entitlement,
      });
      expect(mockGetSiteEntitlements).toHaveBeenCalledWith(SITE);
      expect(fake.setCalls).toHaveLength(0);
      expect(mockedEmit).not.toHaveBeenCalled();
    });
  }

  for (const type of PLAN_FREE_TYPES) {
    it(`free: still queues ${type}`, async () => {
      enforce();
      const fake = buildFakeDb();
      const payload = type === 'update_owlette' ? PUBLISHED_UPDATE : {};
      const result = await executeMachineCommand(ctxFor(), { type, payload }, { db: fake.db });
      expect(result.commandId).toMatch(/^cmd_/);
      expect(fake.setCalls).toHaveLength(1);
      expect(mockGetSiteEntitlements).not.toHaveBeenCalled();
    });
  }

  it('core: queues a control type', async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue(CORE);
    const fake = buildFakeDb();
    await executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
  });

  it('core: refuses a hoot tool call on owlette.hoot', async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue(CORE);
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(ctxFor(), { type: 'mcp_tool_call', payload: {} }, { db: fake.db }),
    ).rejects.toMatchObject({ status: 402, code: 'plan_required', entitlement: 'owlette.hoot' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('free: a display route still needs owlette.control', async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue({ ...CORE, ent: { ...CORE.ent, 'owlette.control': '0' } });
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'mcp_tool_call', payload: { tool_name: 'get_display_modes', tool_params: {} } },
        { db: fake.db, displayRoute: true },
      ),
    ).rejects.toMatchObject({ status: 402, code: 'plan_required', entitlement: 'owlette.control' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it("core: queues a display route's tool call on owlette.control, with no hoot in the plan", async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue(CORE);
    const fake = buildFakeDb();
    await executeMachineCommand(
      ctxFor(),
      { type: 'mcp_tool_call', payload: { tool_name: 'get_display_modes', tool_params: {} } },
      { db: fake.db, displayRoute: true },
    );
    expect(fake.setCalls).toHaveLength(1);
  });

  it('pro: queues a hoot tool call', async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue({ ...CORE, ent: { ...CORE.ent, 'owlette.hoot': '1' } });
    const fake = buildFakeDb();
    await executeMachineCommand(ctxFor(), { type: 'mcp_tool_call', payload: { tool_name: 'get_system_info' } }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
  });

  it('fails open when tridant is unreachable', async () => {
    enforce();
    mockGetSiteEntitlements.mockResolvedValue({ ok: false, reason: 'unreachable' });
    const fake = buildFakeDb();
    await executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
  });

  it('validates the input before resolving the plan', async () => {
    enforce();
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(ctxFor(), { type: 'format_drive', payload: {} }, { db: fake.db }),
    ).rejects.toMatchObject({ status: 400, code: 'unsupported_command_type' });
    expect(mockGetSiteEntitlements).not.toHaveBeenCalled();
  });
});

describe('executeMachineCommand — update_owlette takes only a published installer', () => {
  const ACTORS = ['user:user_42', 'apiKey:key_1', 'system:talon_runner'];
  const OLD_VERSION = {
    version: '2.10.0',
    files: { macos_arm64: { download_url: 'https://example.com/old.pkg', checksum_sha256: 'DEF' } },
  };

  function update(payload: Record<string, unknown>, auditActor: string, fake: FakeDb) {
    return executeMachineCommand(
      ctxFor({ auditActor }),
      { type: 'update_owlette', payload },
      { db: fake.db, now: () => 1 },
    );
  }

  describe.each(ACTORS)('as %s', (auditActor) => {
    it('queues the latest version', async () => {
      const fake = buildFakeDb();
      await update(PUBLISHED_UPDATE, auditActor, fake);
      expect(fake.setCalls).toHaveLength(1);
    });

    it.each([
      ['another url', { ...PUBLISHED_UPDATE, installer_url: 'https://other.example/x.exe' }],
      ['another hash', { ...PUBLISHED_UPDATE, checksum_sha256: 'f'.repeat(64) }],
      ['no url', { checksum_sha256: 'abc', target_version: '2.11.0' }],
      ['no hash', { installer_url: 'https://example.com/x.exe', target_version: '2.11.0' }],
      ['a version nobody published', { ...PUBLISHED_UPDATE, target_version: '9.9.9' }],
      ['a malformed version', { ...PUBLISHED_UPDATE, target_version: '../../latest' }],
    ])('refuses %s and queues nothing', async (_label, payload) => {
      const fake = buildFakeDb();
      await expect(update(payload, auditActor, fake)).rejects.toMatchObject({
        status: 403,
        code: 'installer_not_published',
      });
      expect(fake.setCalls).toHaveLength(0);
      expect(mockedEmit).not.toHaveBeenCalled();
    });
  });

  it('with no target_version, compares against latest', async () => {
    const fake = buildFakeDb();
    await update(
      { installer_url: PUBLISHED_UPDATE.installer_url, checksum_sha256: PUBLISHED_UPDATE.checksum_sha256 },
      'user:user_42',
      fake,
    );
    expect(fake.setCalls).toHaveLength(1);
  });

  it('accepts an older published version on any platform, in either hash case', async () => {
    const fake = buildFakeDb(
      live(),
      {
        'installer_metadata/latest': PUBLISHED_INSTALLER,
        'installer_metadata/data/versions/2.10.0': OLD_VERSION,
      },
    );
    await update(
      { installer_url: 'https://example.com/old.pkg', checksum_sha256: 'def', target_version: '2.10.0' },
      'user:user_42',
      fake,
    );
    expect(fake.setCalls).toHaveLength(1);
  });

  it('refuses a deleted version', async () => {
    const fake = buildFakeDb(
      live(),
      {
        'installer_metadata/latest': PUBLISHED_INSTALLER,
        'installer_metadata/data/versions/2.10.0': { ...OLD_VERSION, deletedAt: 5 },
      },
    );
    await expect(
      update(
        { installer_url: 'https://example.com/old.pkg', checksum_sha256: 'def', target_version: '2.10.0' },
        'user:user_42',
        fake,
      ),
    ).rejects.toMatchObject({ status: 403, code: 'installer_not_published' });
  });

  it('refuses a file another version published, named under the wrong version', async () => {
    const fake = buildFakeDb(
      live(),
      {
        'installer_metadata/latest': PUBLISHED_INSTALLER,
        'installer_metadata/data/versions/2.11.0': PUBLISHED_INSTALLER,
        'installer_metadata/data/versions/2.10.0': OLD_VERSION,
      },
    );
    await expect(
      update({ ...PUBLISHED_UPDATE, target_version: '2.10.0' }, 'user:user_42', fake),
    ).rejects.toMatchObject({ code: 'installer_not_published' });
  });

  it('a legacy record with flat windows fields still matches', async () => {
    const legacy = { version: '2.11.0', download_url: PUBLISHED_UPDATE.installer_url, checksum_sha256: 'abc' };
    const fake = buildFakeDb(
      live(),
      {
        'installer_metadata/latest': legacy,
        'installer_metadata/data/versions/2.11.0': legacy,
      },
    );
    await update(PUBLISHED_UPDATE, 'user:user_42', fake);
    expect(fake.setCalls).toHaveLength(1);
  });

  it('an unrelated command reads no installer metadata', async () => {
    const fake = buildFakeDb(live(), {});
    await executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
  });
});

describe("executeMachineCommand — the machine's hoot switch", () => {
  it('the display routes open the hoot switch for the display tools and no other', async () => {
    const fake = buildFakeDb({ ...live(), cortexEnabled: false });
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'mcp_tool_call', payload: { tool_name: 'get_system_info' } },
        { db: fake.db, displayRoute: true },
      ),
    ).rejects.toMatchObject({ status: 423, code: 'hoot_disabled' });
    expect(fake.setCalls).toHaveLength(0);
  });

  it("queues a display route's tool call while hoot is off on the machine", async () => {
    const fake = buildFakeDb({ ...live(), cortexEnabled: false });
    await executeMachineCommand(
      ctxFor(),
      { type: 'mcp_tool_call', payload: { tool_name: 'get_display_layout', tool_params: {} } },
      { db: fake.db, displayRoute: true },
    );
    expect(fake.setCalls).toHaveLength(1);
  });

  it.each(['user:user_42', 'apiKey:key_1', 'system:hoot_autonomous'])(
    'refuses a tool call from %s while hoot is off on the machine',
    async (auditActor) => {
      const fake = buildFakeDb({ ...live(), cortexEnabled: false });
      await expect(
        executeMachineCommand(
          ctxFor({ auditActor }),
          { type: 'mcp_tool_call', payload: { tool_name: 'get_system_info' } },
          { db: fake.db },
        ),
      ).rejects.toMatchObject({ status: 423, code: 'hoot_disabled' });
      expect(fake.setCalls).toHaveLength(0);
      expect(mockedEmit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['cancel_mcp_tool', { target_command_id: 'cmd_1' }],
    ['reboot_machine', {}],
  ])('still queues %s, which is not a tool call', async (type, payload) => {
    const fake = buildFakeDb({ ...live(), cortexEnabled: false });
    await executeMachineCommand(ctxFor(), { type, payload }, { db: fake.db });
    expect(fake.setCalls).toHaveLength(1);
  });

  it('runs the call when the field is absent or true', async () => {
    for (const machine of [live(), { ...live(), cortexEnabled: true }]) {
      const fake = buildFakeDb(machine);
      await executeMachineCommand(
        ctxFor(),
        { type: 'mcp_tool_call', payload: { tool_name: 'get_system_info' } },
        { db: fake.db },
      );
      expect(fake.setCalls).toHaveLength(1);
    }
  });
});

describe('executeMachineCommand — tool call audit', () => {
  it('records the tool name, parameter names and a keyed hash for any actor, never the values', async () => {
    const fake = buildFakeDb();
    const params = { command: 'not-for-the-log' };
    await executeMachineCommand(
      ctxFor({ auditActor: 'system:hoot_autonomous' }),
      { type: 'mcp_tool_call', payload: { tool_name: 'run_command', tool_params: params } },
      { db: fake.db },
    );
    const row = mockedEmit.mock.calls[0][0];
    expect(row.attributes).toMatchObject({
      toolName: 'run_command',
      paramNames: ['command'],
      paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    // a site admin reads the row, so a plain hash of a short value could be guessed back
    expect(row.attributes?.paramsHash).not.toBe(toolCallHash('run_command', params));
    expect(JSON.stringify(row)).not.toContain('not-for-the-log');
  });

  it('refuses an unknown tool name before it writes a row or queues anything', async () => {
    const fake = buildFakeDb();
    await expect(
      executeMachineCommand(
        ctxFor(),
        { type: 'mcp_tool_call', payload: { tool_name: 'x'.repeat(500) } },
        { db: fake.db },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'tool_params_invalid' });
    expect(mockedEmit).not.toHaveBeenCalled();
    expect(fake.setCalls).toHaveLength(0);
  });

  it('adds neither field to any other command', async () => {
    const fake = buildFakeDb();
    await executeMachineCommand(ctxFor(), { type: 'reboot_machine', payload: {} }, { db: fake.db });
    expect(mockedEmit.mock.calls[0][0].attributes).not.toHaveProperty('toolName');
    expect(mockedEmit.mock.calls[0][0].attributes).not.toHaveProperty('paramsHash');
  });
});

// a superadmin reaches every site without a member row, and queues only the allowlist there (adr 0021)
describe('a person without a member row on the site', () => {
  const NON_MEMBER: Actor = { type: 'user', userId: 'super-uid', role: 'superadmin', siteRoles: {} };
  const asNonMember = () => ctxFor({ actor: NON_MEMBER, auditActor: 'user:super-uid' });

  it.each([
    ['update_owlette', PUBLISHED_UPDATE],
    ['reboot_machine', {}],
    ['cancel_reboot', {}],
    ['dismiss_reboot_pending', {}],
    ['restart_process', { process_name: 'TouchDesigner' }],
    ['start_process', { process_name: 'TouchDesigner' }],
    ['stop_process', { process_name: 'TouchDesigner' }],
    ['kill_process', { process_name: 'TouchDesigner' }],
    ['cancel_mcp_tool', { target_command_id: 'cmd_1' }],
    ['mcp_tool_call', { tool_name: 'get_system_info', tool_params: {} }],
  ])('queues %s', async (type, payload) => {
    const fake = buildFakeDb();
    await expect(executeMachineCommand(asNonMember(), { type, payload }, { db: fake.db })).resolves.toHaveProperty('commandId');
    expect(fake.setCalls).toHaveLength(1);
  });

  it.each([
    ['shutdown_machine', {}],
    ['set_launch_mode', { process_name: 'TouchDesigner', mode: 'off' }],
    ['apply_display_topology', {}],
    ['mcp_tool_call', { tool_name: 'clean_disk_space', tool_params: {} }],
    ['mcp_tool_call', { tool_name: 'run_powershell', tool_params: { script: 'whoami' } }],
  ])('refuses %s with 403 members_only and queues nothing', async (type, payload) => {
    const fake = buildFakeDb();
    await expect(executeMachineCommand(asNonMember(), { type, payload }, { db: fake.db })).rejects.toMatchObject({
      status: 403,
      code: 'members_only',
      detail: MEMBERS_ONLY_CHANGE,
    });
    expect(fake.setCalls).toHaveLength(0);
    expect(mockedEmit).not.toHaveBeenCalled();
  });

  it.each([
    ['capture_screenshot', {}],
    ['mcp_tool_call', { tool_name: 'capture_screenshot', tool_params: {} }],
  ])('refuses %s as a screen, which is for members', async (type, payload) => {
    const fake = buildFakeDb();
    await expect(executeMachineCommand(asNonMember(), { type, payload }, { db: fake.db })).rejects.toMatchObject({
      status: 403,
      code: 'members_only',
      detail: SCREENS_MEMBERS_ONLY,
    });
    expect(fake.setCalls).toHaveLength(0);
  });

  it('holds no member, system or machine actor to it', () => {
    const system: Actor = { type: 'system', name: 'cortex_autonomous', siteId: SITE };
    const machine: Actor = { type: 'machine', siteId: SITE, machineId: 'x', maxTier: 3, machineIds: null };
    for (const actor of [USER_ACTOR, system, machine]) {
      expect(nonMemberCommandRefusal(actor, SITE, 'shutdown_machine', {})).toBeNull();
    }
  });
});
