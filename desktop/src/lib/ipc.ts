/**
 * Typed access to the Rust host. A Tauri command's wrappers live in one file,
 * here or beside the feature it serves (`agentCli.ts`, `issueAttachments.ts`),
 * and nothing else calls `invoke` directly, so a renamed command in
 * `src-tauri/src/commands.rs` has one file to change.
 *
 * Mirrors the python service's file seam: JSON reads/writes go through the
 * `Global\OwletteJsonFileMutex` named mutex and land atomically; the three
 * files the service publishes are watched, not polled.
 */

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { ResolvedTheme, ThemeChoice } from '@/lib/theme'

/** Seam files, addressed relative to the owlette data root. */
export const OWLETTE_FILES = {
  config: 'config/config.json',
  appStates: 'tmp/app_states.json',
  serviceStatus: 'tmp/service_status.json',
} as const

/** Discriminant carried by a file-changed event. */
export type OwletteFile = 'config' | 'app_states' | 'service_status'

/** Event names emitted by the host (see `src-tauri/src/lib.rs`). */
const EVENT_FILE_CHANGED = 'owlette://file-changed'
const EVENT_SECOND_INSTANCE = 'owlette://second-instance'

/**
 * `acquired` is normal. `unavailable` means the agent on this machine predates
 * the fix that gave the mutex an explicit descriptor, so LocalSystem's default
 * DACL shuts out non-elevated processes. Writes stay atomic either way — worst
 * case a lost update, never a torn file.
 */
export type LockOutcome = 'acquired' | 'abandoned' | 'timeout' | 'unavailable'

export interface WriteOutcome {
  lock: LockOutcome
  /** Time spent waiting on the mutex. */
  waitedMs: number
  /** Attempts used; more than one means the file was locked or being replaced. */
  attempts: number
  bytes: number
}

export interface FileChange {
  file: OwletteFile
  /** Absolute path of the file that changed. */
  path: string
  /** Unix milliseconds. */
  at: number
}

export interface SecondInstancePayload {
  argv: string[]
  cwd: string
}

export interface StatusFileInfo {
  exists: boolean
  /** Seconds since the last write, when the file exists. */
  ageSecs: number | null
  /**
   * True when missing or older than two minutes (`STATUS_STALE_AFTER` in
   * `service_ctl.rs`, the one copy): the service rewrites the file on a 30 s
   * throttle, so older means nothing is writing it, not that it is slow.
   */
  stale: boolean
}

/**
 * windows: the SCM's state. linux: systemd's ActiveState, passed through.
 * macos: `running` or `stopped`. `unknown` when the service is not installed.
 */
export type ServiceState =
  | 'running'
  | 'stopped'
  | 'start_pending'
  | 'stop_pending'
  | 'continue_pending'
  | 'pause_pending'
  | 'paused'
  | 'active'
  | 'reloading'
  | 'inactive'
  | 'failed'
  | 'activating'
  | 'deactivating'
  | 'maintenance'
  | 'refreshing'
  | 'unknown'

/**
 * windows: the SCM's start type. linux: systemd's UnitFileState, passed
 * through. macos: always `launchd`. `unknown` when it cannot be read.
 */
export type ServiceStartType =
  | 'auto_start'
  | 'on_demand'
  | 'disabled'
  | 'system_start'
  | 'boot_start'
  | 'enabled'
  | 'enabled-runtime'
  | 'linked'
  | 'linked-runtime'
  | 'alias'
  | 'masked'
  | 'masked-runtime'
  | 'static'
  | 'indirect'
  | 'generated'
  | 'transient'
  | 'bad'
  | 'launchd'
  | 'unknown'

export interface ServiceStatus {
  /** False when OwletteService is not registered on this machine. */
  installed: boolean
  running: boolean
  state: ServiceState
  startType: ServiceStartType
  statusFile: StatusFileInfo
}

export interface ServiceCommandOutcome {
  /**
   * `scm` issued directly, `elevated` via a UAC prompt, `noop` already there,
   * `systemd` through systemctl on linux, `seam` asked of the daemon on macos.
   */
  method: 'scm' | 'elevated' | 'noop' | 'systemd' | 'seam'
  /**
   * State before the request. An elevated start only confirms the shell
   * accepted it, so callers poll {@link serviceStatus} for the result.
   */
  stateBefore: ServiceState
}

export type TerminateMethod = 'not_found' | 'wm_close' | 'terminated' | 'signaled'

export interface TerminateOutcome {
  method: TerminateMethod
  waitedMs: number
  /** Top-level windows that were sent WM_CLOSE. */
  windowsClosed: number
  imagePath: string | null
}

/** Argument the service passes when a process has exhausted its relaunch budget. */
export const ARG_RESTART_PROMPT = '--restart-prompt'

