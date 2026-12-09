/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * Render tests for the display layout panel's auto-restore UI: the toggle's permission gate and
 * disabled branches, the setAutoRestore call, the admin/read-only fork of the breaker banner, and
 * the breaker reset button.
 *
 * Peer hooks (useDisplayDraft, useDisplayModes, useDisplayEventFeed, useCommandOutcome) are mocked
 * inert so the controlled mocks below are the single source of truth — no real Firestore or
 * sessionStorage.
 */

import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AssignedLayout,
  DisplayAutoRestoreState,
  DisplayProfile,
  MonitorInfo,
} from '@/hooks/useDisplayState';

// Mocks — set up before importing the component under test.
// Keep the pure helpers real; only `useDisplayState` becomes a controllable mock.
jest.mock('@/hooks/useDisplayState', () => {
  const actual = jest.requireActual('@/hooks/useDisplayState');
  return {
    ...actual,
    useDisplayState: jest.fn(),
  };
});

jest.mock('@/hooks/useDisplayActions', () => ({
  useDisplayActions: jest.fn(),
}));

jest.mock('@/hooks/useCommandResult', () => ({
  useCommandOutcome: jest.fn(),
}));

jest.mock('@/hooks/useDisplayDraft', () => ({
  useDisplayDraft: jest.fn(),
}));

jest.mock('@/hooks/useDisplayModes', () => ({
  useDisplayModes: jest.fn(),
}));

jest.mock('@/hooks/useDisplayEventFeed', () => ({
  useDisplayEventFeed: jest.fn(),
}));

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: jest.fn(),
}));

jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

