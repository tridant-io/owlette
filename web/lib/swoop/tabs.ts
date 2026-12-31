/**
 * session tabs in an owlette swoop window: the tab list, which tab is in front,
 * a tab's address, its tooltip note, the tabs kept for a reload, and the words
 * of the question before the window closes. pure: the tabs host holds the state
 * and renders it, and nothing here touches the dom beyond `sessionStorage`.
 */

import { VIEW_PARAM, type FirstDisplay } from '@/lib/swoop/pickerDisplays';

export interface SwoopTab {
  key: string;
  siteId: string;
  machineId: string;
  control: boolean;
  /** the display the tab's first connection starts on; never stored and never in the address. */
  firstDisplay?: FirstDisplay;
}

export interface SwoopTabStatus {
  phase: 'connecting' | 'connected' | 'ended';
  poor: boolean;
  needsYou: boolean;
}

const STORAGE_KEY = 'owlette.swoop.tabs';
const SESSION_PATH_PREFIX = '/swoop/';
// the grammar of `label_for` in desktop/viewer/src/windows.rs: the app sends these paths
const SESSION_PATH_RE = /^\/swoop\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/;

export function tabKey(siteId: string, machineId: string): string {
  return `${siteId}/${machineId}`;
}

/** an open key keeps its tab as it is, control mode included; a new one goes at the end. */
export function openTab(tabs: readonly SwoopTab[], ask: Omit<SwoopTab, 'key'>): readonly SwoopTab[] {
  const key = tabKey(ask.siteId, ask.machineId);
  if (tabs.some((tab) => tab.key === key)) return tabs;
  return [...tabs, { ...ask, key }];
}

/**
 * removes a tab. when it was in front, the tab that now sits at its index comes
 * to front, else the one before it, else the main menu (`null`).
 */
export function closeTab(
  tabs: readonly SwoopTab[],
  key: string,
  front: string | null,
): { tabs: readonly SwoopTab[]; front: string | null } {
  const index = tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return { tabs, front };
  const rest = tabs.filter((tab) => tab.key !== key);
  if (front !== key) return { tabs: rest, front };
  return { tabs: rest, front: (rest[index] ?? rest[index - 1])?.key ?? null };
}

/**
 * the tab one step along the strip from the one in front, round its ends; from
 * the main menu (`null`) the first or the last. null when there is no other.
 */
export function tabBeside(tabs: readonly SwoopTab[], front: string | null, step: 1 | -1): string | null {
  const from = tabs.findIndex((tab) => tab.key === front);
  const to = from < 0 ? (step === 1 ? 0 : tabs.length - 1) : (from + step + tabs.length) % tabs.length;
  const key = tabs[to]?.key ?? null;
  return key === front ? null : key;
}

/** a tab put at another place in the strip, no further than either end; the same list when nothing moves. */
export function moveTab(tabs: readonly SwoopTab[], key: string, to: number): readonly SwoopTab[] {
  const from = tabs.findIndex((tab) => tab.key === key);
  const place = Math.max(0, Math.min(to, tabs.length - 1));
  if (from < 0 || from === place) return tabs;
  const rest = tabs.filter((tab) => tab.key !== key);
  return [...rest.slice(0, place), tabs[from], ...rest.slice(place)];
}

/** the note after a tab's name in its tooltip; no status yet reads as connecting. */
export function tabNote(status: SwoopTabStatus | undefined): string {
  if (status?.phase === 'ended') return ' · session ended';
  if (status?.needsYou) return ' · needs a second factor';
  if (!status || status.phase === 'connecting') return ' · connecting';
  if (status.poor) return ' · poor connection';
  return '';
}

export function tabPath(tab: Pick<SwoopTab, 'siteId' | 'machineId' | 'control'>): string {
  const path = `${SESSION_PATH_PREFIX}${encodeURIComponent(tab.siteId)}/${encodeURIComponent(tab.machineId)}`;
  return tab.control ? path : `${path}?${VIEW_PARAM}=1`;
}

/** a session path as the app sends it, and nothing else: no query, no trailing slash, no escapes. */
export function tabFromPath(path: string): { siteId: string; machineId: string } | null {
  const match = SESSION_PATH_RE.exec(path);
  return match ? { siteId: match[1], machineId: match[2] } : null;
}

/** the tabs kept for a reload, in strip order; `[]` for anything unreadable or refused. */
export function readStoredTabs(): SwoopTab[] {
  let parsed: unknown;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const tabs: SwoopTab[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { siteId, machineId, control } = entry as Record<string, unknown>;
    if (typeof siteId !== 'string' || !siteId || typeof machineId !== 'string' || !machineId) continue;
    if (typeof control !== 'boolean') continue;
    const key = tabKey(siteId, machineId);
    if (tabs.some((tab) => tab.key === key)) continue;
    tabs.push({ key, siteId, machineId, control });
  }
  return tabs;
}

export function writeStoredTabs(tabs: readonly SwoopTab[]): void {
  const stored = tabs.map(({ siteId, machineId, control }) => ({ siteId, machineId, control }));
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // storage refused or full: the tabs just do not come back after a reload
  }
}

/**
 * the stored tabs in their order, then any open tab the store did not have.
 * where both hold a key the open tab wins: it may carry `firstDisplay`.
 */
export function restoreTabs(tabs: readonly SwoopTab[], stored: readonly SwoopTab[]): SwoopTab[] {
  const open = new Map(tabs.map((tab) => [tab.key, tab]));
  const restored = stored.map((tab) => open.get(tab.key) ?? tab);
  const storedKeys = new Set(stored.map((tab) => tab.key));
  return [...restored, ...tabs.filter((tab) => !storedKeys.has(tab.key))];
}

/** the question before a window with live sessions closes; null when none is live. */
export function leaveCopy(machines: readonly string[]): { title: string; description: string } | null {
  if (machines.length === 0) return null;
  if (machines.length === 1) {
    return {
      title: `leave ${machines[0]} and close the window?`,
      description: 'you leave the session. anyone else in it stays connected.',
    };
  }
  return {
    title: `leave ${machines.length} sessions and close the window?`,
    description: 'you leave every session. anyone else in them stays connected.',
  };
}
