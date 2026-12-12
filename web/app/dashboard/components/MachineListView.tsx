/**
 * Machines table with expandable process rows. Hidden on mobile; the dashboard toggles it
 * against card view on desktop.
 */

'use client';

import React, { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMinuteTick } from '@/hooks/useMinuteTick';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MachineContextMenu } from '@/components/MachineContextMenu';
import { MachineStatusPill } from '@/components/MachineStatusPill';
import { ControlUpgradeLink, MachinePlanLock, MachinePlanNotice, type PlanSite } from '@/components/plan/MachinePlanNotice';
import { useDemoContext } from '@/contexts/DemoContext';
import { SparklineChart } from '@/components/charts';
import { ChevronDown, Pencil, Copy, Square, Plus, Clock, Monitor, Cog, Settings2, MoreVertical, BellOff, RotateCcw } from 'lucide-react';
import OsLabel from '@/components/OsLabel';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu';
import { useAuth } from '@/contexts/AuthContext';
import { formatScheduleSummary } from '@/components/ScheduleEditor';
import { cn } from '@/lib/utils';
import { BLOCK_COLORS } from '@/lib/scheduleDefaults';
import { effectiveLaunchMode, effectiveSchedules } from '@/lib/processLaunch';
import { formatTemperature, getTemperatureColorClass } from '@/lib/temperatureUtils';
import { resolveMemoryTotalGb } from '@/lib/machineMemory';
import { activeHoursGuardOf, type PowerCommandOptions, type PowerCommandSent } from '@/lib/activeHours';
import { formatStorageRange } from '@/lib/storageUtils';
import { getUsageColorClass } from '@/lib/usageColorUtils';
import { formatHeartbeatTime, formatMachineLocalClock, formatTimezoneShortName, getDisplayTimezone } from '@/lib/timeUtils';
import { machineClockTooltip } from '@/lib/scheduleClockCopy';
import { formatThroughput, formatThroughputShort } from '@/lib/networkUtils';
import { DISK_IO_COLORS, formatDiskIO } from '@/lib/diskIOUtils';
import { dashboardDevices, gpuModel, resolveDevice, unionIds } from '@/lib/deviceResolvers';
import type { DeviceKind, DeviceSelection, UseDevicePrefsResult } from '@/hooks/useDevicePrefs';
import { useCanAdminMachine } from '@/hooks/useCanAdminMachine';
import { useMemberLock } from '@/hooks/useMemberLock';
import { useAllSparklineData } from '@/hooks/useSparklineData';
import type { Machine, Process, LaunchMode, ScheduleBlock } from '@/hooks/useFirestore';
import type { MetricType } from '@/components/charts';

/** Per-kind device id union across visible machines; populates the column-header dropdowns. */
interface DeviceUnion {
  cpus: string[];
  disks: string[];
  gpus: string[];
  nics: string[];
}

/** Which column headers should render a device dropdown (vs. plain label). */
interface ShowDropdownFlags {
  cpu: boolean;
  disk: boolean;
  gpu: boolean;
  nic: boolean;
}

interface DeviceMenuProps {
  label: string;
  kind: DeviceKind;
  showDropdown: boolean;
  options: (string | { id: string; label: string })[];
  selectedId: string | undefined;
  onSelect: (kind: DeviceKind, id: string | null) => void;
  machineId?: string;
  columnDefault?: string;
}