// Stubs for heavy children — jsdom can't satisfy their canvas/DOM-measurement code.
jest.mock('@/components/charts/DisplayCanvas', () => ({
  DisplayCanvas: () => <div data-testid="display-canvas-stub" />,
}));
jest.mock('@/components/charts/DisplayMonitorTable', () => ({
  DisplayMonitorTable: () => <div data-testid="display-monitor-table-stub" />,
}));
jest.mock('@/components/charts/DisplayEditorDialog', () => ({
  DisplayEditorDialog: () => null,
}));
jest.mock('@/components/ConfirmDialog', () => ({
  __esModule: true,
  default: ({
    open,
    title,
    confirmText,
    onConfirm,
  }: {
    open: boolean;
    title: string;
    confirmText: string;
    onConfirm: () => void | Promise<void>;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <button onClick={onConfirm}>{confirmText}</button>
      </div>
    ) : null,
}));

import { DisplayLayoutPanel } from '@/components/charts/DisplayLayoutPanel';
import { useDisplayState } from '@/hooks/useDisplayState';
import { useDisplayActions } from '@/hooks/useDisplayActions';
import { useCommandOutcome, type CommandOutcome } from '@/hooks/useCommandResult';
import { useDisplayDraft } from '@/hooks/useDisplayDraft';
import { useDisplayModes } from '@/hooks/useDisplayModes';
import { useDisplayEventFeed } from '@/hooks/useDisplayEventFeed';
import { useAuth } from '@/contexts/AuthContext';
import { TooltipProvider } from '@/components/ui/tooltip';

const mockedUseDisplayState = useDisplayState as jest.MockedFunction<typeof useDisplayState>;
const mockedUseDisplayActions = useDisplayActions as jest.MockedFunction<typeof useDisplayActions>;
const mockedUseCommandOutcome = useCommandOutcome as jest.MockedFunction<typeof useCommandOutcome>;
const mockedUseDisplayDraft = useDisplayDraft as jest.MockedFunction<typeof useDisplayDraft>;
const mockedUseDisplayModes = useDisplayModes as jest.MockedFunction<typeof useDisplayModes>;
const mockedUseDisplayEventFeed = useDisplayEventFeed as jest.MockedFunction<typeof useDisplayEventFeed>;
const mockedUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;

function makeMonitor(overrides: Partial<MonitorInfo> = {}): MonitorInfo {
  return {
    id: 'monitor-1',
    edidHash: 'hash-1',
    manufacturerId: 'DEL',
    productCode: '1234',
    serialNumber: 'SN-1',
    friendlyName: 'Dell U2723QE',
    position: { x: 0, y: 0 },
    resolution: { width: 3840, height: 2160 },
    refreshHz: 60,
    rotation: 0,
    scalePct: 100,
    primary: true,
    connectionType: 'dp',
    adapterLuid: 'luid-1',
    targetId: 1,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<DisplayProfile> = {}): DisplayProfile {
  return {
    schemaVersion: 1,
    signatureHash: 'sig-abc',
    capturedAt: 1_700_000_000_000,
    monitors: [makeMonitor()],
    mosaicActive: false,
    ...overrides,
  };
}

function makeAssigned(overrides: Partial<AssignedLayout> = {}): AssignedLayout {
  return {
    monitors: [makeMonitor()],
    capturedAt: 1_700_000_000_000,
    capturedBy: 'admin@example.com',
    ...overrides,
  };
}

function makeAutoRestore(
  overrides: Partial<DisplayAutoRestoreState> = {},
): DisplayAutoRestoreState {
  return {
    enabled: false,
    circuitBreaker: { tripped: false, failures: 0 },
    ...overrides,
  };
}

// the caller's member row on site-a: its role, and its machine scope (null = whole site)
interface Access {
  role: 'owner' | 'admin' | 'member';
  machineIds: string[] | null;
}
const SITE_ADMIN: Access = { role: 'admin', machineIds: null };
const MEMBER: Access = { role: 'member', machineIds: null };

interface SetupOptions {
  access?: Access;
  userEmail?: string | null;
  hasAssignedLayout?: boolean;
  hasLiveProfile?: boolean;
  mosaicActive?: boolean;
  remoteApplyEnabled?: boolean;
  autoRestore?: Partial<DisplayAutoRestoreState>;
}

interface SetupResult {
  setAutoRestore: jest.Mock;
  resetAutoRestoreBreaker: jest.Mock;
  captureLayout: jest.Mock;
  applyLayout: jest.Mock;
  ackLayout: jest.Mock;
  clearLayout: jest.Mock;
  enumerateDisplayModes: jest.Mock;
  testDisplayApply: jest.Mock;
  setRemoteApplyEnabled: jest.Mock;
}

/** Wire all six mocked hooks to a controlled state; returns the action spies. */
function setup(options: SetupOptions = {}): SetupResult {
  const {
    access = SITE_ADMIN,
    userEmail = 'admin@example.com',
    hasAssignedLayout = true,
    hasLiveProfile = true,
    mosaicActive = false,
    remoteApplyEnabled = true,
    autoRestore = {},
  } = options;

  // mirrors AuthContext: isSiteAdmin needs the whole site, isMachineAdmin the
  // machine in scope, so a panel gated on the wrong one fails the scoped cases.
  // Only `isMachineAdmin` and `user.email` are consumed; cast the partial past AuthContextType.
  const admin = access.role !== 'member';
  mockedUseAuth.mockReturnValue({
    isSiteAdmin: (siteId: string) => siteId === 'site-a' && admin && access.machineIds === null,
    isMachineAdmin: (siteId: string, machineId: string) =>
      siteId === 'site-a' &&
      admin &&
      (access.machineIds === null || access.machineIds.includes(machineId)),
    user: userEmail ? ({ email: userEmail } as never) : null,
  } as unknown as ReturnType<typeof useAuth>);

  mockedUseDisplayState.mockReturnValue({
    profile: hasLiveProfile ? makeProfile({ mosaicActive }) : null,
    assigned: hasAssignedLayout ? makeAssigned() : null,
    autoRestore: makeAutoRestore(autoRestore),
    remoteApplyEnabled,
    loading: false,
    error: null,
  });

  mockedUseDisplayDraft.mockReturnValue({
    draft: null,
    isDirty: false,
    updateMonitor: jest.fn(),
    shiftSecondariesBy: jest.fn(),
    resetToAssigned: jest.fn(),
    resetToLive: jest.fn(),
    clearDraft: jest.fn(),
  });

  mockedUseDisplayModes.mockReturnValue({
    catalogue: null,
    loading: false,
    error: null,
  });

  mockedUseDisplayEventFeed.mockReturnValue({
    events: [],
    loading: false,
    error: null,
  });

  // No self-test dispatched by default: null reads as "nothing pending".
  mockedUseCommandOutcome.mockReturnValue(null);

  const setAutoRestore = jest.fn().mockResolvedValue(undefined);
  const resetAutoRestoreBreaker = jest.fn().mockResolvedValue(undefined);
  const captureLayout = jest.fn().mockResolvedValue(undefined);
  const applyLayout = jest.fn().mockResolvedValue({ commandId: 'cmd', applyId: 'apply' });
  const ackLayout = jest.fn().mockResolvedValue('ack');
  const clearLayout = jest.fn().mockResolvedValue(undefined);
  const enumerateDisplayModes = jest.fn().mockResolvedValue('enum');
  const testDisplayApply = jest.fn().mockResolvedValue('test-cmd');
  const setRemoteApplyEnabled = jest.fn().mockResolvedValue(undefined);

  mockedUseDisplayActions.mockReturnValue({
    captureLayout,
    clearLayout,
    applyLayout,
    ackLayout,
    testDisplayApply,
    enumerateDisplayModes,
    setRemoteApplyEnabled,
    setAutoRestore,
    resetAutoRestoreBreaker,
    applying: false,
  });

  return {
    setAutoRestore,
    resetAutoRestoreBreaker,
    captureLayout,
    applyLayout,
    ackLayout,
    clearLayout,
    enumerateDisplayModes,
    testDisplayApply,
    setRemoteApplyEnabled,
  };
}

// Mirrors layout.tsx: without TooltipProvider every render throws on the panel's Radix tooltips.
function panelElement(capabilities?: Record<string, number>, machineId = 'machine-1', controlLocked?: boolean, isOwner = false) {
  return (
    <TooltipProvider>
      <DisplayLayoutPanel
        machineId={machineId}
        machineName="Lobby Display"
        siteId="site-a"
        capabilities={capabilities}
        controlLocked={controlLocked}
        planSite={{ siteId: 'site-a', isOwner }}
        onClose={jest.fn()}
      />
    </TooltipProvider>
  );
}

function renderPanel(capabilities?: Record<string, number>) {
  return render(panelElement(capabilities));
}

describe('DisplayLayoutPanel — auto-restore UI', () => {
  it('renders the toggle for an admin of the machine', () => {
    setup({ access: SITE_ADMIN });
    renderPanel();
    expect(screen.getByTestId('display-auto-restore-toggle')).toBeInTheDocument();
    expect(screen.getByText('auto-restore')).toBeInTheDocument();
  });

  it('hides the toggle from a member', () => {
    setup({ access: MEMBER });
    renderPanel();
    expect(screen.queryByTestId('display-auto-restore-toggle')).not.toBeInTheDocument();
    expect(screen.queryByText('auto-restore')).not.toBeInTheDocument();
  });

  it('toggle calls setAutoRestore(true, userEmail) when initially disabled', async () => {
    const user = userEvent.setup();
    const { setAutoRestore } = setup({
      access: SITE_ADMIN,
      userEmail: 'admin@example.com',
      autoRestore: { enabled: false },
    });
    renderPanel();

    await user.click(screen.getByTestId('display-auto-restore-toggle'));

    expect(setAutoRestore).toHaveBeenCalledTimes(1);
    expect(setAutoRestore).toHaveBeenCalledWith(true, 'admin@example.com');
  });

  it('toggle calls setAutoRestore(false, userEmail) when initially enabled', async () => {
    const user = userEvent.setup();
    const { setAutoRestore } = setup({
      access: SITE_ADMIN,
      userEmail: 'admin@example.com',
      autoRestore: { enabled: true },
    });
    renderPanel();

    await user.click(screen.getByTestId('display-auto-restore-toggle'));

    expect(setAutoRestore).toHaveBeenCalledTimes(1);
    expect(setAutoRestore).toHaveBeenCalledWith(false, 'admin@example.com');
  });

  it('toggle is disabled when no assigned layout exists', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: false });
    renderPanel();
    const toggle = screen.getByTestId('display-auto-restore-toggle');
    // Assert the DOM `disabled` prop, not Radix's data-disabled attr — the former is what the
    // user actually hits.
    expect(toggle).toBeDisabled();
  });

  it('reads off with no assigned layout even when auto-restore is stored on', () => {
    // a layout cleared before clear turned auto-restore off left the flag on; the agent has
    // nothing to restore to, so the switch and the "auto" chip must not claim it is on
    setup({ access: SITE_ADMIN, hasAssignedLayout: false, autoRestore: { enabled: true } });
    renderPanel();
    const toggle = screen.getByTestId('display-auto-restore-toggle');
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(screen.queryByTestId('display-auto-restore-status')).not.toBeInTheDocument();
  });

  it('toggle is disabled when nvidia mosaic is active', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, mosaicActive: true });
    renderPanel();
    expect(screen.getByTestId('display-auto-restore-toggle')).toBeDisabled();
  });

  it('toggle is disabled when remote display apply is off', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: false });
    renderPanel();
    expect(screen.getByTestId('display-auto-restore-toggle')).toBeDisabled();
  });

  it('renders an enable action when remote display apply is off', async () => {
    const user = userEvent.setup();
    const { setRemoteApplyEnabled } = setup({
      access: SITE_ADMIN,
      hasAssignedLayout: true,
      remoteApplyEnabled: false,
    });
    renderPanel();

    await user.click(screen.getByTestId('display-enable-remote-apply-button'));
    const dialog = screen.getByRole('dialog', {
      name: /enable restore/i,
    });
    expect(dialog).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /^enable restore$/i }));

    expect(setRemoteApplyEnabled).toHaveBeenCalledWith(true);
  });

  it('renders the admin breaker banner with a reset button when tripped for an admin of the machine', () => {
    setup({
      access: SITE_ADMIN,
      autoRestore: {
        enabled: true,
        circuitBreaker: {
          tripped: true,
          failures: 3,
          lastError: 'monitor disconnected',
        },
      },
    });
    renderPanel();

    expect(screen.getByTestId('display-auto-restore-breaker-banner')).toBeInTheDocument();
    expect(screen.getByTestId('display-auto-restore-reset-button')).toBeInTheDocument();
    // Banner carries the agent's last-error string so admins skip the events tab.
    expect(screen.getByText(/monitor disconnected/)).toBeInTheDocument();
    expect(
      screen.queryByTestId('display-auto-restore-breaker-readonly'),
    ).not.toBeInTheDocument();
  });

  it('renders the read-only breaker banner when tripped for a member', () => {
    setup({
      access: MEMBER,
      autoRestore: {
        enabled: true,
        circuitBreaker: {
          tripped: true,
          failures: 3,
          lastError: 'apply timeout',
        },
      },
    });
    renderPanel();

    expect(screen.getByTestId('display-auto-restore-breaker-readonly')).toBeInTheDocument();
    expect(
      screen.queryByTestId('display-auto-restore-breaker-banner'),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('display-auto-restore-reset-button')).not.toBeInTheDocument();
    expect(screen.getByText(/apply timeout/)).toBeInTheDocument();
  });

  it('renders no breaker banner when the breaker is not tripped', () => {
    setup({
      access: SITE_ADMIN,
      autoRestore: {
        enabled: true,
        circuitBreaker: { tripped: false, failures: 0 },
      },
    });
    renderPanel();

    expect(
      screen.queryByTestId('display-auto-restore-breaker-banner'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('display-auto-restore-breaker-readonly'),
    ).not.toBeInTheDocument();
  });

  it('reset button calls resetAutoRestoreBreaker', async () => {
    const user = userEvent.setup();
    const { resetAutoRestoreBreaker } = setup({
      access: SITE_ADMIN,
      autoRestore: {
        enabled: true,
        circuitBreaker: {
          tripped: true,
          failures: 3,
          lastError: 'monitor disconnected',
        },
      },
    });
    renderPanel();

    await user.click(screen.getByTestId('display-auto-restore-reset-button'));

    expect(resetAutoRestoreBreaker).toHaveBeenCalledTimes(1);
  });
});