/** Argument the installer passes to open this window straight on the pairing dialog. */
export const ARG_PAIR = '--pair'

/** Argument the installer adds when the person ticked asking a site admin to let ai tools here act on other machines. */
export const ARG_HOOT = '--hoot'

/** True when the launch carried {@link ARG_HOOT}. */
export function hootFromArgs(argv: readonly string[]): boolean {
  return argv.includes(ARG_HOOT)
}

/**
 * Argument that names which owlette server to pair against; only meaningful
 * alongside {@link ARG_PAIR}.
 */
export const ARG_SERVER = '--server'

/** 'dev' | 'prod' from `--server dev` or `--server=dev`; null when absent or unrecognised. */
export function serverFromArgs(argv: readonly string[]): 'dev' | 'prod' | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    let value: string | undefined
    if (arg === ARG_SERVER) {
      value = argv[i + 1]
    } else if (arg.startsWith(`${ARG_SERVER}=`)) {
      value = arg.slice(ARG_SERVER.length + 1)
    } else {
      continue
    }
    // The first occurrence decides, even when its value is junk — a later
    // well-formed flag must not override what the installer put first.
    return value === 'dev' || value === 'prod' ? value : null
  }
  return null
}

/**
 * argv of the FIRST launch only. A second launch is folded into this instance
 * by the single-instance plugin, which forwards its argv through
 * {@link onSecondInstance} — anything reacting to {@link ARG_RESTART_PROMPT}
 * must read both.
 */
export function launchArgs(): Promise<string[]> {
  return invoke<string[]>('launch_args')
}

/** This machine's name, as the fleet knows it (`tray::hostname` in Rust). */
export function hostname(): Promise<string> {
  return invoke<string>('hostname')
}

export type PathStatus = 'file' | 'folder' | 'missing' | 'unknown' | 'file-link' | 'folder-link' | 'broken-link'

/** whether a path is on this machine; anything that keeps it from saying is `unknown`, never `missing`. */
export async function pathStatus(path: string): Promise<PathStatus> {
  try {
    return await invoke<PathStatus>('path_status', { path })
  } catch {
    return 'unknown'
  }
}

/** Whether the run-on-login startup shortcut exists. */
export function startupLinkEnabled(): Promise<boolean> {
  return invoke<boolean>('startup_link_enabled')
}

/** whether owlette swoop, the viewer app, is installed where the host looks for it */
export function swoopViewerInstalled(): Promise<boolean> {
  return invoke<boolean>('swoop_viewer_installed')
}

/**
 * open owlette swoop on the swoop picker of this machine's dashboard. rejects
 * with the host's message, e.g. when it is not installed.
 */
export function openSwoopViewer(): Promise<void> {
  return invoke<void>('open_swoop_viewer')
}

/**
 * the interpreter and the script an mcp client starts to reach hoot from this
 * machine, in that order; null where this machine cannot be the acting side of
 * hoot mcp yet.
 */
export function hootMcpCommand(): Promise<string[] | null> {
  return invoke<string[] | null>('hoot_mcp_command')
}

/** macOS's answer on Screen Recording for this app; null off macOS. */
export function screenRecordingGranted(): Promise<boolean | null> {
  return invoke<boolean | null>('screen_recording_granted')
}

/** Open the Screen Recording pane of System Settings (macOS). */
export function openScreenRecordingSettings(): Promise<void> {
  return invoke<void>('open_screen_recording_settings')
}

/** macOS's answer on Accessibility (posting input) for this app; null off macOS. */
export function accessibilityGranted(): Promise<boolean | null> {
  return invoke<boolean | null>('accessibility_granted')
}

/**
 * Ask macOS for Accessibility and open its pane of System Settings. Only ever
 * from a click: the ask can raise a system prompt.
 */
export function requestAccessibility(): Promise<void> {
  return invoke<void>('request_accessibility')
}

/**
 * macOS's answer on sharing this app's clipboard (Paste from Other Apps, since
 * macOS 15.4); null off macOS, on an unknown answer, and true where there is
 * no such setting.
 */
export function clipboardSharing(): Promise<boolean | null> {
  return invoke<boolean | null>('clipboard_sharing')
}

/**
 * Make one pasteboard read, which raises macOS's paste alert and lists this
 * app under Paste from Other Apps, and open that pane. Only ever from a click.
 */
export function requestClipboardSharing(): Promise<void> {
  return invoke<void>('request_clipboard_sharing')
}

/** Create or remove the run-on-login shortcut; resolves to the resulting state. */
export function setStartupLink(enabled: boolean): Promise<boolean> {
  return invoke<boolean>('set_startup_link', { enabled })
}

/**
 * Read a JSON file from the owlette tree under the cross-process mutex.
 * Missing file → `{}` (`app_states.json` doesn't exist until the service has
 * launched something). Unparseable content REJECTS, so a torn read can never
 * be mistaken for an empty config and written back over the real one.
 */
