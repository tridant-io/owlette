'use client';

/** Expanded chart view that replaces the top stats cards when a sparkline is clicked. */

import { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
  useActiveTooltipCoordinate,
  useActiveTooltipDataPoints,
  useYAxisScale,
} from 'recharts';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchRow } from '@/components/SearchRow';
import { X, ToggleLeft, ToggleRight, Monitor, HardDrive, ArrowDownUp, ArrowUp, ArrowDown, Thermometer, ChevronDown, ChevronLeft, ChevronRight, Check, Pin } from 'lucide-react';
import { TimeRangeSelector, type TimeRange } from './TimeRangeSelector';
import { ChartTooltip, metricConfig, type MetricType } from './ChartTooltip';
import {
  serializeTabs,
  deserializeTabs,
  initialMetricToState,
  normalizeTabId,
  METRIC_PREFIX, GPU_PREFIX, DISK_PREFIX, DISK_IO_PREFIX, NIC_PREFIX,
} from './metricsTabs';
import { useHistoricalMetrics } from '@/hooks/useHistoricalMetrics';
import { useDemoContext } from '@/contexts/DemoContext';
import { gpuLabel, gpuModel, resolveDevice } from '@/lib/deviceResolvers';
import { resolveMemoryTotalGb } from '@/lib/machineMemory';
import type { Machine } from '@/hooks/useFirestore';
import { Tooltip as Hint, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { getNicColors, getDiskColors, getGpuColors, formatThroughput } from '@/lib/networkUtils';
import { DISK_IO_COLORS, formatDiskIO, isDiskIOKey, parseDiskIOKey, computeNiceByteTicks } from '@/lib/diskIOUtils';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { ChartLoadingIndicator } from './ChartLoadingIndicator';

interface MetricsDetailPanelProps {
  machineId: string;
  machineName?: string;
  siteId: string;
  initialMetric?: MetricType;
  onClose: () => void;
  machine?: Pick<Machine, 'devices' | 'metrics'>;
  /** Site machines; past MACHINE_SWITCHER_MIN the title becomes a switcher dropdown. */
  machines?: ReadonlyArray<{ machineId: string; online: boolean }>;
  /** Invoked when a different machine is picked from the title dropdown. */
  onSwitchMachine?: (machineId: string) => void;
}

// Below this machine count the plain-text title stays — scrolling the list is cheap.
const MACHINE_SWITCHER_MIN = 5;
// Past this count the switcher grows a filter input.
const MACHINE_SWITCHER_FILTER_MIN = 8;

/** Title-bar dropdown for switching machines without leaving the panel. */
function MachineSwitcher({
  currentId,
  label,
  machines,
  onSelect,
}: {
  currentId: string;
  label: string;
  machines: ReadonlyArray<{ machineId: string; online: boolean }>;
  onSelect: (machineId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const showFilter = machines.length > MACHINE_SWITCHER_FILTER_MIN;

  const sorted = useMemo(
    () => [...machines].sort((a, b) =>
      a.machineId.localeCompare(b.machineId, undefined, { sensitivity: 'base' }),
    ),
    [machines],
  );
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? sorted.filter((m) => m.machineId.toLowerCase().includes(q)) : sorted;
  }, [sorted, filter]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Clear stale filter text on close so the dropdown reopens fresh.
        if (!next) setFilter('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="switch machine"
          // the header's menu triggers' sweep, held while the list is open (aria-expanded)
          className="btn-sweep flex min-w-0 max-w-full items-center gap-2 text-xl font-semibold text-foreground relative -left-1.5 px-1.5 py-0.5 rounded-md cursor-pointer"
        >
          <Monitor className="h-5 w-5 shrink-0 text-muted-foreground" />
          <span className="truncate">{label}</span>
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="p-0 w-64">
        {showFilter && (
          <SearchRow
            variant="row"
            autoFocus
            value={filter}
            onChange={setFilter}
            placeholder="filter machines…"
            aria-label="filter machines"
          />
        )}
        <div className="max-h-72 overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">no machines match</div>
          ) : (
            filtered.map((m) => {
              const isCurrent = m.machineId === currentId;
              return (
                <button
                  key={m.machineId}
                  type="button"
                  aria-current={isCurrent || undefined}
                  onClick={() => {
                    setOpen(false);
                    if (!isCurrent) onSelect(m.machineId);
                  }}
                  // a row sweeps on hover and keyboard focus like a menu row; the current
                  // machine keeps its fill unswept, since it is already the brightest row
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-sm text-left cursor-pointer transition-colors focus-visible:outline-none',
                    isCurrent
                      ? 'bg-accent text-foreground'
                      : 'btn-sweep text-muted-foreground hover:text-foreground focus-visible:text-foreground',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'h-1.5 w-1.5 rounded-full shrink-0',
                      m.online ? 'bg-success' : 'bg-muted-foreground/40',
                    )}
                  />
                  <span className="truncate">{m.machineId}</span>
                  {isCurrent && <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-primary" />}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Tab-state helpers + types live in ./metricsTabs so the dashboard can import them
// without pulling Recharts into the main bundle.

/** Units a visible line reads off; each has a hidden scale axis. */
type ChartAxisId = 'default' | 'temp' | 'bytes';

// Unit order for the idle label columns: the first unit present labels the left, the
// next the right.
const AXIS_PRIORITY: readonly ChartAxisId[] = ['default', 'temp', 'bytes'];

// Label width per unit, to fit "100%", "100°C", and "1.2 MB/s" ticks.
const AXIS_WIDTHS: Record<ChartAxisId, number> = { default: 40, temp: 44, bytes: 56 };

/** A unit's y scale, on four even steps from 0 so every unit's ticks share the chart's
 *  quarter gridlines. */
interface AxisScaleSpec {
  domainMax: number;
  ticks: number[];
  format: (value: number) => string;
}

const PERCENT_SCALE: AxisScaleSpec = {
  domainMax: 100,
  ticks: [0, 25, 50, 75, 100],
  format: (value) => `${value}%`,
};

// An idle bytes series (no traffic in range) still gets a readable 0-1000 B/s scale.
const IDLE_BYTES_PEAK = 1000;

// Byte-rate tick label. The non-breaking space keeps "1.5 MB/s" on one line; recharts
// word-wraps tick text to the axis width.
function formatByteTick(bytesPerSec: number): string {
  return formatDiskIO(bytesPerSec).replace(' ', '\u00A0');
}

// Once a visible peak hits this % of max rate (disk bandwidth / NIC link speed) the
// series flip from the auto-scaled bytes axis to the 0-100% axis so saturation is
// legible; below it, bytes mode keeps low-activity lines off the floor. Disk IO and
// NIC apply it independently.
const BYTES_MODE_PCT_THRESHOLD = 70;

// Shared toggle-button className. Call sites use variant="ghost" plus the explicit
// border here: the outline variant's `dark:border-input` outranks `border-border` in
// dark mode and renders invisible borders.
function toggleButtonClass(isSelected: boolean): string {
  return cn(
    'text-xs h-8 px-3 transition-colors',
    isSelected
      ? 'bg-accent text-foreground border border-transparent ring-1 ring-primary/40'
      : 'bg-card text-muted-foreground border border-border',
  );
}

function getISOWeek(d: Date): number {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Drive-letter shape (`C:`); filters out unmapped `HarddiskVolumeN` partitions. */
function isDriveLetter(id: string): boolean {
  return /^[A-Z]:$/.test(id);
}

/** Temperature sibling for a base metric; toggles flip both in lock-step. */
function tempSiblingOf(metric: MetricType): MetricType | null {
  if (metric === 'cpu') return 'cpuTemp';
  if (metric === 'gpu') return 'gpuTemp';
  return null;
}

/** A toggle can draw two lines, but gets one entry in the hardware summary. */
type GraphToggle = {
  id: string;
  label: string;
  detail: string;
  color: string;
  pairedId?: string;
  temperature?: string;
  receive?: string;
  icon?: typeof HardDrive;
  compact?: string;
  number?: string;
};

function capacity(gb?: number | null) {
  if (!gb || gb <= 0 || !Number.isFinite(gb)) return '';
  return gb >= 1000 ? `${+(gb / 1000).toFixed(2)} TB` : `${+gb.toFixed(1)} GB`;
}

function hardware(...parts: (string | undefined)[]) {
  return parts.filter(Boolean).join(' · ');
}

function MetricSummary({ selected }: { selected: GraphToggle[] }) {
  if (!selected.length) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 @min-[590px]:border-l @min-[590px]:border-border @min-[590px]:pl-4 @max-[590px]:col-span-2">
      <span aria-live="polite" className="truncate text-[13px] @min-[590px]:text-[15px] text-muted-foreground" title={selected[0].detail}>
        {selected[0].detail}
      </span>
      {selected.length > 1 && (
        <Popover>
          <PopoverTrigger asChild>
            <Button size="xs" variant="ghost" className="h-6 border border-border px-2 text-xs text-muted-foreground">
              +{selected.length - 1} more
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="selected metrics" className="max-h-72 w-fit max-w-[min(28rem,90vw)] divide-y divide-border overflow-y-auto p-1 text-sm">
            {selected.map(({ id, color, detail }) => (
              <div key={id} className="flex items-center gap-2.5 px-3 py-2">
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="min-w-0 break-words">{detail}</span>
              </div>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

/** Fit the actual devices on this machine. A crowded panel shortens models first,
 * then keeps just the GPU numbers. Only the metric strip can scroll. */
function MetricToggles({ toggles, selected, onChange }: {
  toggles: GraphToggle[];
  selected: GraphToggle[];
  onChange: (toggle?: GraphToggle) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const focusedId = selected[0]?.id;
  const labels = toggles.map(t => t.label + (t.temperature ?? '')).join('\n');

  const updateArrows = useCallback(() => {
    const el = strip.current;
    if (!el || !previous.current || !next.current) return;
    previous.current.disabled = el.scrollLeft < 1;
    next.current.disabled = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
  }, []);

  useLayoutEffect(() => {
    const el = strip.current!;
    const rail = el.parentElement!;
    const fit = () => {
      rail.removeAttribute('data-scroll');
      el.removeAttribute('data-compact');
      el.removeAttribute('data-minimal');
      if (el.scrollWidth > el.clientWidth) el.setAttribute('data-compact', '');
      if (el.scrollWidth > el.clientWidth) el.setAttribute('data-minimal', '');
      if (el.scrollWidth > el.clientWidth) {
        rail.setAttribute('data-scroll', '');
        // Keep the selected metric in view without moving the dashboard vertically.
        const active = el.querySelector<HTMLElement>('[data-current]');
        if (active) {
          const end = active.offsetLeft + active.offsetWidth;
          let first = active;
          while (first.previousElementSibling instanceof HTMLElement &&
            end - first.previousElementSibling.offsetLeft < el.clientWidth) {
            first = first.previousElementSibling;
          }
          el.scrollLeft = first.offsetLeft - 1;
        }
      }
      updateArrows();
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(rail);
    // Keep partially visible buttons out of the way of the scroll arrows.
    const edges = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) entry.target.toggleAttribute('data-clipped', entry.intersectionRatio < 0.98);
    }, { root: el, threshold: 0.98 });
    for (const button of el.children) edges?.observe(button);
    return () => {
      observer.disconnect();
      edges?.disconnect();
    };
  }, [labels, focusedId, updateArrows]);

  const move = (direction: number) => {
    const el = strip.current!;
    el.scrollBy({ left: direction * el.clientWidth * 0.75, behavior: 'smooth' });
  };
  const all = selected.length === toggles.length;
  const arrowClass = 'hidden group-data-[scroll]/rail:inline-flex w-6 @max-[590px]:w-[22px] border border-border bg-card text-muted-foreground';
  return (
    <div className="group/rail flex min-w-0 flex-1 items-center gap-1">
      <IconButton ref={previous} label="previous metrics" size="icon-sm" variant="ghost" className={arrowClass} onClick={() => move(-1)}>
        <ChevronLeft />
      </IconButton>
      <div
        ref={strip} role="group" aria-label="metrics" onScroll={updateArrows}
        className="group/metrics relative flex min-w-0 flex-1 snap-x scroll-px-px gap-1.5 overflow-x-auto overscroll-x-contain p-px [scrollbar-width:none] @max-[590px]:gap-1 [&>[data-clipped]]:pointer-events-none [&>[data-clipped]]:opacity-0"
      >
        <IconButton
          label={all ? 'clear all' : 'show all metrics'} variant="ghost" size="icon-sm"
          onClick={() => onChange()}
          className="snap-start bg-card border border-border text-muted-foreground hover:text-foreground"
        >
          {all ? <ToggleRight /> : <ToggleLeft />}
        </IconButton>
        {toggles.map((toggle) => {
          const { id, label, detail, color, icon: Icon, temperature, receive, compact, number } = toggle;
          const pressed = selected.includes(toggle);
          return (
            <Hint key={id}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost" size="sm" aria-label={Icon ? detail : label}
                  data-current={selected[0] === toggle ? '' : undefined} aria-pressed={pressed}
                  onClick={() => onChange(toggle)}
                  className={cn(
                    toggleButtonClass(pressed),
                    'snap-start max-w-full gap-3 @max-[1400px]:gap-2 @max-[1400px]:px-2 @max-[1400px]:has-[>svg]:px-2',
                    '@max-[590px]:gap-1.5 @max-[590px]:px-1.5 @max-[590px]:has-[>svg]:px-1.5',
                    receive && 'min-w-24 shrink',
                    number && 'group-data-[compact]/metrics:max-w-60 @max-[590px]:px-1',
                  )}
                >
                  {Icon ? <Icon style={{ color }} /> : (
                    <span className="inline-flex items-center gap-0.5 shrink-0">
                      <span className="size-2 rounded-full" style={{ backgroundColor: color }} />
                      {temperature && <Thermometer className="size-4 @max-[590px]:size-3" style={{ color: temperature }} />}
                      {receive && <span className="size-2 rounded-full" style={{ backgroundColor: receive }} />}
                    </span>
                  )}
                  {number ? (
                    <>
                      <span className="group-data-[compact]/metrics:hidden">{label}</span>
                      <span className="hidden truncate group-data-[compact]/metrics:inline">
                        {number}{compact && <span className="group-data-[minimal]/metrics:hidden"> · {compact}</span>}
                      </span>
                    </>
                  ) : <span className="max-w-56 truncate">{label}</span>}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-[min(26rem,90vw)] break-words">{detail}</TooltipContent>
            </Hint>
          );
        })}
      </div>
      <IconButton ref={next} label="more metrics" size="icon-sm" variant="ghost" className={arrowClass} onClick={() => move(1)}>
        <ChevronRight />
      </IconButton>
    </div>
  );
}

/** Chart child, since recharts' hooks only work inside the chart: reports the device of
 *  the visible line nearest the cursor so the label columns can follow it. */
function NearestDeviceProbe({
  lines,
  onNearest,
}: {
  lines: ReadonlyArray<{ key: string; axis: ChartAxisId; device: string }>;
  onNearest: (device: string) => void;
}) {
  const cursor = useActiveTooltipCoordinate();
  const point = useActiveTooltipDataPoints<Record<string, unknown>>()?.[0];
  const percentScale = useYAxisScale('default');
  const tempScale = useYAxisScale('temp');
  const bytesScale = useYAxisScale('bytes');

  let nearest: string | null = null;
  if (cursor && point) {
    const scales = { default: percentScale, temp: tempScale, bytes: bytesScale };
    let nearestDistance = Infinity;
    for (const line of lines) {
      const value = point[line.key];
      const y = typeof value === 'number' ? scales[line.axis]?.(value) : undefined;
      if (y === undefined) continue;
      const distance = Math.abs(y - cursor.y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = line.device;
      }
    }
  }

  useEffect(() => {
    if (nearest) onNearest(nearest);
  }, [nearest, onNearest]);

  return null;
}

export function MetricsDetailPanel({
  machineId,
  machineName,
  siteId,
  initialMetric = 'cpu',
  onClose,
  machine,
  machines,
  onSwitchMachine,
}: MetricsDetailPanelProps) {

  const { userPreferences, updateUserPreferences } = useAuth();

  // Demo mode keeps selection + range local: reading real graphTabs would seed an
  // empty selection from foreign machine ids, and writing back would pollute real
  // preferences (or toast "must be signed in"). No-op outside demo (`demo` is null).
  const demo = useDemoContext();
  const isDemo = demo != null;
  const graphTabs = isDemo ? undefined : userPreferences.graphTabs;

  const gpus = machine?.devices?.gpus;
  const savedTabs = graphTabs?.[machineId];
  const initialTabs = useMemo(() => savedTabs === undefined
    ? serializeTabs(initialMetricToState(initialMetric))
    : [...new Set(savedTabs.map(normalizeTabId))], [savedTabs, initialMetric]);
  const [tabIds, setTabIds] = useState(initialTabs);
  const {
    metrics: selectedMetrics, disks: selectedDisks, diskIO: selectedDiskIO, gpus: selectedGpus, nics: selectedNics,
  } = useMemo(() => deserializeTabs(tabIds), [tabIds]);
  const [timeRange, setTimeRangeState] = useState<TimeRange>(
    () => (isDemo ? undefined : userPreferences.graphTimeRange) || '1h',
  );

  // Hovered stat card highlights its line and dims the rest. Card `key` === Line `dataKey`.
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  // A clicked card pins that highlight and filters the tooltip to its line, so the line
  // can be scrubbed on its own. Clicking it again unpins.
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);
  // Device of the line last nearest the chart cursor. With three units on the chart it
  // picks the label columns until the pointer leaves the chart.
  const [cursorDevice, setCursorDevice] = useState<string | null>(null);

  // Sync when another tab/device changes the preference; skipped in demo (range is local).
  useEffect(() => {
    if (isDemo) return;
    const next = userPreferences.graphTimeRange || '1h';
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTimeRangeState((prev) => (prev === next ? prev : next));
  }, [userPreferences.graphTimeRange, isDemo]);

  const setTimeRange = useCallback((range: TimeRange) => {
    setTimeRangeState(range);
    if (isDemo) return;
    updateUserPreferences({ graphTimeRange: range }, { silent: true })
      .catch(() => { /* fire-and-forget; matches statsExpanded pattern */ });
  }, [updateUserPreferences, isDemo]);

  const { data, loading, error } = useHistoricalMetrics(siteId, machineId, timeRange);

  // Stable empty-array ref so downstream useMemo deps don't thrash while loading.
  const chartData = useMemo(() => data ?? [], [data]);

  // Extract unique device names from chart data by suffix convention
  const nicNames = useMemo(() => {
    const names = new Set<string>();
    for (const d of chartData) {
      for (const key of Object.keys(d)) {
        if (key.endsWith('_tx_util')) names.add(key.replace('_tx_util', ''));
      }
    }
    return Array.from(names);
  }, [chartData]);

  const diskNames = useMemo(() => {
    const names = new Set<string>();
    for (const d of chartData) {
      for (const key of Object.keys(d)) {
        if (key.endsWith('_pct') && !key.endsWith('_io_read_pct') && !key.endsWith('_io_write_pct')) {
          const id = key.slice(0, -4);
          if (isDriveLetter(id)) names.add(id);
        }
      }
    }
    return Array.from(names).sort();
  }, [chartData]);

  const gpuNames = useMemo(() => {
    const names = new Set<string>();
    for (const d of chartData) {
      for (const key of Object.keys(d)) {
        if (key.endsWith('_usage')) names.add(key.slice(0, -6));
      }
    }
    const arr = Array.from(names);
    // Profile order (PCI bus) first, then alphabetical for unknown ids. "GPU 1/2"
    // numbering depends on this order staying stable.
    if (gpus && gpus.length > 0) {
      const orderIndex = new Map(gpus.map((g, i) => [g.id, i]));
      arr.sort((a, b) => {
        const ai = orderIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
        const bi = orderIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
        if (ai !== bi) return ai - bi;
        return a.localeCompare(b);
      });
    } else {
      arr.sort();
    }
    return arr;
  }, [chartData, gpus]);

  // Reuse the row's model names and numbering. A retired GPU may only have history.
  const gpuLabels = useMemo(() => {
    const labels = new Map(gpus?.map((gpu, i) => [gpu.id, gpuLabel(gpu, i, gpus)]));
    // History-only devices must not reuse numbers held by a profiled board.
    let next = labels.size;
    for (const id of gpuNames) {
      if (!labels.has(id)) labels.set(id, !next && gpuNames.length === 1 ? 'GPU' : `GPU ${++next}`);
    }
    return labels;
  }, [gpuNames, gpus]);
  const gpuDisplayLabel = useCallback((id: string) => gpuLabels.get(id) ?? 'GPU', [gpuLabels]);

  // Volume ids from the flat `{volumeId}_io_{channel}` keys; sorted for stable toggle order.
  const volumeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const d of chartData) {
      for (const key of Object.keys(d)) {
        if (isDiskIOKey(key)) {
          const parsed = parseDiskIOKey(key);
          if (parsed) ids.add(parsed.id);
        }
      }
    }
    return Array.from(ids).sort();
  }, [chartData]);

  // Union of storage + activity drive ids, sorted, so each drive's two toggles sit adjacent.
  const driveOrder = useMemo(() => {
    const all = new Set<string>();
    for (const d of diskNames) all.add(d);
    for (const v of volumeIds) all.add(v);
    return Array.from(all).sort();
  }, [diskNames, volumeIds]);

  // An empty saved list is an explicit deselect-all. Sync external changes and machine switches.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTabIds(prev => sameStringArray(prev, initialTabs) ? prev : initialTabs);
  }, [machineId, initialTabs]);

  // Opening on a generic 'disk'/'gpu' for a machine with per-device history: expand to
  // every per-device line once data lands, or the chart is blank (generics are filtered
  // out of the toggle row when per-device data exists). One-shot per (machine, metric),
  // never overriding a persisted selection or a later toggle; covers callers like /demo
  // that pass `initialMetric` without writing graphTabs.
  const didExpandInitialDevice = useRef(false);
  // Re-arm on machine/metric change only — re-arming on graphTabs would let a re-expand
  // clobber a deliberate deselect. Declared before the expand effect so the reset lands first.
  useEffect(() => {
    didExpandInitialDevice.current = false;
  }, [machineId, initialMetric]);
  useEffect(() => {
    if (didExpandInitialDevice.current) return;
    if (graphTabs?.[machineId] !== undefined) return; // persisted selection is authoritative
    if (chartData.length === 0) return;               // wait for data to derive device ids
    if (initialMetric === 'disk' && diskNames.length > 0) {
      didExpandInitialDevice.current = true;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTabIds(diskNames.map(id => DISK_PREFIX + id));
    } else if (initialMetric === 'gpu' && gpuNames.length > 0) {
      didExpandInitialDevice.current = true;
      setTabIds(gpuNames.map(id => GPU_PREFIX + id));
    }
  }, [chartData, graphTabs, machineId, initialMetric, diskNames, gpuNames]);

  // Stale generics can linger in selectedMetrics; filter at render time (not in persisted
  // state) so they don't draw invisible duplicate lines.
  const effectiveMetrics = useMemo(() => {
    let m = selectedMetrics;
    if (diskNames.length > 0) m = m.filter((x) => x !== 'disk');
    if (gpuNames.length > 0) m = m.filter((x) => x !== 'gpu' && x !== 'gpuTemp');
    return m;
  }, [selectedMetrics, diskNames.length, gpuNames.length]);

  // Drop volumes absent from current chart data; render-time only, persisted state untouched.
  const effectiveDiskIO = useMemo(
    () => selectedDiskIO.filter((v) => volumeIds.includes(v)),
    [selectedDiskIO, volumeIds],
  );

  // "percent" (shared 0-100 axis, saturation obvious) once a visible peak hits the
  // threshold, else "bytes" (auto-scaled bytes axis, sub-%-of-max still legible).
  const diskIOMode: 'percent' | 'bytes' = useMemo(() => {
    if (effectiveDiskIO.length === 0) return 'bytes';
    let peakPct = 0;
    for (const volumeId of effectiveDiskIO) {
      const readKey = `${volumeId}_io_read_pct`;
      const writeKey = `${volumeId}_io_write_pct`;
      for (const d of chartData) {
        const r = d[readKey];
        const w = d[writeKey];
        if (typeof r === 'number' && r > peakPct) peakPct = r;
        if (typeof w === 'number' && w > peakPct) peakPct = w;
      }
    }
    return peakPct >= BYTES_MODE_PCT_THRESHOLD ? 'percent' : 'bytes';
  }, [effectiveDiskIO, chartData]);

  // Per-NIC analogue of diskIOMode against link speed: bytes mode keeps 1 MB/s on a
  // 1 Gbps link readable instead of flatlining at 0.9%.
  const networkMode: 'percent' | 'bytes' = useMemo(() => {
    if (selectedNics.length === 0) return 'bytes';
    let peakPct = 0;
    for (const nicName of selectedNics) {
      const txKey = `${nicName}_tx_util`;
      const rxKey = `${nicName}_rx_util`;
      for (const d of chartData) {
        const tx = d[txKey];
        const rx = d[rxKey];
        if (typeof tx === 'number' && tx > peakPct) peakPct = tx;
        if (typeof rx === 'number' && rx > peakPct) peakPct = rx;
      }
    }
    return peakPct >= BYTES_MODE_PCT_THRESHOLD ? 'percent' : 'bytes';
  }, [selectedNics, chartData]);

  // Selected line count; each disk-IO toggle counts 2 (read + write).
  const totalSelected =
    effectiveMetrics.length + selectedNics.length + selectedDisks.length + selectedGpus.length + effectiveDiskIO.length * 2;

  const hour12 = (userPreferences.timeFormat || '12h') === '12h';

  // Memoized so Recharts' XAxis/Tooltip don't remount each parent render. Returning ''
  // keeps the gridline (CartesianGrid draws one per tick) but drops the crowded label.
  const formatXAxisTick = useCallback((timestamp: number): string => {
    const date = new Date(timestamp);
    switch (timeRange) {
      case '1h':
        return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12 });
      case '1d':
        // Gridline every hour; label only even hours (date at midnight).
        if (date.getHours() % 2 !== 0) return '';
        return date.getHours() === 0
          ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
          : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12 });
      case '1w':
        return `W${getISOWeek(date)} ${date.toLocaleDateString(undefined, { weekday: 'short' })}`;
      case '1m':
        // Gridline every midnight; label only at month starts.
        return date.getDate() === 1
          ? date.toLocaleDateString(undefined, { month: 'short' })
          : '';
      case '1y':
        return date.toLocaleDateString(undefined, { month: 'short' });
      case 'all':
        return date.toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
      default:
        return date.toLocaleTimeString(undefined, { hour12 });
    }
  }, [timeRange, hour12]);

  const formatTooltipTime = useCallback((ts: number): string => {
    const d = new Date(ts);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12 });
  }, [hour12]);

  // Latch "now" so the time domain is a pure function of state. Keyed on the chartData
  // array identity, not its length — a refetch capped at MAX_POINTS returns the same
  // count but must still advance the right edge. setState-in-effect is deliberate:
  // Date.now() is impure and can't run during render.
  const [nowTs, setNowTs] = useState<number>(() => Date.now());
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNowTs(Date.now());
  }, [timeRange, chartData]);

  // ResizeObserver/rAF are throttled while the tab is hidden, so ResponsiveContainer can
  // hold a stale width on refocus (plot offset right); a synthetic resize forces
  // re-measure. Snapping nowTs keeps the axis right edge from staying frozen at the
  // mount-time "now" until the refetch lands, which would render new samples off-window.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNowTs(Date.now());
        window.dispatchEvent(new Event('resize'));
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Escape closes the panel. Skipped while typing in a field, and when a radix layer
  // (switcher popover, tooltip, a dialog over the page) already took the key: radix
  // marks the events it dismisses on with preventDefault.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const timeDomain = useMemo((): [number, number] => {
    const now = nowTs;
    switch (timeRange) {
      case '1h':
        return [now - 60 * 60 * 1000, now];
      case '1d':
        return [now - 24 * 60 * 60 * 1000, now];
      case '1w':
        return [now - 7 * 24 * 60 * 60 * 1000, now];
      case '1m':
        return [now - 30 * 24 * 60 * 60 * 1000, now];
      case '1y':
        return [now - 365 * 24 * 60 * 60 * 1000, now];
      case 'all':
        // For 'all', use data range or default to 1 year if no data
        if (chartData.length > 0) {
          const minTime = Math.min(...chartData.map(d => d.time));
          return [minTime, now];
        }
        return [now - 365 * 24 * 60 * 60 * 1000, now];
      default:
        return [now - 24 * 60 * 60 * 1000, now];
    }
  }, [timeRange, chartData, nowTs]);

  // Render the bytes axis only when some bytes-mode series is selected.
  const bytesAxisActive =
    (diskIOMode === 'bytes' && effectiveDiskIO.length > 0) ||
    (networkMode === 'bytes' && selectedNics.length > 0);

  // Bytes scale on round steps (250 KB/s, 1 MB/s, …) sized to the visible peak across
  // every bytes-axis series, so disk IO and NIC share one scale. Null when no series is
  // in bytes mode.
  const bytesAxis = useMemo((): AxisScaleSpec | null => {
    if (!bytesAxisActive) return null;
    const [start, end] = timeDomain;
    let max = 0;
    for (const d of chartData) {
      if (d.time < start || d.time > end) continue;
      if (diskIOMode === 'bytes') {
        for (const volumeId of effectiveDiskIO) {
          const r = d[`${volumeId}_io_read`];
          const w = d[`${volumeId}_io_write`];
          if (typeof r === 'number' && r > max) max = r;
          if (typeof w === 'number' && w > max) max = w;
        }
      }
      if (networkMode === 'bytes') {
        for (const nicName of selectedNics) {
          const tx = d[`${nicName}_tx`];
          const rx = d[`${nicName}_rx`];
          if (typeof tx === 'number' && tx > max) max = tx;
          if (typeof rx === 'number' && rx > max) max = rx;
        }
      }
    }
    const nice = computeNiceByteTicks(max > 0 ? max : IDLE_BYTES_PEAK);
    return nice && { ...nice, format: formatByteTick };
  }, [bytesAxisActive, diskIOMode, effectiveDiskIO, networkMode, selectedNics, chartData, timeDomain]);

  // One tick per natural unit (hour/date/month) — no repeats, no gaps on sparse data.
  // formatXAxisTick blanks the labels in between.
  const xTicks = useMemo((): number[] | undefined => {
    const [start, end] = timeDomain;
    if (timeRange === '1h') return undefined; // let recharts auto-tick
    const ticks: number[] = [];
    if (timeRange === '1d') {
      // One tick (gridline) per hour on the hour.
      const d = new Date(start);
      d.setMinutes(0, 0, 0);
      if (d.getTime() < start) d.setHours(d.getHours() + 1);
      while (d.getTime() <= end) {
        ticks.push(d.getTime());
        d.setHours(d.getHours() + 1);
      }
      return ticks;
    }
    if (timeRange === '1w' || timeRange === '1m') {
      // One tick (gridline) per midnight within the range.
      const d = new Date(start);
      d.setHours(0, 0, 0, 0);
      if (d.getTime() < start) d.setDate(d.getDate() + 1);
      while (d.getTime() <= end) {
        ticks.push(d.getTime());
        d.setDate(d.getDate() + 1);
      }
      return ticks;
    }
    // 1y / all: one tick per calendar month start.
    const d = new Date(start);
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    if (d.getTime() < start) d.setMonth(d.getMonth() + 1);
    while (d.getTime() <= end) {
      ticks.push(d.getTime());
      d.setMonth(d.getMonth() + 1);
    }
    return ticks;
  }, [timeRange, timeDomain]);

  // Hide generic Disk/GPU when per-device data exists — the scalar is one of those devices.
  const availableMetrics: MetricType[] = useMemo(() => {
    const base: MetricType[] = ['cpu', 'memory'];
    if (diskNames.length === 0) base.push('disk');
    if (gpuNames.length === 0) {
      if (chartData.some((d) => d.gpu != null && d.gpu > 0)) base.push('gpu');
      if (chartData.some((d) => d.gpuTemp !== undefined)) base.push('gpuTemp');
    }
    if (chartData.some((d) => d.cpuTemp !== undefined)) {
      base.push('cpuTemp');
    }
    return base;
  }, [chartData, diskNames.length, gpuNames.length]);

  const hasSelection = totalSelected > 0;

  const toggles = useMemo(() => {
    const result: GraphToggle[] = [];
    const devices = machine?.devices;
    const { primary, memory } = machine?.metrics ?? {};
    const cpu = resolveDevice(devices?.cpus, null, primary?.cpu);
    const ram = capacity(resolveMemoryTotalGb(memory));
    const diskDetail = (id: string, activity = false) => {
      const disk = devices?.disks.find(d => d.id === id);
      const name = disk?.label && disk.label !== id ? `${id} ${disk.label}` : id;
      return hardware(name, capacity(disk?.totalGb), activity ? 'read & write' : 'storage');
    };
    const gpuDetail = (id: string) => {
      const index = gpus?.findIndex(g => g.id === id) ?? -1;
      const gpu = gpus?.[index];
      const number = index >= 0 ? `GPU ${index + 1}` : gpuDisplayLabel(id);
      const model = gpu && gpuModel(gpu, index);
      const vram = capacity(gpu?.vramTotalGb);
      return {
        number,
        detail: hardware(number, model !== number ? model : undefined, vram && `${vram} VRAM`),
        compact: model !== number
          ? model?.replace(/^(NVIDIA |AMD )?(Quadro |GeForce )?/i, '').replace(/\s+\([^)]*\)$/, '')
          : undefined,
      };
    };

    for (const metric of availableMetrics) {
      if (metric === 'cpuTemp' || metric === 'gpuTemp') continue;
      const { color, label } = metricConfig[metric];
      const temp = tempSiblingOf(metric);
      const toggle: GraphToggle = { id: METRIC_PREFIX + metric, label, color, detail: label };
      if (temp) {
        toggle.pairedId = METRIC_PREFIX + temp;
        if (availableMetrics.includes(temp)) toggle.temperature = metricConfig[temp].color;
      }
      if (metric === 'cpu') {
        toggle.detail = hardware(
          cpu?.model && cpu.model !== 'Unknown' && cpu.model !== cpu.id ? cpu.model : label,
          cpu?.physicalCores ? `${cpu.physicalCores} core${cpu.physicalCores === 1 ? '' : 's'}` : undefined,
          cpu?.logicalCores ? `${cpu.logicalCores} thread${cpu.logicalCores === 1 ? '' : 's'}` : undefined,
        );
      } else if (metric === 'memory' && ram) {
        toggle.detail = `${ram} RAM`;
      } else if (metric === 'disk') {
        const disk = resolveDevice(devices?.disks, null, primary?.disk);
        if (disk) toggle.detail = diskDetail(disk.id);
      } else if (metric === 'gpu') {
        const gpu = resolveDevice(gpus, null, primary?.gpu);
        if (gpu) toggle.detail = gpuDetail(gpu.id).detail;
      }
      result.push(toggle);
    }
    // Keep usage and read/write activity adjacent for each drive.
    for (const drive of driveOrder) {
      const i = diskNames.indexOf(drive);
      if (i >= 0) result.push({
        id: DISK_PREFIX + drive, label: drive, detail: diskDetail(drive), icon: HardDrive, color: getDiskColors(i),
      });
      if (volumeIds.includes(drive)) result.push({
        id: DISK_IO_PREFIX + drive, label: drive, detail: diskDetail(drive, true), icon: ArrowDownUp, color: DISK_IO_COLORS.read,
      });
    }
    gpuNames.forEach((id, i) => {
      const colors = getGpuColors(i);
      result.push({
        id: GPU_PREFIX + id, label: gpuDisplayLabel(id), ...gpuDetail(id),
        color: colors.usage, temperature: colors.temp,
      });
    });
    nicNames.forEach((name, i) => {
      const speed = devices?.nics.find(n => n.id === name)?.linkSpeedMbps;
      const rate = speed && speed > 0 ? (speed >= 1000 ? `${speed / 1000} Gbps` : `${speed} Mbps`) : undefined;
      const { tx, rx } = getNicColors(i);
      result.push({ id: NIC_PREFIX + name, label: name, detail: hardware(name, rate), color: tx, receive: rx });
    });
    return result;
  }, [machine, availableMetrics, driveOrder, diskNames, volumeIds, gpus, gpuNames, gpuDisplayLabel, nicNames]);

  // The existing tab ids preserve click order across metric types. Hidden temperature
  // siblings and devices absent from this range don't count as extra selections.
  const selected = useMemo(() => {
    const byId = new Map(toggles.map(t => [t.id, t]));
    return tabIds.map(id => byId.get(id)).filter((t): t is GraphToggle => !!t).reverse();
  }, [toggles, tabIds]);

  const toggleMetric = (toggle?: GraphToggle) => {
    const idsFor = (t: GraphToggle) => t.pairedId && t.temperature ? [t.id, t.pairedId] : [t.id];
    let ids: string[];
    if (!toggle) {
      ids = selected.length === toggles.length ? [] : toggles.flatMap(idsFor);
    } else {
      const rest = tabIds.filter(id => id !== toggle.id && id !== toggle.pairedId);
      ids = selected.includes(toggle) ? rest : [...rest, ...idsFor(toggle)];
    }
    setTabIds(ids);
    if (isDemo) return;
    updateUserPreferences(
      { graphTabs: { ...(graphTabs || {}), [machineId]: ids } },
      { silent: true },
    ).catch(() => { /* fire-and-forget, like the range preference */ });
  };

  // Active Line dataKeys. `hidden` renders a transparent stroke (tooltip-only data);
  // `axis: 'bytes'` / `'temp'` bind to the bytes / °C scale axes so byte/sec and °C
  // don't blow out the shared 0-100% scale. `device` groups one piece of hardware's
  // lines (CPU usage + temperature, a NIC's TX/RX, a drive's storage + activity) so axis
  // labels switch per device, not per line.
  const activeLines = useMemo(() => {
    const lines: { key: string; color: string; label: string; device: string; hidden?: boolean; axis?: 'bytes' | 'temp' }[] = [];

    // Standard metrics; a temperature belongs to its usage metric's device.
    for (const metric of effectiveMetrics) {
      const config = metricConfig[metric];
      if (config) {
        const isTemp = metric === 'cpuTemp' || metric === 'gpuTemp';
        const device = metric === 'cpuTemp' ? 'cpu' : metric === 'gpuTemp' ? 'gpu' : metric;
        lines.push({ key: metric, color: config.color, label: config.label, device, axis: isTemp ? 'temp' : undefined });
      }
    }

    // Per-NIC lines, same dual-family routing as disk IO: percent mode draws
    // `_tx_util`/`_rx_util` with hidden `_tx`/`_rx` bytes siblings for the tooltip;
    // bytes mode draws `_tx`/`_rx` on the bytes axis and needs no siblings.
    for (const nicName of selectedNics) {
      const nicIdx = nicNames.indexOf(nicName);
      const colors = getNicColors(nicIdx >= 0 ? nicIdx : 0);
      const device = `nic:${nicName}`;
      if (networkMode === 'percent') {
        lines.push({ key: `${nicName}_tx_util`, color: colors.tx, label: `${nicName} TX`, device });
        lines.push({ key: `${nicName}_rx_util`, color: colors.rx, label: `${nicName} RX`, device });
        lines.push({ key: `${nicName}_tx`, color: colors.tx, label: `${nicName} TX (bps)`, device, hidden: true });
        lines.push({ key: `${nicName}_rx`, color: colors.rx, label: `${nicName} RX (bps)`, device, hidden: true });
      } else {
        lines.push({ key: `${nicName}_tx`, color: colors.tx, label: `${nicName} TX`, device, axis: 'bytes' });
        lines.push({ key: `${nicName}_rx`, color: colors.rx, label: `${nicName} RX`, device, axis: 'bytes' });
      }
    }

    // Per-disk lines: one usage% line per disk
    for (const diskName of selectedDisks) {
      const diskIdx = diskNames.indexOf(diskName);
      const color = getDiskColors(diskIdx >= 0 ? diskIdx : 0);
      lines.push({ key: `${diskName}_pct`, color, label: diskName, device: `drive:${diskName}` });
    }

    // Per-GPU lines: usage% + temperature per GPU
    for (const gpuName of selectedGpus) {
      const gpuIdx = gpuNames.indexOf(gpuName);
      const colors = getGpuColors(gpuIdx >= 0 ? gpuIdx : 0);
      const label = gpuDisplayLabel(gpuName);
      const device = `gpu:${gpuName}`;
      lines.push({ key: `${gpuName}_usage`, color: colors.usage, label, device });
      lines.push({ key: `${gpuName}_temp`, color: colors.temp, label, device, axis: 'temp' });
    }

    // Per-volume disk IO: 2 visible lines (read + write) per volume. percent mode draws
    // `_pct` with hidden bytes siblings for the tooltip; bytes mode draws the bytes keys.
    for (const volumeId of effectiveDiskIO) {
      // Same device as the drive's storage line, so the two keep their label sides.
      const device = `drive:${volumeId}`;
      if (diskIOMode === 'percent') {
        lines.push({ key: `${volumeId}_io_read_pct`, color: DISK_IO_COLORS.read, label: `${volumeId} read`, device });
        lines.push({ key: `${volumeId}_io_write_pct`, color: DISK_IO_COLORS.write, label: `${volumeId} write`, device });
        lines.push({ key: `${volumeId}_io_read`, color: DISK_IO_COLORS.read, label: `${volumeId} read (bps)`, device, hidden: true });
        lines.push({ key: `${volumeId}_io_write`, color: DISK_IO_COLORS.write, label: `${volumeId} write (bps)`, device, hidden: true });
      } else {
        lines.push({ key: `${volumeId}_io_read`, color: DISK_IO_COLORS.read, label: `${volumeId} read`, device, axis: 'bytes' });
        lines.push({ key: `${volumeId}_io_write`, color: DISK_IO_COLORS.write, label: `${volumeId} write`, device, axis: 'bytes' });
      }
    }

    return lines;
  }, [effectiveMetrics, selectedNics, nicNames, networkMode, selectedDisks, diskNames, selectedGpus, gpuNames, effectiveDiskIO, diskIOMode, gpuDisplayLabel]);

  // °C scale for the visible temperature lines; null when there are none. 0-100°C
  // normally, widening in 5°C steps when a visible reading runs hotter.
  const tempAxis = useMemo((): AxisScaleSpec | null => {
    const tempKeys = activeLines.filter((line) => line.axis === 'temp').map((line) => line.key);
    if (tempKeys.length === 0) return null;
    const [start, end] = timeDomain;
    let max = 0;
    for (const d of chartData) {
      if (d.time < start || d.time > end) continue;
      for (const key of tempKeys) {
        const v = d[key];
        if (typeof v === 'number' && v > max) max = v;
      }
    }
    const step = Math.max(25, Math.ceil(max / 20) * 5);
    return {
      domainMax: step * 4,
      ticks: [0, step, step * 2, step * 3, step * 4],
      format: (value) => `${value}°C`,
    };
  }, [activeLines, chartData, timeDomain]);

  // Stats-grid cards. `format: 'throughput'` renders byte rates; `valueKey` overrides the
  // avg/max/min source, so disk-IO cards hover the visible `_pct` line but report bytes.
  const statsKeys = useMemo(() => {
    const keys: {
      key: string; label: string; color: string; isNetwork: boolean;
      unit?: string; format?: 'throughput'; valueKey?: string;
      showThermometer?: boolean; direction?: 'tx' | 'rx'; gpu?: GraphToggle;
    }[] = [];

    // Order mirrors the toggle-button row: metrics → drives → GPUs → NICs.

    // Iterate availableMetrics for deterministic order; inject each temp sibling after its base.
    const seenMetrics = new Set<MetricType>();
    const pushMetricCard = (metric: MetricType) => {
      if (seenMetrics.has(metric)) return;
      seenMetrics.add(metric);
      const config = metricConfig[metric];
      if (!config) return;
      keys.push({
        key: metric,
        label: config.label,
        color: config.color,
        isNetwork: false,
        // cpuTemp/gpuTemp share the base label; the thermometer icon distinguishes them.
        showThermometer: metric === 'cpuTemp' || metric === 'gpuTemp',
      });
    };
    for (const metric of availableMetrics) {
      if (metric === 'cpuTemp' || metric === 'gpuTemp') continue; // inserted after base
      if (effectiveMetrics.includes(metric)) pushMetricCard(metric);
      const temp = tempSiblingOf(metric);
      if (temp && effectiveMetrics.includes(temp)) pushMetricCard(temp);
    }
    // Safety net: a standalone temp whose base isn't in availableMetrics.
    for (const metric of effectiveMetrics) pushMetricCard(metric);

    // Drive cards mirror the toggle row: storage card, then read/write IO.
    for (const drive of driveOrder) {
      if (selectedDisks.includes(drive)) {
        const diskIdx = diskNames.indexOf(drive);
        const color = getDiskColors(diskIdx >= 0 ? diskIdx : 0);
        keys.push({ key: `${drive}_pct`, label: drive, color, isNetwork: false, unit: '%' });
      }
      if (effectiveDiskIO.includes(drive)) {
        // `key` matches the mode-dependent visible line so hover dimming hits it;
        // `valueKey` is always bytes so avg/max/min stay in KB/MB/GB.
        const readKey = diskIOMode === 'percent' ? `${drive}_io_read_pct` : `${drive}_io_read`;
        const writeKey = diskIOMode === 'percent' ? `${drive}_io_write_pct` : `${drive}_io_write`;
        keys.push({
          key: readKey,
          valueKey: `${drive}_io_read`,
          label: `${drive} read`,
          color: DISK_IO_COLORS.read,
          isNetwork: false,
          format: 'throughput',
        });
        keys.push({
          key: writeKey,
          valueKey: `${drive}_io_write`,
          label: `${drive} write`,
          color: DISK_IO_COLORS.write,
          isNetwork: false,
          format: 'throughput',
        });
      }
    }

    // GPU cards — usage + temp per GPU, in the same order as the GPU toggles.
    for (const gpuName of selectedGpus) {
      const gpuIdx = gpuNames.indexOf(gpuName);
      const colors = getGpuColors(gpuIdx >= 0 ? gpuIdx : 0);
      const gpu = toggles.find(toggle => toggle.id === GPU_PREFIX + gpuName);
      const label = gpu?.label ?? gpuDisplayLabel(gpuName);
      keys.push({ key: `${gpuName}_usage`, label, gpu, color: colors.usage, isNetwork: false, unit: '%' });
      keys.push({ key: `${gpuName}_temp`, label, gpu, color: colors.temp, isNetwork: false, unit: '°C', showThermometer: true });
    }

    // NIC cards: TX + RX per NIC, direction shown as an arrow icon rather than a
    // " TX"/" RX" suffix. `key` matches the mode-dependent visible line so hover hits it;
    // bytes mode swaps the percent-with-throughput format for throughput-only.
    for (const nicName of selectedNics) {
      const nicIdx = nicNames.indexOf(nicName);
      const colors = getNicColors(nicIdx >= 0 ? nicIdx : 0);
      if (networkMode === 'percent') {
        keys.push({ key: `${nicName}_tx_util`, label: nicName, color: colors.tx, isNetwork: true, direction: 'tx' });
        keys.push({ key: `${nicName}_rx_util`, label: nicName, color: colors.rx, isNetwork: true, direction: 'rx' });
      } else {
        keys.push({
          key: `${nicName}_tx`,
          label: nicName,
          color: colors.tx,
          isNetwork: false,
          format: 'throughput',
          direction: 'tx',
        });
        keys.push({
          key: `${nicName}_rx`,
          label: nicName,
          color: colors.rx,
          isNetwork: false,
          format: 'throughput',
          direction: 'rx',
        });
      }
    }

    return keys;
  }, [availableMetrics, effectiveMetrics, selectedNics, nicNames, networkMode, selectedDisks, diskNames, driveOrder, selectedGpus, gpuNames, effectiveDiskIO, diskIOMode, gpuDisplayLabel, toggles]);

  // Cards that render; a card with no samples in range is skipped.
  const visibleCardKeys = useMemo(
    () =>
      new Set(
        statsKeys
          .filter(({ key, valueKey }) => chartData.some((d) => d[valueKey ?? key] != null))
          .map(({ key }) => key),
      ),
    [statsKeys, chartData],
  );
  const cardCount = visibleCardKeys.size;
  const tiled = cardCount > 2;
  // Split the row after subtracting its 0.625rem gaps. Avoid a lone fourth card,
  // and keep five or six cards in two balanced rows on wide screens.
  const cardLayout = tiled
    ? cn(
        'min-w-0 basis-full gap-1.5 py-2 pr-2 @max-[20rem]:flex-col',
        '@min-[41rem]:basis-[calc((100%-0.625rem)/2)]',
        cardCount !== 4 && '@min-[62rem]:basis-[calc((100%-1.25rem)/3)]',
        (cardCount === 4 || cardCount > 6) && '@min-[82rem]:basis-[calc((100%-1.875rem)/4)]',
      )
    : 'gap-3.5 py-[9px] pr-3.5 @max-[590px]:w-full @max-[590px]:justify-between @max-[590px]:gap-1.5 @max-[590px]:py-2 @max-[590px]:pr-2';

  // A pin applies only while its card renders. While the metric is toggled off, a
  // disk/NIC mode flip has swapped its line, or the range holds no samples, the pin sits
  // inert (rather than dimming every line with no card left to click) and resumes if the
  // card returns.
  const activePinnedKey = pinnedKey !== null && visibleCardKeys.has(pinnedKey) ? pinnedKey : null;
  const togglePin = (key: string) => setPinnedKey((prev) => (prev === key ? null : key));

  // Hover previews a card's line; a pin holds it while the pointer is elsewhere.
  const focusKey = hoveredKey ?? activePinnedKey;

  // Visible lines with the axis and device each reads off.
  const visibleLines = useMemo(
    () =>
      activeLines
        .filter((line) => !line.hidden)
        .map((line) => ({ key: line.key, axis: line.axis ?? ('default' as const), device: line.device })),
    [activeLines],
  );

  // Label columns: at most one per side, never two units stacked on a side, and never a
  // unit that doesn't apply to what's in focus. Idle, the first unit present labels the
  // left column (a lone NIC reads off the left rather than beside an empty percent
  // gutter) and the second the right. A solo'd metric (hovered or pinned card) labels
  // the left with its own unit and leaves the right empty. With three units, the line
  // nearest the cursor brings its device's units in that same order, so a GPU's % and
  // °C keep their sides as the cursor moves between its lines, and a one-unit device (a
  // NIC) labels the left only. Columns come and go only with the unit count and keep the
  // widest unit's width even when empty, so focus never shifts the plot.
  const shownAxes = AXIS_PRIORITY.filter((axis) => visibleLines.some((line) => line.axis === axis));
  const cursorTracked = shownAxes.length > 2;
  const soloAxis = visibleLines.find((line) => line.key === focusKey)?.axis;
  const cursorAxes = AXIS_PRIORITY.filter((axis) =>
    visibleLines.some((line) => line.device === cursorDevice && line.axis === axis),
  );
  let labelAxes: readonly ChartAxisId[] = shownAxes;
  if (soloAxis) labelAxes = [soloAxis];
  else if (cursorTracked && cursorAxes.length > 0) labelAxes = cursorAxes;
  // A shown unit always has its scale; percent only satisfies the type.
  const scaleOf = (axis: ChartAxisId): AxisScaleSpec =>
    (axis === 'temp' ? tempAxis : axis === 'bytes' ? bytesAxis : null) ?? PERCENT_SCALE;
  const leftScale = scaleOf(labelAxes[0] ?? 'default');
  const hasRightColumn = shownAxes.length > 1;
  const rightScale = hasRightColumn && labelAxes.length > 1 ? scaleOf(labelAxes[1]) : null;
  const columnWidth = shownAxes.reduce((width, axis) => Math.max(width, AXIS_WIDTHS[axis]), AXIS_WIDTHS.default);

  return (
    <Card className="border-border bg-card-sunken py-0 gap-0">
      <CardContent className="@container p-3 sm:p-4">
        {/* On narrow panels only the description moves below the machine name. */}
        <div className="mb-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @min-[590px]:flex">
          <div className="min-w-0 @min-[590px]:max-w-[48%] @min-[590px]:shrink-0">
            {onSwitchMachine && machines && machines.length > MACHINE_SWITCHER_MIN ? (
              <MachineSwitcher
                currentId={machineId}
                label={machineName || machineId}
                machines={machines}
                onSelect={onSwitchMachine}
              />
            ) : (
              <span className="flex min-w-0 items-center gap-2 text-xl font-semibold text-foreground">
                <Monitor className="h-5 w-5 shrink-0 text-muted-foreground" />
                <span className="truncate">{machineName || machineId}</span>
              </span>
            )}
          </div>
          <MetricSummary selected={selected} />
          {/* Capture scenes dismiss the panel by this testid. */}
          <IconButton
            label="close"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            data-testid="metrics-detail-close-button"
            className="col-start-2 row-start-1 ml-auto bg-card border border-border text-muted-foreground hover:text-foreground shrink-0"
          >
            <X className="h-4 w-4" />
          </IconButton>
        </div>

        {/* Loading branch — historical-metrics fetch in flight. The 320px
            height matches the chart + stats area below so when the body
            commits there's no height shift. */}
        {loading ? (
          <div
            className="flex items-center justify-center h-[320px]"
            role="status"
            aria-live="polite"
            aria-busy="true"
            aria-label="loading metrics"
          >
            <ChartLoadingIndicator />
          </div>
        ) : (
        <div className="isolate animate-in fade-in duration-100">
        <div className="mb-3 flex min-w-0 items-center gap-2 @min-[940px]:gap-3">
          <MetricToggles toggles={toggles} selected={selected} onChange={toggleMetric} />
          <TimeRangeSelector value={timeRange} onChange={setTimeRange} />
        </div>

        {/* A tall tooltip can extend over the positioned cards below the plot. */}
        <div
          className="relative z-10 h-[280px] w-full rounded-lg border border-border/40 bg-card p-2"
          onMouseLeave={() => setCursorDevice(null)}
        >
          {error ? (
            <div className="flex items-center justify-center h-full">
              <div className="text-destructive">{error}</div>
            </div>
          ) : chartData.length === 0 ? (
            <div className="flex items-center justify-center h-full text-center">
              <div className="text-muted-foreground">
                no data available for this time range.
                <br />
                <span className="text-sm text-muted-foreground/80">data appears as the agent collects metrics.</span>
              </div>
            </div>
          ) : !activeLines.some((line) => !line.hidden) ? (
            <div className="flex items-center justify-center h-full text-center">
              <div className="text-muted-foreground">
                no metrics selected.
                <br />
                <span className="text-sm text-muted-foreground/80">toggle a metric above to view its chart.</span>
              </div>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 12, right: 0, bottom: 5, left: 0 }}>
                <CartesianGrid
                  yAxisId="label-left"
                  strokeDasharray="3 3"
                  stroke="var(--chart-grid)"
                  opacity={0.7}
                />
                <XAxis
                  dataKey="time"
                  type="number"
                  domain={timeDomain}
                  ticks={xTicks}
                  tickFormatter={formatXAxisTick}
                  stroke="var(--chart-axis)"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  scale="time"
                />
                {/* Label axes: one per side, never two stacked on a side. No line binds
                    to them (allowDataOverflow lets an explicit domain render without
                    data), so relabeling a column never moves a line. */}
                <YAxis
                  yAxisId="label-left"
                  width={columnWidth}
                  domain={[0, leftScale.domainMax]}
                  ticks={leftScale.ticks}
                  allowDataOverflow
                  stroke="var(--chart-axis)"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={leftScale.format}
                />
                {/* Empty while a metric is solo'd (or a one-unit device is under the
                    cursor), but kept at its width so the plot never shifts. */}
                {hasRightColumn && (
                  <YAxis
                    yAxisId="label-right"
                    orientation="right"
                    width={columnWidth}
                    domain={[0, rightScale?.domainMax ?? PERCENT_SCALE.domainMax]}
                    ticks={rightScale?.ticks}
                    tick={rightScale !== null}
                    allowDataOverflow
                    stroke="var(--chart-axis)"
                    fontSize={11}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={rightScale?.format}
                  />
                )}
                {/* Scale axes the lines read off, all hidden: percent, °C, and bytes (disk
                    IO and NIC share one). allowDataOverflow pins each to exactly the
                    domain its labels show; width={0} because recharts still counts a
                    hidden axis's width when stacking axes on a side. */}
                <YAxis yAxisId="default" hide width={0} domain={[0, PERCENT_SCALE.domainMax]} allowDataOverflow />
                {tempAxis && <YAxis yAxisId="temp" hide width={0} domain={[0, tempAxis.domainMax]} allowDataOverflow />}
                {bytesAxis && <YAxis yAxisId="bytes" hide width={0} domain={[0, bytesAxis.domainMax]} allowDataOverflow />}
                {/* Tooltip-only lines (raw bytes behind percent rows), off every scale. */}
                <YAxis yAxisId="hidden" hide width={0} />
                {cursorTracked && <NearestDeviceProbe lines={visibleLines} onNearest={setCursorDevice} />}
                <Tooltip content={<ChartTooltip formatTime={formatTooltipTime} gpuLabels={gpuLabels} onlyKey={activePinnedKey ?? undefined} />} />
                {/* Baseline reference line to show full time range */}
                <ReferenceLine yAxisId="label-left" y={0} stroke="var(--chart-reference)" strokeDasharray="3 3" />
                {activeLines.map((line) => {
                  if (line.hidden) {
                    // Tooltip-only lines on their own axis so raw bytes don't blow out the 0-100% scale.
                    return (
                      <Line
                        key={line.key}
                        yAxisId="hidden"
                        type="monotone"
                        dataKey={line.key}
                        stroke="transparent"
                        strokeWidth={0}
                        dot={false}
                        activeDot={false}
                        isAnimationActive={false}
                        legendType="none"
                      />
                    );
                  }
                  // axis: 'bytes' → auto-scaled bytes, 'temp' → °C, unset → shared percent.
                  // Dimmed lines drop their hover dot so a pinned line scrubs alone.
                  const yAxisId = line.axis ?? 'default';
                  const isFocused = focusKey === line.key;
                  const isDimmed = focusKey !== null && !isFocused;
                  return (
                    <Line
                      key={line.key}
                      yAxisId={yAxisId}
                      type="monotone"
                      dataKey={line.key}
                      name={line.label}
                      stroke={line.color}
                      strokeWidth={isFocused ? 3 : 2}
                      strokeOpacity={isDimmed ? 0.15 : 1}
                      dot={false}
                      activeDot={isDimmed ? false : { r: 4, strokeWidth: 2 }}
                      isAnimationActive={false}
                    />
                  );
                })}
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>

        {/* Equal columns with a centered last row. Keep a single pair compact. */}
        {chartData.length > 0 && hasSelection && (
          <div
            className="mt-3 flex flex-wrap justify-center gap-2.5"
            onMouseLeave={() => setHoveredKey(null)}
          >
            {statsKeys.map(({ key, valueKey, label, color, isNetwork, unit: explicitUnit, format, showThermometer, direction, gpu }) => {
              const sourceKey = valueKey ?? key;
              const values = chartData
                .map((d) => d[sourceKey] as number | undefined)
                .filter((v): v is number => v != null);

              if (values.length === 0) return null;

              const avg = values.reduce((a, b) => a + b, 0) / values.length;
              const max = Math.max(...values);
              const min = Math.min(...values);

              // For network stats, also compute throughput averages
              const throughputKey = isNetwork ? key.replace('_util', '') : null;
              const throughputValues = throughputKey
                ? chartData.map((d) => d[throughputKey] as number | undefined).filter((v): v is number => v != null)
                : [];
              const avgThroughput = throughputValues.length > 0
                ? throughputValues.reduce((a, b) => a + b, 0) / throughputValues.length
                : 0;

              const unit = explicitUnit ?? (isNetwork ? '%' : (metricConfig[key as MetricType]?.unit ?? '%'));

              const formatValue = (value: number) => {
                if (format !== 'throughput') return `${value.toFixed(1)}${unit}`;
                const rate = formatDiskIO(value);
                if (!tiled) return rate;
                const [amount, suffix] = rate.split(' ');
                return <>{amount} <span className="text-[10px] font-medium text-muted-foreground">{suffix}</span></>;
              };

              const isPinned = activePinnedKey === key;
              const networkRate = isNetwork ? formatThroughput(avgThroughput) : null;
              const sublabel = networkRate ? `avg ${networkRate}` : gpu?.compact;
              return (
                <div
                  key={key}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isPinned}
                  title={isPinned ? 'click to unpin' : 'click to pin'}
                  className={cn(
                    'relative flex max-w-full items-center rounded-lg border border-border/60 bg-card pl-4 transition cursor-pointer',
                    cardLayout,
                    isPinned ? 'bg-accent ring-1 ring-primary/40' : 'hover:bg-accent/40',
                    activePinnedKey !== null && !isPinned && 'opacity-50 hover:opacity-100 focus-visible:opacity-100',
                  )}
                  onMouseEnter={() => setHoveredKey(key)}
                  onClick={() => togglePin(key)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      togglePin(key);
                    }
                  }}
                >
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-y-1.5 left-1.5 w-[3px] rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  {isPinned && (
                    <span className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-primary/50 bg-card text-primary">
                      <Pin className="h-2.5 w-2.5" aria-hidden />
                    </span>
                  )}
                  {/* Metric label — left. Thermometer icon for temp entries
                      (cpuTemp/gpuTemp and per-GPU _temp), ArrowUp/ArrowDown
                      for NIC TX/RX. Both disambiguate siblings that share the
                      same base label (CPU usage vs CPU temp, Ethernet TX vs
                      Ethernet RX). */}
                  <div className={cn(
                    'min-w-0 border-r border-border text-xs font-medium text-foreground',
                    tiled ? 'flex h-8 flex-1 flex-col justify-center pr-1.5 @max-[20rem]:w-full @max-[20rem]:flex-row @max-[20rem]:items-center @max-[20rem]:justify-start @max-[20rem]:gap-2 @max-[20rem]:border-0'
                      : 'flex min-h-[26px] items-center pr-3.5 @max-[590px]:pr-2',
                  )} title={tiled ? label : undefined}>
                    <div className="flex min-w-0 items-center gap-1">
                      <span className={tiled ? 'truncate' : 'wrap-anywhere'}>{tiled && gpu?.number ? gpu.number : label}</span>
                      {showThermometer && <Thermometer className="h-3 w-3 shrink-0" />}
                      {direction === 'tx' && <ArrowUp className="h-3 w-3 shrink-0" />}
                      {direction === 'rx' && <ArrowDown className="h-3 w-3 shrink-0" />}
                    </div>
                    {tiled && sublabel && <span className="truncate text-[11px] font-normal text-muted-foreground">{sublabel}</span>}
                  </div>
                  <div className={cn(
                    'text-center text-xs leading-tight tabular-nums',
                    tiled ? 'grid w-[62%] min-w-[12.75rem] shrink-0 grid-cols-3 whitespace-nowrap @max-[20rem]:w-full'
                      : 'flex gap-3.5 @max-[360px]:gap-2',
                  )}>
                    <div>
                      <div className="mb-0.5 text-[11px] text-muted-foreground">min</div>
                      <div className="font-semibold text-foreground">{formatValue(min)}</div>
                    </div>
                    <div>
                      <div className="mb-0.5 text-[11px] text-muted-foreground">avg</div>
                      <div className="font-semibold text-foreground">
                        {formatValue(avg)}
                        {networkRate && !tiled && (
                          <span className="ml-0.5 inline-block whitespace-nowrap font-normal text-muted-foreground @max-[360px]:ml-0 @max-[360px]:block">
                            ({networkRate})
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="mb-0.5 text-[11px] text-muted-foreground">max</div>
                      <div className="font-semibold text-foreground">{formatValue(max)}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </div>
        )}
      </CardContent>
    </Card>
  );
}