// store, restore and clear are machine routes on MACHINE_CONFIG_WRITE, so a
// scoped admin acts on the machines in their scope and nowhere else.
describe('DisplayLayoutPanel — machine scope', () => {
  const WRITES = ['display-clear-button', 'display-recall-button', 'display-store-button'];

  // store shows on the live tab, clear on the stored tab, restore on both
  async function visibleWrites() {
    const user = userEvent.setup();
    const seen = new Set<string>();
    const collect = () => {
      for (const id of WRITES) if (screen.queryByTestId(id)) seen.add(id);
    };
    collect();
    await user.click(screen.getByRole('button', { name: 'stored' }));
    collect();
    return [...seen].sort();
  }

  it('gives a scoped admin of this machine store, restore and clear', async () => {
    setup({ access: { role: 'admin', machineIds: ['machine-1'] } });
    renderPanel({ displayRemoteApply: 1 });

    expect(await visibleWrites()).toEqual(WRITES);
  });

  it('gives a scoped admin whose access does not cover this machine none of them', async () => {
    setup({ access: { role: 'admin', machineIds: ['machine-2'] } });
    renderPanel({ displayRemoteApply: 1 });

    expect(await visibleWrites()).toEqual([]);
  });

  it('gives a member none of them', async () => {
    setup({ access: MEMBER });
    renderPanel({ displayRemoteApply: 1 });

    expect(await visibleWrites()).toEqual([]);
  });
});