export function readOwletteJson<T = Record<string, unknown>>(path: string): Promise<T> {
  return invoke<T>('read_owlette_json', { path })
}

/**
 * Write JSON into the owlette tree: service-matching 4-space indent, scratch
 * file renamed over the target. No read-modify-write — callers must read,
 * merge, and write the whole document back, preserving keys they don't
 * understand (the `firebase` block above all).
 */
export function writeOwletteJson(path: string, json: unknown): Promise<WriteOutcome> {
  return invoke<WriteOutcome>('write_owlette_json', { path, json })
}

/** SCM state of OwletteService plus the freshness of `service_status.json`. */
export function serviceStatus(): Promise<ServiceStatus> {
  return invoke<ServiceStatus>('service_status')
}

/**
 * Start OwletteService. With `allowElevation` the access-denied fallback is one
 * UAC prompt; without it the call errors instead — automatic callers must never
 * put a consent dialog on screen. Poll {@link serviceStatus} for the result.
 */
export function serviceStart(allowElevation: boolean): Promise<ServiceCommandOutcome> {
  return invoke<ServiceCommandOutcome>('service_start', { allowElevation })
}

/** Stop OwletteService. May raise a UAC prompt; poll {@link serviceStatus}. */
export function serviceStop(): Promise<ServiceCommandOutcome> {
  return invoke<ServiceCommandOutcome>('service_stop')
}

/**
 * Restart the agent off windows: `systemctl restart` on linux, allowed by the
 * packaged polkit rule, and a request to the daemon on macos. Not registered
 * on windows, which restarts through `tmp/restart.flag`.
 */
export function serviceRestart(): Promise<ServiceCommandOutcome> {
  return invoke<ServiceCommandOutcome>('service_restart')
}

/**
 * What the service recorded about the process it bound to a pid, at launch or
 * adoption (`read_process_identity` in `agent/src/shared_utils.py`).
 */
export interface RecordedIdentity {
  /** psutil's `create_time`, unix seconds, exactly as the service wrote it. */
  createTime: number
  /** The image it started from; null checks the creation time alone. */
  exe: string | null
}

/**
 * Close a process gracefully (WM_CLOSE, then terminate), but only if the pid is
 * still running `expectedExe` and, when there is a record, is still the process
 * the service recorded — a recycled pid rejects rather than killing an
 * unrelated process, even one running the same exe.
 */
export function terminatePid(
  pid: number,
  expectedExe: string,
  recorded: RecordedIdentity | null,
  gracefulTimeoutMs?: number,
): Promise<TerminateOutcome> {
  return invoke<TerminateOutcome>('terminate_pid', {
    pid,
    expectedExe,
    recorded,
    gracefulTimeoutMs: gracefulTimeoutMs ?? null,
  })
}

/**
 * Sidebar width in logical pixels. Device-local shell geometry, so it lives in
 * a per-user JSON beside the remembered window size
 * (`%APPDATA%\app.owlette.desktop\layout.json`), not in fleet `config.json`.
 */
export function sidebarWidth(): Promise<number> {
  return invoke<number>('sidebar_width')
}

/**
 * Store the sidebar width; resolves to the value actually kept (the host
 * clamps). Debounce — this writes a file and a drag fires per frame.
 */
export function setSidebarWidth(width: number): Promise<number> {
  return invoke<number>('set_sidebar_width', { width })
}

/** Whether the process list should open collapsed to its icon rail. */
export function sidebarCollapsed(): Promise<boolean> {
  return invoke<boolean>('sidebar_collapsed')
}

/**
 * Remember whether the process list is collapsed. Stored beside the width, not
 * instead of it, so expanding lands on the last dragged width.
 */
export function setSidebarCollapsed(collapsed: boolean): Promise<boolean> {
  return invoke<boolean>('set_sidebar_collapsed', { collapsed })
}

/** Detail-pane sections and whether each opens expanded. */
export interface DetailSections {
  whatToRun: boolean
  whenToRun: boolean
  howToRun: boolean
}

export type DetailSectionKey = keyof DetailSections

/**
 * Which detail-pane sections open expanded. Reading preferences, stored beside
 * the window and sidebar layout in the per-user file — not fleet `config.json`.
 */
export function detailSections(): Promise<DetailSections> {
  return invoke<DetailSections>('detail_sections')
}

/** Remember one section's open state; resolves to the value kept. */
export function setDetailSection(section: DetailSectionKey, open: boolean): Promise<boolean> {
  return invoke<boolean>('set_detail_section', { section, open })
}

/** the stored appearance, from the per-user layout file */
export function appearanceTheme(): Promise<ThemeChoice> {
  return invoke<ThemeChoice>('appearance_theme')
}

