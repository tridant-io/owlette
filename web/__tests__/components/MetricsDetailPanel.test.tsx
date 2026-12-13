/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * MetricsDetailPanel keyboard and screen-reader surface: a named close button,
 * Escape to close (but not out of a field, and not when a radix layer already
 * took the key), and toggles that say whether they are on.
 */
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '@/components/ui/tooltip';
import { MetricsDetailPanel } from '@/components/charts/MetricsDetailPanel';

const PREFS = { timeFormat: '12h', graphTabs: {} as Record<string, string[]>, graphTimeRange: '1h' };
const updateUserPreferences = jest.fn(() => Promise.resolve());

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ userPreferences: PREFS, updateUserPreferences }),
}));

jest.mock('@/contexts/DemoContext', () => ({
  useDemoContext: () => null,
}));

let history: Record<string, number>[] = [];
jest.mock('@/hooks/useHistoricalMetrics', () => ({
  useHistoricalMetrics: () => ({ data: history, loading: false, error: null }),
}));

beforeAll(() => {
  // Radix and Recharts both observe their containers.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  history = [];
  PREFS.graphTabs = {};
  updateUserPreferences.mockClear();
});

function renderPanel(onClose = jest.fn()) {
  render(
    <TooltipProvider>
      <MetricsDetailPanel machineId="kiosk-01" siteId="site-A" initialMetric="cpu" onClose={onClose} />
    </TooltipProvider>,
  );
  return { onClose };
}