describe('DisplayLayoutPanel — restore capability gate', () => {
  // `capabilities` arrives as a prop off the machines subscription. Anything
  // below displayRemoteApply 1 means the agent cannot dispatch the command, so
  // restore must stay disabled even with a stored layout and restore enabled.
  it('enables restore at displayRemoteApply 1', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    renderPanel({ displayRemoteApply: 1 });
    expect(screen.getByTestId('display-recall-button')).toBeEnabled();
  });

  it('disables restore when the agent reports the capability unsupported', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    renderPanel({ displayRemoteApply: 0 });
    expect(screen.getByTestId('display-recall-button')).toBeDisabled();
  });

  it('disables restore on an agent that sends no capabilities at all', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    renderPanel();
    expect(screen.getByTestId('display-recall-button')).toBeDisabled();
  });

  it('disables restore when the agent writes the capability as a non-number', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    // The map is agent-written and unvalidated, so the declared Record<string, number>
    // is a compile-time claim only — a string must not coerce into "supported".
    renderPanel({ displayRemoteApply: '1' } as unknown as Record<string, number>);
    expect(screen.getByTestId('display-recall-button')).toBeDisabled();
  });
});

describe('DisplayLayoutPanel — apply self-test', () => {
  // the outcome rides `useCommandOutcome`, scoped to the dispatched command id:
  // in-flight is "id set, no outcome yet", and dismiss clears the id (which drops
  // the subscription with it). mocks mirror the real hook: an outcome exists only
  // while its command id is set.
  const outcomeOnceDispatched = (outcome: CommandOutcome) =>
    mockedUseCommandOutcome.mockImplementation((_siteId, _machineId, commandId) =>
      commandId ? outcome : null,
    );

  it('disables the test button while the dispatched command is unresolved', async () => {
    const user = userEvent.setup();
    const { testDisplayApply } = setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    renderPanel();

    await user.click(screen.getByTestId('display-test-apply-button'));

    expect(testDisplayApply).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByTestId('display-test-apply-button')).toBeDisabled(),
    );
    expect(screen.queryByTestId('display-test-apply-result')).not.toBeInTheDocument();
  });

  it('renders the agent result and dismisses it', async () => {
    const user = userEvent.setup();
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    outcomeOnceDispatched({ status: 'completed', result: 'helper reachable' });
    renderPanel();

    await user.click(screen.getByTestId('display-test-apply-button'));

    const banner = await screen.findByTestId('display-test-apply-result');
    expect(banner).toHaveTextContent('helper reachable');
    expect(banner).toHaveAttribute('role', 'status');

    await user.click(within(banner).getByRole('button', { name: 'dismiss' }));
    expect(screen.queryByTestId('display-test-apply-result')).not.toBeInTheDocument();
  });

  it('shows the error of a failed self-test and stops spinning', async () => {
    const user = userEvent.setup();
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    outcomeOnceDispatched({
      status: 'failed',
      error: 'Error: DisplayErrorCode.HELPER_FAILED: no active console session; display helper requires an interactive user',
    });
    renderPanel();

    await user.click(screen.getByTestId('display-test-apply-button'));

    const banner = await screen.findByTestId('display-test-apply-result');
    expect(banner).toHaveTextContent(
      'self-test failed: no active console session; display helper requires an interactive user',
    );
    expect(banner).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('display-test-apply-button')).toBeEnabled();
  });

  // the helper's codes come by value, the service's by enum name, and an
  // exception the agent caught carries no code at all
  it.each([
    ['Error: validate_rejected: SDC_VALIDATE rejected live config (rc=87)', 'SDC_VALIDATE rejected live config (rc=87)'],
    ['Error: unexpected: unexpected: OSError: boom', 'unexpected: OSError: boom'],
    ["Error: No module named 'display_manager'", "No module named 'display_manager'"],
  ])('reads %p without its error lead', async (error, message) => {
    const user = userEvent.setup();
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    outcomeOnceDispatched({ status: 'failed', error });
    renderPanel();

    await user.click(screen.getByTestId('display-test-apply-button'));

    expect(await screen.findByTestId('display-test-apply-result')).toHaveTextContent(
      `self-test failed: ${message}`,
      { normalizeWhitespace: false },
    );
  });

  it('gives up on a machine that never answers, then shows a late outcome', async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
      const { rerender } = renderPanel();

      await user.click(screen.getByTestId('display-test-apply-button'));
      await waitFor(() =>
        expect(mockedUseCommandOutcome).toHaveBeenLastCalledWith('site-a', 'machine-1', 'test-cmd'),
      );

      act(() => jest.advanceTimersByTime(44_000));
      expect(screen.getByTestId('display-test-apply-button')).toBeDisabled();

      act(() => jest.advanceTimersByTime(1_000));
      const banner = screen.getByTestId('display-test-apply-result');
      expect(banner).toHaveTextContent('self-test timed out — the machine may be offline');
      expect(banner).toHaveAttribute('role', 'alert');
      expect(screen.getByTestId('display-test-apply-button')).toBeEnabled();
      // still listening on the same command
      expect(mockedUseCommandOutcome).toHaveBeenLastCalledWith('site-a', 'machine-1', 'test-cmd');

      outcomeOnceDispatched({ status: 'completed', result: 'self-test ok — 1 monitors, query 4ms, validate 2ms' });
      rerender(panelElement());
      expect(screen.getByTestId('display-test-apply-result')).toHaveTextContent(
        'self-test ok — 1 monitors, query 4ms, validate 2ms',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops the command when the panel switches to another machine', async () => {
    const user = userEvent.setup();
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    outcomeOnceDispatched({ status: 'completed', result: 'helper reachable' });
    const { rerender } = renderPanel();

    await user.click(screen.getByTestId('display-test-apply-button'));
    await screen.findByTestId('display-test-apply-result');

    // The dashboard swaps machineId on the same panel instance (no key), so a
    // resolved command must not keep a listener open on the new machine's doc.
    rerender(panelElement(undefined, 'machine-2'));

    expect(mockedUseCommandOutcome).toHaveBeenLastCalledWith('site-a', 'machine-2', null);
    expect(screen.queryByTestId('display-test-apply-result')).not.toBeInTheDocument();
  });
});