/**
 * re-theme the window and remember the choice; resolves to the value kept. the
 * host then announces the theme to draw on {@link onResolvedAppearance}.
 */
export function setAppearanceTheme(theme: ThemeChoice): Promise<ThemeChoice> {
  return invoke<ThemeChoice>('set_appearance_theme', { theme })
}

/** the theme to draw now: the pinned one, or the os's under `system` */
export function resolvedAppearance(): Promise<ResolvedTheme> {
  return invoke<ResolvedTheme>('resolved_appearance')
}

/** `RESOLVED_EVENT` in `src-tauri/src/window_state.rs` */
const EVENT_APPEARANCE_RESOLVED = 'appearance-resolved'

/** the theme to draw, each time a choice lands or the os changes theme under `system` */
export function onResolvedAppearance(handler: (theme: ResolvedTheme) => void): Promise<UnlistenFn> {
  return listen<ResolvedTheme>(EVENT_APPEARANCE_RESOLVED, (event) => handler(event.payload))
}

/**
 * What the service last learned from the server about this machine's hoot mcp
 * grant (`ipc/fleet/state.json`, read by the host). `granted` already counts a
 * local hold after hoot-off.
 */
export interface FleetState {
  granted: boolean
  maxTier: number | null
  wholeSite: boolean
  machineIds: string[]
  adminUrl: string | null
}

/** null until the service has written the state file once */
export function fleetState(): Promise<FleetState | null> {
  return invoke<FleetState | null>('fleet_state')
}

/** One AI tool the app can add hoot to; every known tool is listed, found or not. */
export interface HootTool {
  id: string
  label: string
  found: boolean
  /** the person's choice: hoot is added to this tool while granted */
  on: boolean
  /** hoot is in the tool's config right now */
  configured: boolean
}

export function hootTools(): Promise<HootTool[]> {
  return invoke<HootTool[]>('hoot_tools')
}

/** Tick or untick one tool; rejects with the reason when its config cannot be edited. */
export function setHootTool(id: string, on: boolean): Promise<void> {
  return invoke<void>('set_hoot_tool', { id, on })
}

/** Show the grant as off until the state file agrees. hoot stays in the tools. */
export function hootHoldOff(): Promise<void> {
  return invoke<void>('hoot_hold_off')
}

export interface HootToolsSynced {
  added: string[]
  removed: string[]
  failed: { label: string; action: 'add' | 'remove'; error: string }[]
}

/** `hoot_sync.rs` */
const EVENT_HOOT_TOOLS_SYNCED = 'hoot://tools-synced'

/** each time the host added hoot to a tool's config or took it out */
export function onHootToolsSynced(handler: (synced: HootToolsSynced) => void): Promise<UnlistenFn> {
  return listen<HootToolsSynced>(EVENT_HOOT_TOOLS_SYNCED, (event) => handler(event.payload))
}

/** Severity accepted by {@link logEvent}; anything else is recorded as info. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * Append to the app's log file
 * (`%LOCALAPPDATA%\app.owlette.desktop\logs\owlette-desktop.log`). Release
 * builds have no console and no devtools, so unlogged steps are unrecoverable
 * after the fact — and the flows worth logging are the ones that can take the
 * app down mid-sequence (e.g. a teardown stopping the owlette service).
 *
 * Never rejects: a step that failed to be logged must not become a failed step.
 */
export function logEvent(level: LogLevel, message: string): Promise<void> {
  return invoke<void>('log_event', { level, message }).catch(() => undefined)
}

/**
 * Both halves matter: a service that is running but hasn't refreshed
 * `service_status.json` for two minutes is wedged, and the footer must not show
 * a green light.
 */
export function isServiceDown(status: ServiceStatus): boolean {
  return !status.installed || !status.running || status.statusFile.stale
}

/** Subscribe to every seam-file change. */
export function onOwletteFileChanged(handler: (change: FileChange) => void): Promise<UnlistenFn> {
  return listen<FileChange>(EVENT_FILE_CHANGED, (event) => handler(event.payload))
}

/** Subscribe to changes of one seam file. */
export function onOwletteFileChangedFor(
  file: OwletteFile,
  handler: (change: FileChange) => void,
): Promise<UnlistenFn> {
  return onOwletteFileChanged((change) => {
    if (change.file === file) handler(change)
  })
}

/**
 * Relaunch attempts. A second launch opens no window — the host focuses this
 * one and forwards its argv here, which is how `--tray` and `--restart-prompt`
 * reach an already-running app.
 */
export function onSecondInstance(
  handler: (payload: SecondInstancePayload) => void,
): Promise<UnlistenFn> {
  return listen<SecondInstancePayload>(EVENT_SECOND_INSTANCE, (event) => handler(event.payload))
}