describe('MetricsDetailPanel', () => {
  it('names the icon-only close button and closes through it', async () => {
    const { onClose } = renderPanel();

    await userEvent.click(screen.getByRole('button', { name: 'close' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape', () => {
    const { onClose } = renderPanel();

    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape pressed inside a text field', () => {
    const { onClose } = renderPanel();
    const field = document.createElement('input');
    document.body.appendChild(field);

    fireEvent.keyDown(field, { key: 'Escape' });

    expect(onClose).not.toHaveBeenCalled();
    field.remove();
  });

  it('ignores an Escape a radix layer already handled', () => {
    const { onClose } = renderPanel();
    const handled = (e: KeyboardEvent) => e.preventDefault();
    document.addEventListener('keydown', handled, { capture: true });

    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onClose).not.toHaveBeenCalled();
    document.removeEventListener('keydown', handled, { capture: true });
  });

  it('exposes the selected time range and metric toggles as pressed', () => {
    renderPanel();

    const range = screen.getByRole('group', { name: 'time range' });
    expect(range.querySelector('[aria-pressed="true"]')).toHaveTextContent('hour');
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'false');

    expect(screen.getByRole('button', { name: 'CPU' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'RAM' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps selection order across types, restores it and counts CPU temperature only once', async () => {
    history = [{ time: Date.now(), cpu: 12, cpuTemp: 52, memory: 55, 'C:_pct': 23, 'C:_io_read': 21,
      'Ethernet 2_tx_util': 4, 'GPU-a_usage': 13, 'GPU-b_usage': 35 }];
    const device = { isMissing: false, isOrphan: false };
    const machine = {
      metrics: { primary: { cpu: 'cpu-1' }, memory: { percent: 55, usedGb: 35, totalGb: 64 } },
      devices: {
        cpus: [{ ...device, id: 'cpu-1', model: 'Intel Core i9', physicalCores: 24, logicalCores: 32 }],
        disks: [{ ...device, id: 'C:', label: 'System', totalGb: 1860 }],
        gpus: ['GPU-a', 'GPU-b'].map(id => ({ ...device, id, name: 'Quadro P5000', vramTotalGb: 16 })),
        nics: [{ ...device, id: 'Ethernet 2', linkSpeedMbps: 1000 }],
      },
    };
    const panel = (
      <TooltipProvider>
        <MetricsDetailPanel machineId="render" siteId="site-A" machine={machine} onClose={jest.fn()} />
      </TooltipProvider>
    );
    const { unmount } = render(panel);
    const click = (name: string) => userEvent.click(within(screen.getByRole('group', { name: 'metrics' }))
      .getByRole('button', { name }));
    expect(screen.getByTitle('Intel Core i9 · 24 cores · 32 threads')).toBeVisible();
    expect(screen.queryByText(/more$/)).not.toBeInTheDocument();
    await click('GPU 2 · Quadro P5000');
    expect(screen.getByTitle('GPU 2 · Quadro P5000 · 16 GB VRAM')).toBeVisible();
    await click('Ethernet 2');
    expect(screen.getByTitle('Ethernet 2 · 1 Gbps')).toBeVisible();
    await click('C: System · 1.86 TB · storage');
    expect(screen.getByTitle('C: System · 1.86 TB · storage')).toBeVisible();
    await click('RAM');
    expect(screen.getByTitle('64 GB RAM')).toBeVisible();
    expect(screen.getByRole('button', { name: '+4 more' })).toBeVisible();
    const saved = ['metric:cpu', 'metric:cpuTemp', 'gpu:GPU-b', 'nic:Ethernet 2', 'disk:C:', 'metric:memory'];
    expect(updateUserPreferences).toHaveBeenLastCalledWith({ graphTabs: { render: saved } }, { silent: true });

    unmount();
    PREFS.graphTabs.render = saved;
    render(panel);
    expect(screen.getByTitle('64 GB RAM')).toBeVisible();
    await click('RAM');
    expect(screen.getByTitle('C: System · 1.86 TB · storage')).toBeVisible();
    await click('show all metrics');
    await click('clear all');
    expect(screen.queryByText(/more$/)).not.toBeInTheDocument();
    expect(updateUserPreferences).toHaveBeenLastCalledWith({ graphTabs: { render: [] } }, { silent: true });
  });

  it('keeps legacy read/write selections together and hides hardware ids when a profile is unavailable', async () => {
    history = [{ time: Date.now(), 'C:_io_read': 10, 'C:_io_write': 21, 'GPU-uuid_usage': 55 }];
    PREFS.graphTabs['kiosk-01'] = ['gpu:GPU-uuid', 'diskIO:C::read', 'diskIO:C::write'];
    renderPanel();
    expect(screen.getByTitle('C: · read & write')).toBeVisible();
    expect(screen.getByRole('button', { name: '+1 more' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'C: · read & write' }));
    expect(screen.getByTitle('GPU')).toBeVisible();
    expect(screen.queryByText(/GPU-uuid/)).not.toBeInTheDocument();
    expect(updateUserPreferences).toHaveBeenLastCalledWith(
      { graphTabs: { 'kiosk-01': ['gpu:GPU-uuid'] } }, { silent: true },
    );
  });

  // the sweep itself is globals.css, which jsdom never loads: this pins the classes
  it('sweeps the machine switcher and its rows on hover like the app menus, not with a flat fill', async () => {
    const machines = Array.from({ length: 6 }, (_, i) => ({ machineId: `kiosk-0${i + 1}`, online: true }));
    render(
      <TooltipProvider>
        <MetricsDetailPanel
          machineId="kiosk-01"
          siteId="site-A"
          initialMetric="cpu"
          onClose={jest.fn()}
          machines={machines}
          onSwitchMachine={jest.fn()}
        />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole('button', { name: 'switch machine' });
    // a menu's trigger, like the header's: it sweeps, and stays lit while open
    expect(trigger).toHaveClass('btn-sweep');
    expect(trigger.className).not.toMatch(/hover:bg-/);
    await userEvent.click(trigger);

    const rows = machines.map(({ machineId }) => screen.getByRole('button', { name: machineId }));
    const current = rows.filter((row) => row.getAttribute('aria-current') === 'true');
    expect(current.map((row) => row.textContent)).toEqual(['kiosk-01']);
    // the current machine keeps its fill unswept: it is already the brightest row
    expect(current[0]).not.toHaveClass('btn-sweep');
    for (const row of rows.filter((r) => !r.hasAttribute('aria-current'))) expect(row).toHaveClass('btn-sweep');
    for (const row of rows) expect(row.className).not.toMatch(/(?:hover|focus-visible):bg-/);
  });

  it('marks a newly picked range as pressed', async () => {
    renderPanel();

    await userEvent.click(screen.getByRole('button', { name: 'all' }));

    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'hour' })).toHaveAttribute('aria-pressed', 'false');
  });
});