describe('DisplayLayoutPanel — drift dot persistence', () => {
  // The drift dot derives purely from `mode !== 'edit' && hasDrift`, so clicking the 'stored' pill
  // (which only flips activeTab) must not dismiss it. Catches a refactor tying it to activeTab.
  it('keeps the drift dot on the "stored" pill after clicking it', async () => {
    const user = userEvent.setup();

    setup({ access: SITE_ADMIN });
    // Same edidHash so the monitor matches; different x so computeDisplayDrift records drift.
    mockedUseDisplayState.mockReturnValue({
      profile: makeProfile({
        monitors: [makeMonitor({ position: { x: 100, y: 0 } })],
      }),
      assigned: makeAssigned({
        monitors: [makeMonitor({ position: { x: 0, y: 0 } })],
      }),
      autoRestore: makeAutoRestore(),
      remoteApplyEnabled: true,
      loading: false,
      error: null,
    });

    renderPanel();

    // aria-label carries the drift count only when the badge renders — a strict proxy for the dot.
    const storedButton = screen.getByRole('button', {
      name: /stored, \d+ display change/,
    });
    expect(storedButton).toBeInTheDocument();

    await user.click(storedButton);

    expect(
      screen.getByRole('button', { name: /stored, \d+ display change/ }),
    ).toBeInTheDocument();
  });
});