function DeviceMenu({
  label, kind, showDropdown, options, selectedId, onSelect, machineId, columnDefault,
}: DeviceMenuProps) {
  if (!showDropdown) return <span className="truncate" title={label}>{label}</span>;

  const items = options.map(option => typeof option === 'string' ? { id: option, label: option } : option);
  const selected = items.find(item => item.id === selectedId)?.id;
  const displayLabel = !machineId && selected ? `${label}: ${selected}` : label;
  const inherit = columnDefault && !selectedId;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={machineId ? `choose ${kind} for ${machineId}, showing ${label}` : undefined}
          title={displayLabel}
          onClick={e => e.stopPropagation()}
          className={cn('inline-flex max-w-full min-w-0 items-center gap-1 cursor-pointer',
            machineId ? 'relative z-[2] rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted' : 'text-foreground')}
        >
          <span className="truncate">{displayLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-80" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="border-border bg-raised" onClick={e => e.stopPropagation()}>
        <DropdownMenuRadioGroup
          value={inherit ? 'column' : selected ?? ''}
          onValueChange={value => {
            if (columnDefault && value === 'column') onSelect(kind, null);
            else onSelect(kind, value || (columnDefault ? 'auto' : null));
          }}
        >
          {columnDefault && (
            <DropdownMenuRadioItem value="column" className="cursor-pointer">
              use column default
            </DropdownMenuRadioItem>
          )}
          <DropdownMenuRadioItem value="" className="cursor-pointer">
            auto (most active)
          </DropdownMenuRadioItem>
          {items.map(({ id, label }) => (
            <DropdownMenuRadioItem key={id} value={id} className="cursor-pointer">
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MachineDevicePicker({
  kind, machineId, options, current, pins, columns, onPick,
}: {
  kind: 'gpu' | 'disk';
  machineId: string;
  options: { id: string; label: string }[];
  current: { id: string };
  pins?: DeviceSelection;
  columns?: DeviceSelection;
  onPick?: UseDevicePrefsResult['setMachinePref'];
}) {
  const label = options.find(o => o.id === current.id)?.label;
  if (!label) return null;
  return (
    <DeviceMenu
      kind={kind}
      machineId={machineId}
      label={label}
      showDropdown={options.length > 1 && !!onPick}
      options={options}
      selectedId={pins?.[kind]}
      columnDefault={columns?.[kind]}
      onSelect={(_, id) => onPick?.(machineId, kind, id)}
    />
  );
}

/**
 * COLUMN WIDTH BUDGET — keep the header and `MachineRow`'s cells in sync.
 *
 * The table is `tableLayout: 'fixed'`, so these declared widths ARE the layout at
 * each tier's narrowest viewport; above that the surplus is distributed
 * proportionally, and below it the columns do NOT shrink — the table just
 * overflows its card into a horizontal scrollbar. So each tier's sum must clear
 * the container at that tier's breakpoint: `main` is `p-3 md:p-4` and the card
 * adds a 1px border, leaving `viewport - 26` below md and `viewport - 34` from md.
 *
 *   tier        sum   container at breakpoint
 *   sm  (640)   542   614
 *   md  (768)   638   734
 *   lg (1024)   978   990   ← binding constraint
 *   xl (1280)  1108  1246
 *
 * lg used to sum to 1034 against 990, which scrolled sideways from 1024 up to
 * ~1065 — the one band where every column is declared but the viewport hasn't
 * caught up. Adding or widening a column here means re-checking that row.
 *
 * The trailing actions column is `w-12`, not `w-10`: its trigger is `h-8 w-8`
 * and the cell's `p-2` leaves only 24px, so at w-10 the button rendered flush
 * against the card's right border.
 */

interface MachineTableHeaderProps {
  deviceUnion: DeviceUnion;
  showDropdown: ShowDropdownFlags;
  listPref: DeviceSelection;
  setListPref: (kind: DeviceKind, id: string | null) => void;
}

// Memoized against metrics-tick flicker. Memo compares props by reference, so callers must
// pass stable listPref/setListPref and a memoized deviceUnion/showDropdown.
const MachineTableHeader = memo(function MachineTableHeader({
  deviceUnion,
  showDropdown,
  listPref,
  setListPref,
}: MachineTableHeaderProps) {
  return (
    <TableHeader className="sticky top-0 z-10 bg-card-header header-lit">
      <TableRow className="border-border/60 hover:bg-transparent">
        <TableHead className="text-foreground w-8"></TableHead>
        <TableHead className="text-foreground w-[130px]">hostname</TableHead>
        <TableHead className="text-foreground w-[72px]">status</TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 sm:w-[150px] sm:overflow-visible sm:!px-2">
          <DeviceMenu
            label="cpu"
            kind="cpu"
            showDropdown={showDropdown.cpu}
            options={deviceUnion.cpus}
            selectedId={listPref.cpu}
            onSelect={setListPref}
          />
        </TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 sm:w-[110px] sm:overflow-visible sm:!px-2">ram</TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 lg:w-[150px] lg:overflow-visible lg:!px-2">
          <DeviceMenu
            label="disk"
            kind="disk"
            showDropdown={showDropdown.disk}
            options={deviceUnion.disks}
            selectedId={listPref.disk}
            onSelect={setListPref}
          />
        </TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 lg:w-[190px] lg:overflow-visible lg:!px-2">
          <DeviceMenu
            label="gpu"
            kind="gpu"
            showDropdown={showDropdown.gpu}
            options={deviceUnion.gpus}
            selectedId={listPref.gpu}
            onSelect={setListPref}
          />
        </TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 xl:w-[130px] xl:overflow-visible xl:!px-2">
          <DeviceMenu
            label="network"
            kind="nic"
            showDropdown={showDropdown.nic}
            options={deviceUnion.nics}
            selectedId={listPref.nic}
            onSelect={setListPref}
          />
        </TableHead>
        <TableHead className="text-foreground w-0 overflow-hidden !px-0 md:w-[96px] md:overflow-visible md:!px-2">last heartbeat</TableHead>
        <TableHead className="text-foreground w-12"></TableHead>
      </TableRow>
    </TableHeader>
  );
});

/**
 * the list view's table: its header offers a device dropdown wherever a listed
 * machine has more than one, and `children` are its rows (`MachineRow`). /demo
 * renders it too, so the two cannot drift apart.
 */
export function MachineTable({
  machines,
  listPref,
  setListPref,
  children,
}: {
  machines: readonly Machine[];
  listPref: DeviceSelection;
  setListPref: (kind: DeviceKind, id: string | null) => void;
  children: React.ReactNode;
}) {
  const deviceUnion = useMemo<DeviceUnion>(() => ({
    cpus:  unionIds(machines.map(m => m.devices?.cpus?.map(c => c.id) ?? [])),
    disks: unionIds(machines.map(m => m.devices?.disks?.map(d => d.id) ?? [])),
    gpus:  unionIds(machines.map(m => m.devices?.gpus?.map(gpuModel) ?? [])),
    nics:  unionIds(machines.map(m => m.devices?.nics?.map(n => n.id) ?? [])),
  }), [machines]);
  const showDropdown = useMemo<ShowDropdownFlags>(() => ({
    cpu:  machines.some(m => (m.devices?.cpus?.length  ?? 0) > 1),
    disk: machines.some(m => (m.devices?.disks?.length ?? 0) > 1),
    gpu:  machines.some(m => (m.devices?.gpus?.length  ?? 0) > 1),
    nic:  machines.some(m => (m.devices?.nics?.length  ?? 0) > 1),
  }), [machines]);

  return (
    /* overflow-x-auto (not hidden) gives the fixed-layout table's own scroller
       somewhere to go instead of clipping; overflow-y-hidden keeps the rounded
       corners clipping the first/last rows. */
    <div className="rounded-xl border border-border/60 bg-card-sunken overflow-x-auto overflow-y-hidden">
      <Table style={{ contain: 'layout', tableLayout: 'fixed' }}>
        <MachineTableHeader
          deviceUnion={deviceUnion}
          showDropdown={showDropdown}
          listPref={listPref}
          setListPref={setListPref}
        />
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  );
}

interface MachineRowProps {
  machine: Machine;
  isExpanded: boolean;
  currentSiteId: string;
  siteTimezone: string;
  siteTimeFormat: '12h' | '24h';
  /**
   * `sites/{siteId}.schedulesFollowSiteTime`, straight off the Firestore
   * snapshot (`useCurrentSite` / `useSites`). Three-state: `undefined` = never
   * asked, `false` = declined, `true` = site time. Do not source it from
   * `GET /api/sites`, which collapses the first two. Left unset, the clock
   * tooltip renders exactly as it did before the site-time work.
   */
  schedulesFollowSiteTime?: boolean;
  userPreferences: { temperatureUnit: 'C' | 'F' };
  isSiteAdmin?: boolean;
  onToggleExpanded: () => void;
  onEditProcess: (process: Process) => void;
  onDuplicateProcess?: (process: Process) => void;
  onCreateProcess: () => void;
  onKillProcess: (processId: string, processName: string) => void;
  onRestartProcess: (processId: string, processName: string) => void;
  onSetLaunchMode: (processId: string, processName: string, mode: LaunchMode, exePath: string, schedules?: ScheduleBlock[] | null) => void;
  onConfigureSchedule?: (process: Process) => void;
  onRemoveMachine: () => void;
  onMetricClick?: (metricType: MetricType) => void;
  onRestart?: (options?: PowerCommandOptions) => Promise<PowerCommandSent | void>;
  onShutdown?: (options?: PowerCommandOptions) => Promise<PowerCommandSent | void>;
  onCancelRestart?: () => Promise<void>;
  onScreenshot?: () => void;
  onSwoop?: () => void;
  onSwoopApp?: () => void;
  /** The site has swoop off: the menu offers its switch instead (MachineContextMenu). */
  swoopOff?: boolean;
  /** the viewer's swoop mode here is none: the menu offers no swoop (MachineContextMenu). */
  noSwoop?: boolean;
  onSiteSettings?: () => void;
  showLocalClock?: boolean;
  devicePrefs?: UseDevicePrefsResult;
  /** set when the machine falls outside owlette free's limit (`useSitePlan`): the machines it covers. */
  planLimit?: number | null;
  controlLocked?: boolean;
  swoopLocked?: boolean;
  hootLocked?: boolean;
  /** who may upgrade the site, for the lock rows (`useSitePlan`). */
  planSite?: PlanSite;
}

// Memoized: the dashboard hands every row stable props, so a heartbeat
// re-renders only the row whose machine changed.
export const MachineRow = memo(function MachineRow({
  machine,
  isExpanded,
  currentSiteId,
  siteTimezone,
  siteTimeFormat,
  schedulesFollowSiteTime,
  userPreferences,
  isSiteAdmin,
  onToggleExpanded,
  onEditProcess,
  onDuplicateProcess,
  onCreateProcess,
  onKillProcess,
  onRestartProcess,
  onSetLaunchMode,
  onConfigureSchedule,
  onRemoveMachine,
  onMetricClick,
  onRestart,
  onShutdown,
  onCancelRestart,
  onScreenshot,
  onSwoop,
  onSwoopApp,
  swoopOff,
  noSwoop,
  onSiteSettings,
  showLocalClock,
  devicePrefs,
  planLimit,
  controlLocked,
  swoopLocked,
  hootLocked,
  planSite,
}: MachineRowProps) {
  const planLocked = planLimit != null;
  // Held keeps the row mounted through the close animation.
  // `animOpen` lags `isExpanded` by one frame on open so the row mounts at grid-rows-[0fr]
  // and CSS sees a transition to [1fr] — without the lag both renders see 1fr and nothing
  // animates.
  const [heldExpanded, setHeldExpanded] = useState(isExpanded);
  // False at seed so a mounted-as-expanded row still gets a real 0fr → 1fr transition.
  const [animOpen, setAnimOpen] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  if (isExpanded && !heldExpanded) {
    setHeldExpanded(true);
  }
  useEffect(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    // Next frame, so the mount frame's grid-rows class commits and the transition has a
    // from-state.
    const raf = requestAnimationFrame(() => setAnimOpen(isExpanded));
    if (!isExpanded && heldExpanded) {
      closeTimerRef.current = setTimeout(() => setHeldExpanded(false), 220);
    }
    return () => {
      cancelAnimationFrame(raf);
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [isExpanded, heldExpanded]);
  const pref = devicePrefs?.prefs.listView ?? {};
  const pins = devicePrefs?.machinePref(machine.machineId);
  const { diskDevice, gpuDevice, diskOptions, gpuOptions, history } = dashboardDevices(machine, pins, pref);
  const picker = { machineId: machine.machineId, pins, columns: pref, onPick: devicePrefs?.setMachinePref };
  const primary = machine.metrics?.primary;
  const cpuDevice = resolveDevice(machine.devices?.cpus, pref.cpu, primary?.cpu);
  const nicDevice = resolveDevice(machine.devices?.nics, pref.nic, primary?.nic);

  // shows used alone when no total can be resolved.
  const memoryPercent = machine.metrics?.memory?.percent ?? 0;
  const memoryUsedGb = machine.metrics?.memory?.usedGb;
  const resolvedMemoryTotalGb = resolveMemoryTotalGb(machine.metrics?.memory);
  const memoryTotalGb =
    resolvedMemoryTotalGb !== null ? Math.round(resolvedMemoryTotalGb * 10) / 10 : null;
  const isDemo = !!useDemoContext();
  const { userPreferences: fullPrefs } = useAuth();
  const canAdminMachine = useCanAdminMachine(currentSiteId)(machine.machineId);
  // a superadmin without a member row runs this machine's processes but changes none of its config (adr 0021)
  const memberLocked = useMemberLock(currentSiteId);
  const canConfigure = canAdminMachine && !memberLocked;
  const isMuted = fullPrefs.mutedMachines.includes(machine.machineId);
  const sparklineData = useAllSparklineData(currentSiteId, planLocked ? null : machine.machineId, history);

  // Drift dot reads the heartbeat's `metrics.displayDriftCount` instead of opening per-row
  // subscriptions to displayProfiles + displayAssignments.
  const displayDriftCount = machine.metrics?.displayDriftCount ?? 0;

  // Display tz is per-machine, from the user's `timeDisplayMode` — see getDisplayTimezone.
  const displayTz = getDisplayTimezone(
    fullPrefs.timeDisplayMode || 'machine',
    fullPrefs.timezone,
    machine.machineTimezone,
    siteTimezone
  );
  const heartbeat = formatHeartbeatTime(machine.lastHeartbeat, displayTz, siteTimeFormat);
  const isStale = !machine.online || !!machine.rebooting;
  // Dimmed, not faded: below ~75% the muted device labels fall under 4.5:1 contrast.
  const staleClass = isStale ? 'opacity-80' : '';

  // Machine-local clock under the hostname. The shared minute tick re-renders every row in
  // lockstep off a single app-wide interval.
  useMinuteTick();
  const localClock = formatMachineLocalClock(machine.machineTimezone, siteTimeFormat);
  const localTzShort = formatTimezoneShortName(machine.machineTimezone);
  // Non-null exactly when the machine has reported a timezone, so it doubles as
  // the render guard below. One line unless this site evaluates launch windows
  // in site time, which splits restarts (always machine-local, decision D2)
  // from the windows that now follow the site.
  const clockTooltip = machine.machineTimezone
    ? machineClockTooltip({
        machineTimezone: machine.machineTimezone,
        siteTimezone,
        schedulesFollowSiteTime,
        agentVersion: machine.agent_version,
      })
    : null;

  const handleRowClick = () => {
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) return;
    onToggleExpanded();
  };
  const processesId = useId();

  return (
    <>
      <TableRow
        data-testid="machine-row"
        className={cn(
          'border-border/50 bg-card-sunken hover:bg-[var(--surface-hover)] dark:hover:bg-secondary/30',
          !planLocked && 'cursor-pointer',
        )}
        onClick={planLocked ? undefined : handleRowClick}
      >
        {/* The row click is the mouse target; this is the disclosure keyboard
            and screen-reader users get. */}
        <TableCell className="w-8 p-1">
          {!planLocked && (
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-controls={heldExpanded ? processesId : undefined}
              aria-label={`processes for ${machine.machineId}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpanded();
              }}
              className="flex h-8 w-6 items-center justify-center rounded-md cursor-pointer"
            >
              <ChevronDown
                className={`h-4 w-4 text-foreground/70 transition-transform duration-150 ease-out motion-reduce:transition-none ${isExpanded ? '-rotate-180' : 'rotate-0'}`}
              />
            </button>
          )}
        </TableCell>
        <TableCell className="w-[130px] font-medium text-foreground select-text overflow-hidden">
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-center gap-2">
              {planLocked ? (
                <MachinePlanLock planSite={planSite} />
              ) : (
                <div className="relative flex-shrink-0">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          onMetricClick?.('display');
                        }}
                        data-testid="open-display-panel"
                        className="bg-card border border-border text-muted-foreground hover:text-foreground h-8 w-8 p-0"
                        aria-label="view displays"
                      >
                        <Monitor className="h-4 w-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>view displays</p>
                    </TooltipContent>
                  </Tooltip>
                  {displayDriftCount > 0 && (
                    <span
                      className="absolute -top-0.5 -right-0.5 inline-block w-2 h-2 rounded-full bg-warning-solid pointer-events-none"
                      role="img"
                      aria-label={`${displayDriftCount} display change${displayDriftCount === 1 ? '' : 's'} from assigned`}
                      title={`${displayDriftCount} display change${displayDriftCount === 1 ? '' : 's'} from assigned`}
                    />
                  )}
                  {machine.displayBreakerTripped && (
                    <span
                      className={`absolute inline-block w-2 h-2 rounded-full bg-destructive pointer-events-none ${
                        displayDriftCount > 0 ? '-bottom-0.5 -right-0.5' : '-top-0.5 -right-0.5'
                      }`}
                      role="img"
                      aria-label="auto-restore disabled — circuit breaker tripped"
                      title="auto-restore disabled — circuit breaker tripped"
                    />
                  )}
                </div>
              )}
              <span className="truncate">{machine.machineId}</span>
              {isMuted && <span title="alerts muted"><BellOff className="h-3 w-3 text-muted-foreground flex-shrink-0" /></span>}
            </div>
            {/* The muted figure style the ram and disk columns use, indented
                by the icon button plus its gap (pl-10) so the OS starts under
                the hostname's first letter. The hostname column is a fixed
                130px, so the label shortens itself to fit ("Win 11 Pro",
                "Ubuntu 24") rather than hiding behind a hover. Nothing renders
                at all for an agent that reports no osVersion — the row keeps
                its height. */}
            {machine.osVersion && (
              <OsLabel
                osVersion={machine.osVersion}
                className="pl-10 text-muted-foreground text-xs"
              />
            )}
            {showLocalClock && clockTooltip && localClock && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="text-[10px] text-muted-foreground/80 select-none cursor-help truncate ml-5">
                    {localTzShort}, {localClock}
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  <p className="max-w-xs">{clockTooltip.machineLine}</p>
                  {clockTooltip.scheduleLine && (
                    <p className="max-w-xs mt-1">{clockTooltip.scheduleLine}</p>
                  )}
                  {clockTooltip.advisory && (
                    <p className="max-w-xs mt-1 text-warning-solid dark:text-warning">{clockTooltip.advisory}</p>
                  )}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        </TableCell>
        <TableCell className="w-[72px] p-2">
          <MachineStatusPill
            online={machine.online}
            asleep={machine.asleep}
            rebooting={machine.rebooting}
            shuttingDown={machine.shuttingDown}
            rebootScheduledAt={machine.rebootScheduledAt}
            shutdownScheduledAt={machine.shutdownScheduledAt}
            rebootDeferredUntil={machine.rebootDeferredUntil}
            machineTimezone={machine.machineTimezone}
            compact
            isMachineAdmin={canAdminMachine}
            onCancel={onCancelRestart}
          />
        </TableCell>
        {/* Metric cells: the cell's onClick opens the detail panel, and the
            button inside is its keyboard entry — its click bubbles to that
            handler. Invisible while the column is collapsed to 0px, so a
            clipped button never takes focus. */}
        {planLimit != null ? (
          <TableCell colSpan={5} className="p-0 overflow-hidden">
            <MachinePlanNotice limit={planLimit} planSite={planSite} className="px-3 py-2" />
          </TableCell>
        ) : (
          <>
            {/* CPU with Sparkline */}
            <TableCell
              className="text-foreground p-0 w-0 sm:w-[150px] overflow-hidden"
              onClick={(e) => { e.stopPropagation(); onMetricClick?.('cpu'); }}
            >
              <button
                type="button"
                aria-label={`open cpu history for ${machine.machineId}`}
                className={cn('relative block w-full text-left cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-muted/50 transition-colors overflow-hidden invisible sm:visible', staleClass)}
              >
                <div className="opacity-80">
                  <SparklineChart data={sparklineData.cpu} color="cpu" height={52} loading={sparklineData.loading} />
                </div>
                <div className={`absolute left-0 top-0 bottom-0 w-0.5 ${getUsageColorClass(cpuDevice?.percent ?? 0)}`} />
                <div className="absolute inset-0 flex items-center p-2 pl-2.5 overflow-hidden">
                  {cpuDevice && typeof cpuDevice.percent === 'number' ? (
                    <div className="min-w-0 flex-1">
                      <div className="text-xs text-muted-foreground truncate" title={cpuDevice.model || 'Unknown CPU'}>
                        {cpuDevice.model || 'Unknown CPU'}
                      </div>
                      <div className="text-sm font-semibold whitespace-nowrap">
                        {cpuDevice.percent}%
                        {typeof cpuDevice.temperature === 'number' && (
                          <span className={`ml-1 text-xs font-medium ${getTemperatureColorClass(cpuDevice.temperature)}`}>
                            {formatTemperature(cpuDevice.temperature, userPreferences.temperatureUnit)}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : '-'}
                </div>
              </button>
            </TableCell>
            {/* Memory with Sparkline */}
            <TableCell
              className="text-foreground p-0 w-0 sm:w-[110px] overflow-hidden"
              onClick={(e) => { e.stopPropagation(); onMetricClick?.('memory'); }}
            >
              <button
                type="button"
                aria-label={`open ram history for ${machine.machineId}`}
                className={cn('relative block w-full text-left cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-muted/50 transition-colors overflow-hidden invisible sm:visible', staleClass)}
              >
                <div className="opacity-80">
                  <SparklineChart data={sparklineData.memory} color="memory" height={52} loading={sparklineData.loading} />
                </div>
                <div className={`absolute left-0 top-0 bottom-0 w-0.5 ${getUsageColorClass(memoryPercent)}`} />
                <div className="absolute inset-0 flex items-center p-2 pl-2.5 overflow-hidden">
                  {machine.metrics?.memory && memoryUsedGb !== undefined ? (
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{memoryPercent}%</div>
                      <div className="text-muted-foreground text-xs truncate">
                        {memoryTotalGb !== null
                          ? formatStorageRange(memoryUsedGb, memoryTotalGb)
                          : `${memoryUsedGb.toFixed(1)} GB`}
                      </div>
                    </div>
                  ) : '-'}
                </div>
              </button>
            </TableCell>
            {/* Disk with Sparkline */}
            <TableCell
              className="text-foreground p-0 w-0 lg:w-[150px] overflow-hidden"
              onClick={(e) => { e.stopPropagation(); onMetricClick?.('disk'); }}
            >
              <div className={cn('@container/disk relative cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-muted/50 transition-colors overflow-hidden invisible lg:visible', staleClass)}>
                <button
                  type="button"
                  aria-label={`open disk history for ${machine.machineId}`}
                  className="absolute inset-0 z-[1] cursor-pointer"
                />
                <div className="opacity-80">
                  <SparklineChart data={sparklineData.disk} color="disk" height={52} loading={sparklineData.loading} />
                </div>
                <div className={`absolute left-0 top-0 bottom-0 w-0.5 ${getUsageColorClass(diskDevice?.percent ?? 0)}`} />
                <div className="absolute inset-0 flex items-end gap-1 p-2 pl-2.5 overflow-hidden">
                  {diskDevice && typeof diskDevice.percent === 'number' ? (
                    <>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 text-sm font-semibold">
                          {diskDevice.percent}%
                          <MachineDevicePicker {...picker} kind="disk" current={diskDevice} options={diskOptions} />
                        </div>
                        {typeof diskDevice.usedGb === 'number' && (
                          <div className="text-muted-foreground text-xs truncate" title={diskDevice.id}>
                            {typeof diskDevice.totalGb === 'number'
                              ? formatStorageRange(diskDevice.usedGb, diskDevice.totalGb)
                              : `${diskDevice.usedGb.toFixed(1)} GB`}
                          </div>
                        )}
                      </div>
                      {(() => {
                        const io = machine.metrics?.diskio?.[diskDevice.id];
                        if (!io || (io.readBps === 0 && io.writeBps === 0)) return null;
                        return (
                          <div className="ml-auto flex-shrink-0 flex gap-1 text-xs font-medium">
                            <div className="flex flex-col text-right">
                              <span style={{ color: DISK_IO_COLORS.read }}>r</span>
                              <span style={{ color: DISK_IO_COLORS.write }}>w</span>
                            </div>
                            <div className="flex flex-col text-left tabular-nums">
                              {(['read', 'write'] as const).map(channel => {
                                const rate = io[`${channel}Bps`];
                                return (
                                  <span key={channel} style={{ color: DISK_IO_COLORS[channel] }}>
                                    <span className="@min-[180px]/disk:hidden">{formatThroughputShort(rate)}</span>
                                    <span className="hidden @min-[180px]/disk:inline">{formatDiskIO(rate)}</span>
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                    </>
                  ) : '-'}
                </div>
              </div>
            </TableCell>
            {/* GPU with Sparkline */}
            <TableCell
              className="text-foreground p-0 w-0 lg:w-[190px] overflow-hidden"
              onClick={(e) => { e.stopPropagation(); onMetricClick?.('gpu'); }}
            >
              <div className={cn('relative cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-muted/50 transition-colors overflow-hidden invisible lg:visible', staleClass)}>
                <button
                  type="button"
                  aria-label={`open gpu history for ${machine.machineId}`}
                  className="absolute inset-0 z-[1] cursor-pointer"
                />
                <div className="opacity-80">
                  <SparklineChart data={sparklineData.gpu} color="gpu" height={52} loading={sparklineData.loading} />
                </div>
                <div className={`absolute left-0 top-0 bottom-0 w-0.5 ${getUsageColorClass(gpuDevice?.usagePercent ?? 0)}`} />
                <div className="absolute inset-0 flex items-center p-2 pl-2.5 overflow-hidden">
                  {gpuDevice && typeof gpuDevice.usagePercent === 'number' ? (
                    <div className="min-w-0 flex-1">
                      <div className="flex text-xs text-muted-foreground">
                        <MachineDevicePicker {...picker} kind="gpu" current={gpuDevice} options={gpuOptions} />
                      </div>
                      <div className="text-sm font-semibold whitespace-nowrap">
                        {gpuDevice.usagePercent}%
                        {typeof gpuDevice.vramUsedGb === 'number' && typeof gpuDevice.vramTotalGb === 'number' && (
                          <span className="text-muted-foreground text-xs ml-1 font-normal">
                            ({formatStorageRange(gpuDevice.vramUsedGb, gpuDevice.vramTotalGb)})
                          </span>
                        )}
                        {typeof gpuDevice.temperature === 'number' && (
                          <span className={`ml-1 text-xs font-medium ${getTemperatureColorClass(gpuDevice.temperature)}`}>
                            {formatTemperature(gpuDevice.temperature, userPreferences.temperatureUnit)}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <span className="text-muted-foreground">N/A</span>
                  )}
                </div>
              </div>
            </TableCell>
            {/* Network */}
            <TableCell
              className="text-foreground p-0 w-0 xl:w-[130px] overflow-hidden"
              onClick={(e) => {
                e.stopPropagation();
                if (nicDevice) onMetricClick?.(`${nicDevice.id}_tx_util` as MetricType);
              }}
            >
              {(() => {
                if (
                  !nicDevice ||
                  typeof nicDevice.txBps !== 'number' ||
                  typeof nicDevice.rxBps !== 'number'
                ) {
                  return <span className="text-muted-foreground text-xs p-2">-</span>;
                }
                const txUtil = nicDevice.txUtil ?? 0;
                const rxUtil = nicDevice.rxUtil ?? 0;
                const maxUtil = Math.max(txUtil, rxUtil);
                const linkSpeed = nicDevice.linkSpeedMbps;
                const titleText = typeof linkSpeed === 'number'
                  ? `${nicDevice.id} (${linkSpeed} Mbps)`
                  : nicDevice.id;
                return (
                  <button
                    type="button"
                    aria-label={`open network history for ${machine.machineId}`}
                    className={cn('relative block h-[52px] w-full text-left cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-muted/50 transition-colors overflow-hidden invisible xl:visible', staleClass)}
                  >
                    <div className={`absolute left-0 top-0 bottom-0 w-0.5 ${getUsageColorClass(maxUtil)}`} />
                    {/* the same 52px box as the sparkline cells; three lines fit with no vertical padding */}
                    <div className="absolute inset-0 flex flex-col justify-center px-2 pl-2.5 overflow-hidden">
                      <div className="text-xs text-muted-foreground truncate" title={titleText}>
                        {nicDevice.id}
                      </div>
                      <div className="text-xs font-medium">
                        <span className="text-[var(--series-nic-tx-1)]">{'\u2191 '}{formatThroughput(nicDevice.txBps)}</span>
                      </div>
                      <div className="text-xs font-medium">
                        <span className="text-[var(--series-nic-rx-1)]">{'\u2193 '}{formatThroughput(nicDevice.rxBps)}</span>
                      </div>
                    </div>
                  </button>
                );
              })()}
            </TableCell>
          </>
        )}
        <TableCell className="w-0 md:w-[96px] overflow-hidden p-0 md:p-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className={`text-xs flex items-center gap-1 cursor-help ${heartbeat.isStale ? 'text-danger' : 'text-muted-foreground'}`}
              >
                <Clock className="h-3 w-3" />
                {heartbeat.display}
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <p>{heartbeat.tooltip}</p>
            </TooltipContent>
          </Tooltip>
        </TableCell>
        <TableCell className="w-12 p-2" onClick={(e) => e.stopPropagation()}>
          {!isDemo && (
            <MachineContextMenu
              machineId={machine.machineId}
              machineName={machine.machineId}
              machineTimezone={machine.machineTimezone}
              siteId={currentSiteId}
              isOnline={machine.online}
              rebooting={machine.rebooting}
              shuttingDown={machine.shuttingDown}
              rebootDeferredUntil={machine.rebootDeferredUntil}
              isSiteAdmin={isSiteAdmin}
              isMachineAdmin={canAdminMachine}
              onRemoveMachine={onRemoveMachine}
              onRestart={onRestart}
              onShutdown={onShutdown}
              activeHoursGuard={activeHoursGuardOf(machine)}
              onCancelRestart={onCancelRestart}
              onScreenshot={onScreenshot}
              swoopCapable={machine.capabilities?.swoop === 1}
              swoopViewers={machine.swoopViewers}
              onSwoop={onSwoop}
              onSwoopApp={onSwoopApp}
              swoopOff={swoopOff}
              noSwoop={noSwoop}
              onSiteSettings={onSiteSettings}
              onViewDisplays={onMetricClick ? () => onMetricClick('display') : undefined}
              rebootSchedule={machine.rebootSchedule}
              planLocked={planLocked}
              controlLocked={controlLocked}
              swoopLocked={swoopLocked}
              hootLocked={hootLocked}
              planSite={planSite}
            />
          )}
        </TableCell>
      </TableRow>

      {/* Expanded Process Details Row — kept mounted while heldExpanded so
          the close animation can play; the grid-template-rows transition on
          the inner wrapper animates the height in/out. */}
      {heldExpanded && !planLocked && (
        <TableRow key={`${machine.machineId}-processes`} className="border-border/50">
          <TableCell colSpan={10} className="p-0 overflow-hidden">
            <div
              className={`grid transition-[grid-template-rows] duration-200 ease-out ${
                animOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
              }`}
            >
            <div className="overflow-hidden min-h-0">
            {/* Sunken tray (bg-card-sunken) + raised bg-card enclosure — the
                same surface scheme the card view uses for its sections, so the
                processes panel clearly reads as offset from the bg-card machine
                row above. */}
            <div id={processesId} className="px-4 py-3 bg-card-sunken">
              {machine.processes && machine.processes.length > 0 ? (
                <>
                  {/* Section enclosure: one raised bg-card surface holding the
                      process rows, separated by hairline dividers — mirrors the
                      card view instead of the old floating bordered cards. */}
                  <div className="overflow-hidden rounded-lg border border-border/30 bg-card divide-y divide-border/60">
                    {machine.processes.map((process) => (
                      /* Below sm the control rail stacks under the process info
                         (full-width name/path block, buttons on their own line)
                         instead of wrap-packing into a ragged two-column mess.
                         From sm up this is the original wrapping row. */
                      <div key={process.id} className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-y-2 p-3">
                          {/* min-w-40 (not 0): see MachineCardView — at min-w-0 the
                              flex-1 name block never wraps and squeezes to 0px */}
                          <div className="flex-1 min-w-40">
                            <div className="flex items-center gap-2 mb-1">
                              <Cog className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                              <span className="text-foreground font-medium truncate select-text">{process.name}</span>
                              <Badge className={`text-xs flex-shrink-0 select-none ${!machine.online ? 'bg-muted text-muted-foreground' : process.status === 'RUNNING' ? 'bg-success-solid text-success-solid-foreground' : process.status === 'INACTIVE' ? 'bg-muted-foreground/40 text-foreground' : process.status === 'LAUNCH_FAILED' || process.status === 'STOPPED' || process.status === 'KILLED' ? 'bg-danger-solid text-danger-solid-foreground' : 'bg-warning-solid text-warning-solid-foreground'}`}>
                                {(!machine.online ? 'unknown' : process.status === 'LAUNCH_FAILED' ? 'failed' : process.status).toLowerCase()}
                              </Badge>
                              {process.pid && <span className="text-xs text-muted-foreground flex-shrink-0 select-text">PID: {process.pid}</span>}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground select-text min-w-0">
                              <span className="truncate" title={process.exe_path}>{process.exe_path}</span>
                              {process.file_path && (
                                <>
                                  <span className="flex-shrink-0 text-muted-foreground dark:text-muted-foreground/70">›</span>
                                  <span className="truncate" title={process.file_path}>{process.file_path}</span>
                                </>
                              )}
                            </div>
                            {effectiveLaunchMode(process) === 'scheduled' && effectiveSchedules(process) && effectiveSchedules(process)!.length > 0 && (
                              <div className="flex items-center gap-1.5 text-[11px] mt-0.5">
                                <Clock className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                                <span className="truncate">
                                  {effectiveSchedules(process)!.map((block, i) => {
                                    const colorIdx = block.colorIndex ?? i;
                                    const color = BLOCK_COLORS[colorIdx % BLOCK_COLORS.length];
                                    const summary = block.name || formatScheduleSummary([block], siteTimeFormat);
                                    return (
                                      <span key={i}>
                                        {i > 0 && <span className="text-muted-foreground"> · </span>}
                                        <span className={color.label}>{summary}</span>
                                      </span>
                                    );
                                  })}
                                </span>
                              </div>
                            )}
                          </div>
                          {(() => {
                            const currentMode = effectiveLaunchMode(process);
                            return (
                              <>
                                {/* Desktop controls (lg+) */}
                                <div className="hidden lg:flex items-center gap-3 ml-4 flex-shrink-0">
                                  {!canConfigure ? (
                                    // Non-admins are read-only: static mode pill, no toggle (which would 403).
                                    <div className="flex items-center h-8">
                                      <span className={`flex items-center px-3 text-sm font-medium rounded-md border bg-card ${currentMode === 'always' ? 'text-success border-success-border' : currentMode === 'scheduled' ? 'text-info border-info-border' : 'text-muted-foreground border-border'}`}>
                                        {currentMode === 'always' ? 'always on' : currentMode === 'scheduled' ? 'scheduled' : 'off'}
                                      </span>
                                    </div>
                                  ) : (
                                  <div
                                    role="group"
                                    aria-label={`launch mode for ${process.name}`}
                                    className="flex items-stretch rounded-md overflow-hidden border border-border h-8"
                                  >
                                    {/* no focus outline on the segments: outlines are for form fields (owner, 2026-11-20) */}
                                    {(['off', 'always', 'scheduled'] as const).map((mode) => {
                                      const isActive = currentMode === mode;
                                      const labels = { off: 'off', always: 'always on', scheduled: 'scheduled' };
                                      const activeColors = {
                                        off: 'bg-muted text-foreground',
                                        always: 'bg-success-solid text-success-solid-foreground',
                                        scheduled: 'bg-info-solid text-info-solid-foreground',
                                      };

                                      if (mode === 'scheduled') {
                                        return (
                                          <span key={mode} className={`flex items-stretch ${isActive ? 'bg-info-solid text-info-solid-foreground' : 'bg-card text-muted-foreground'}`}>
                                            <button
                                              type="button"
                                              aria-pressed={isActive}
                                              onClick={() => !isActive && onSetLaunchMode(process.id, process.name, mode, process.exe_path)}
                                              className={`px-3 text-sm font-medium focus-visible:outline-none ${isActive ? 'cursor-default' : 'hover:bg-accent/50 cursor-pointer'} transition-colors`}
                                            >
                                              {labels[mode]}
                                            </button>
                                            <span className={`w-px ${isActive ? 'bg-info-solid-foreground/30' : 'bg-border'}`} />
                                            <Tooltip>
                                              <TooltipTrigger asChild>
                                                <button
                                                  type="button"
                                                  onClick={() => onConfigureSchedule?.(process)}
                                                  aria-label={`configure schedule for ${process.name}`}
                                                  className={`px-1.5 transition-colors cursor-pointer flex items-center focus-visible:outline-none ${isActive ? 'hover:bg-info-solid-foreground/15' : 'hover:bg-accent/50'}`}
                                                >
                                                  <Settings2 className="h-3.5 w-3.5" />
                                                </button>
                                              </TooltipTrigger>
                                              <TooltipContent>
                                                <p>configure schedule</p>
                                              </TooltipContent>
                                            </Tooltip>
                                          </span>
                                        );
                                      }

                                      return (
                                        <button
                                          key={mode}
                                          type="button"
                                          aria-pressed={isActive}
                                          onClick={() => onSetLaunchMode(process.id, process.name, mode, process.exe_path)}
                                          className={`px-3 text-sm font-medium transition-all duration-500 cursor-pointer focus-visible:outline-none ${isActive ? activeColors[mode] : 'bg-card text-muted-foreground hover:bg-accent/50'}`}
                                        >
                                          {labels[mode]}
                                        </button>
                                      );
                                    })}
                                  </div>
                                  )}
                                  {canAdminMachine && (
                                    <>
                                  {canConfigure && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => onEditProcess(process)}
                                    className="bg-card border border-border text-foreground"
                                  >
                                    <Pencil className="h-3 w-3 mr-1" />
                                    edit
                                  </Button>
                                  )}
                                  {canConfigure && onDuplicateProcess && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => onDuplicateProcess(process)}
                                    className="bg-card border border-border text-foreground"
                                  >
                                    <Copy className="h-3 w-3 mr-1" />
                                    duplicate
                                  </Button>
                                  )}
                                  {controlLocked ? (
                                    <ControlUpgradeLink label="restart and kill are part of core" planSite={planSite} />
                                  ) : (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => onRestartProcess(process.id, process.name)}
                                        className="bg-card border border-border text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                                        disabled={process.status !== 'RUNNING' && process.status !== 'LAUNCHING' && process.status !== 'STALLED'}
                                      >
                                        <RotateCcw className="h-3 w-3 mr-1" />
                                        restart
                                      </Button>
                                      <Button
                                        variant="ghost-destructive"
                                        size="sm"
                                        onClick={() => onKillProcess(process.id, process.name)}
                                        className="bg-card border border-border disabled:cursor-not-allowed disabled:opacity-50"
                                        disabled={process.status !== 'RUNNING' && process.status !== 'LAUNCHING' && process.status !== 'STALLED'}
                                      >
                                        <Square className="h-3 w-3 mr-1" />
                                        kill
                                      </Button>
                                    </>
                                  )}
                                    </>
                                  )}
                                </div>
                                {/* Compact controls (<lg) */}
                                <div className="flex lg:hidden items-center gap-2 sm:ml-2 flex-shrink-0">
                                  {!canConfigure ? (
                                    // Non-admins are read-only: static mode pill, no write menu.
                                    <span className={`flex items-center px-2.5 h-8 text-xs font-medium rounded-md border bg-card ${currentMode === 'always' ? 'text-success border-success-border' : currentMode === 'scheduled' ? 'text-info border-info-border' : 'text-muted-foreground border-border'}`}>
                                      {currentMode === 'always' ? 'always on' : currentMode === 'scheduled' ? 'scheduled' : 'off'}
                                    </span>
                                  ) : (
                                  <DropdownMenu>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <DropdownMenuTrigger asChild>
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            aria-label={`more options for ${process.name}`}
                                            className="bg-card border border-border text-muted-foreground hover:text-foreground h-8 w-8 p-0"
                                          >
                                            <MoreVertical className="h-4 w-4" />
                                          </Button>
                                        </DropdownMenuTrigger>
                                      </TooltipTrigger>
                                      <TooltipContent>
                                        <p>more options</p>
                                      </TooltipContent>
                                    </Tooltip>
                                    <DropdownMenuContent align="end" className="border-border bg-raised w-52">
                                      <DropdownMenuLabel className="text-muted-foreground text-xs">
                                        launch mode
                                      </DropdownMenuLabel>
                                      <DropdownMenuRadioGroup
                                        value={currentMode}
                                        onValueChange={(value) => {
                                          if (value !== currentMode) {
                                            onSetLaunchMode(process.id, process.name, value as LaunchMode, process.exe_path);
                                          }
                                        }}
                                      >
                                        <DropdownMenuRadioItem value="off" className="cursor-pointer">
                                          off
                                        </DropdownMenuRadioItem>
                                        <DropdownMenuRadioItem value="always" className="text-success cursor-pointer">
                                          always on
                                        </DropdownMenuRadioItem>
                                        <DropdownMenuRadioItem value="scheduled" className="text-info cursor-pointer">
                                          scheduled
                                        </DropdownMenuRadioItem>
                                      </DropdownMenuRadioGroup>
                                      <DropdownMenuItem
                                        onClick={() => onConfigureSchedule?.(process)}
                                        className="text-info focus:text-info-bright cursor-pointer pl-8"
                                      >
                                        <Settings2 className="mr-2 h-3.5 w-3.5" />
                                        configure schedule
                                      </DropdownMenuItem>
                                      <DropdownMenuSeparator className="bg-accent" />
                                      <DropdownMenuItem
                                        onClick={() => onEditProcess(process)}
                                        className="cursor-pointer"
                                      >
                                        <Pencil className="mr-2 h-3.5 w-3.5" />
                                        edit process
                                      </DropdownMenuItem>
                                      {onDuplicateProcess && (
                                        <DropdownMenuItem
                                          onClick={() => onDuplicateProcess(process)}
                                          className="cursor-pointer"
                                        >
                                          <Copy className="mr-2 h-3.5 w-3.5" />
                                          duplicate process
                                        </DropdownMenuItem>
                                      )}
                                    </DropdownMenuContent>
                                  </DropdownMenu>
                                  )}
                                  {canAdminMachine && (controlLocked ? (
                                    <ControlUpgradeLink label="restart and kill are part of core" planSite={planSite} />
                                  ) : (
                                    <>
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => onRestartProcess(process.id, process.name)}
                                            aria-label={`restart ${process.name}`}
                                            className="bg-card border border-border text-foreground disabled:cursor-not-allowed disabled:opacity-50 h-8 w-8 p-0"
                                            disabled={process.status !== 'RUNNING' && process.status !== 'LAUNCHING' && process.status !== 'STALLED'}
                                          >
                                            <RotateCcw className="h-3 w-3" />
                                          </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>
                                          <p>restart process</p>
                                        </TooltipContent>
                                      </Tooltip>
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Button
                                            variant="ghost-destructive"
                                            size="sm"
                                            onClick={() => onKillProcess(process.id, process.name)}
                                            aria-label={`kill ${process.name}`}
                                            className="bg-card border border-border disabled:cursor-not-allowed disabled:opacity-50 h-8 w-8 p-0"
                                            disabled={process.status !== 'RUNNING' && process.status !== 'LAUNCHING' && process.status !== 'STALLED'}
                                          >
                                            <Square className="h-3 w-3" />
                                          </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>
                                          <p>kill process</p>
                                        </TooltipContent>
                                      </Tooltip>
                                    </>
                                  ))}
                                </div>
                              </>
                            );
                          })()}
                        </div>
                    ))}
                  </div>
                  {/* add process Button — admin-only write action */}
                  {canConfigure && (
                    <div className="flex justify-center pt-3">
                      <Button
                        variant="ghost-accent"
                        size="sm"
                        onClick={onCreateProcess}
                        className="bg-card border border-border"
                      >
                        <Plus className="h-3 w-3 mr-1" />
                        add process
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
                  <p className="mb-4 text-sm">no processes configured for this machine</p>
                  {canConfigure && (
                    <Button
                      variant="ghost-accent"
                      size="sm"
                      onClick={onCreateProcess}
                      className="bg-card border border-border"
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      add process
                    </Button>
                  )}
                </div>
              )}
            </div>
            </div>
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
});