// the site's plan leaves out control (useSitePlan): what sends a command
// gives way to a "part of core" row; configuration stays.
describe('DisplayLayoutPanel — without control', () => {
  it("trades restore for a part-of-core link to the site's billing section for its owner", () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    render(panelElement({ displayRemoteApply: 1 }, 'machine-1', true, true));

    expect(screen.queryByTestId('display-recall-button')).not.toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'restore is part of core' });
    expect(link).toHaveAttribute('href', '/admin/sites/site-a?section=billing');
    expect(link).toHaveTextContent('part of core');
    expect(screen.getByTestId('display-store-button')).toBeInTheDocument();
  });

  it('tells anyone else to ask the owner, with no link', () => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    render(panelElement({ displayRemoteApply: 1 }, 'machine-1', true));

    expect(screen.queryByTestId('display-recall-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /part of core/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('control-upgrade')).toHaveTextContent('part of core. ask the site owner to upgrade this site');
    expect(screen.getByTestId('display-store-button')).toBeInTheDocument();
  });

  it('drops the apply self-test but keeps enabling restore, a setting', () => {
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    render(panelElement(undefined, 'machine-1', true));

    expect(screen.queryByTestId('display-test-apply-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('display-enable-remote-apply-button')).toBeInTheDocument();
  });

  it('asks the agent for no mode catalogue, which would be a command', () => {
    setup({ access: SITE_ADMIN });
    render(panelElement(undefined, 'machine-1', true));

    expect(mockedUseDisplayModes).toHaveBeenLastCalledWith('site-a', 'machine-1', expect.objectContaining({ triggerForHash: undefined }));
  });

  it('leaves restore, the self-test and the catalogue alone with control', () => {
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    renderPanel();

    expect(screen.getByTestId('display-test-apply-button')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /part of core/ })).not.toBeInTheDocument();
    expect(mockedUseDisplayModes).toHaveBeenLastCalledWith('site-a', 'machine-1', expect.objectContaining({ triggerForHash: 'sig-abc' }));
  });
});

describe('DisplayLayoutPanel — events tab', () => {
  it('shows a waiting auto-restore with the stored monitor it waits on', async () => {
    const user = userEvent.setup();
    setup({ access: SITE_ADMIN });
    mockedUseDisplayEventFeed.mockReturnValue({
      events: [{
        id: 'evt-1',
        action: 'display_auto_restore_parked',
        level: 'warning',
        details: JSON.stringify({
          eventType: 'display_auto_restore_parked',
          reason: 'assigned_monitor_absent',
          monitor: { edidHash: 'hash-2', friendlyName: 'LG SDQHD', port: 'dp' },
          missingFromLive: ['hash-2'],
        }),
        machineId: 'machine-1',
        machineName: 'box',
        timestamp: Date.now(),
      }],
      loading: false,
      error: null,
    });
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'events' }));

    expect(screen.getByText('auto-restore waiting')).toBeInTheDocument();
    expect(screen.getByText('LG SDQHD')).toBeInTheDocument();
    expect(screen.getByText('stored monitor not connected')).toBeInTheDocument();
  });
});

describe('DisplayLayoutPanel — a mac or a linux machine', () => {
  const LAYOUT_CONTROLS = [
    'display-auto-restore-toggle',
    'display-auto-restore-status',
    'display-test-apply-button',
    'display-store-button',
    'display-edit-button',
    'display-clear-button',
    'display-recall-button',
  ];
  const panelFor = (osFamily?: string) =>
    render(
      <TooltipProvider>
        <DisplayLayoutPanel
          machineId="machine-1"
          machineName="Lobby Display"
          siteId="site-a"
          capabilities={{ displayRemoteApply: 1 }}
          osFamily={osFamily}
          planSite={{ siteId: 'site-a', isOwner: false }}
          onClose={jest.fn()}
        />
      </TooltipProvider>,
    );

  it.each(['macos', 'linux'])('shows a %s machine its displays and none of the layout controls', (osFamily) => {
    // only a windows agent stores, restores and tests a layout
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    panelFor(osFamily);

    expect(screen.getByTestId('display-layout-panel')).toBeInTheDocument();
    expect(screen.getByText('live')).toBeInTheDocument();
    expect(screen.getByText('events')).toBeInTheDocument();
    expect(screen.queryByText('stored')).toBeNull();
    for (const id of LAYOUT_CONTROLS) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByTestId('display-enable-remote-apply-button')).toBeNull();
  });

  it("keeps enable restore on a mac: it is what lets hoot change the mac's display modes", () => {
    setup({ access: SITE_ADMIN, remoteApplyEnabled: false });
    panelFor('macos');

    expect(screen.getByTestId('display-enable-remote-apply-button')).toBeInTheDocument();
    for (const id of LAYOUT_CONTROLS) expect(screen.queryByTestId(id)).toBeNull();
  });

  it.each(['windows', undefined])('keeps every control on a windows machine (system: %s)', (osFamily) => {
    setup({ access: SITE_ADMIN, hasAssignedLayout: true, remoteApplyEnabled: true });
    panelFor(osFamily);

    expect(screen.getByText('stored')).toBeInTheDocument();
    expect(screen.getByTestId('display-auto-restore-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('display-store-button')).toBeInTheDocument();
    expect(screen.getByTestId('display-recall-button')).toBeInTheDocument();
  });
});
