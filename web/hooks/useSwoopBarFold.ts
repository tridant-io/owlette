import { useSyncExternalStore } from 'react';
import type { SwoopBarPosition } from '@/lib/swoop/barPosition';
import type { ViewerAppPlatform } from '@/lib/swoop/viewerApp';
import { useSwoopCompactBar } from '@/hooks/useSwoopCompactBar';

/**
 * how far the session bar folds to make room for session tabs: 0 everything in
 * the bar; 1 the session controls in the "…" menu; 2 the people pills as a count
 * too. past 2 the tab strip scrolls by itself.
 */
export type SwoopBarFold = 0 | 1 | 2;

export interface SwoopBarFoldResult {
  fold: SwoopBarFold;
  /** whether the main menu's site picker and filter stay in the bar. */
  menuInBar: boolean;
}

/** tailwind's `md`, where the `bar-side` variants start. */
const SIDE_MIN_WIDTH = 768;

// the widths the owner confirmed in the prototype, in px
/** a top bar's `px-3` padding plus the `gap-2` between its groups. */
const TOP_BAR_CHROME = 48;
/** the room a top bar keeps for a mac's traffic lights. */
const MAC_LIGHTS = 70;
/** the three window buttons at a windows or linux top bar's end. */
const WINDOW_BUTTONS = 134;
/** the `+` after the tabs. */
const PLUS = 36;
/** the room kept for the people pills and badges. */
const PEOPLE = 170;
/** one bar control with its gap. */
const CONTROL = 36;
/** the gap the last control does not have. */
const LAST_GAP = 4;
/** the "…" button that holds the folded controls. */
const MENU_BUTTON = 32;
/** a tab that still reads. */
const TAB_READS = 112;
/** the least a tab gets. */
const TAB_LEAST = 96;
/** the gap between two tabs. */
const TAB_GAP = 4;
/** the main menu's `new session` chip. */
const NEW_SESSION_CHIP = 124;
/** the main menu's site picker with the filter. */
const SITE_PICKER = 334;

/**
 * the controls a session bar shows while its session runs, counted so the fold
 * is the same whichever tab is in front. from md up with a mouse, where the bar
 * is not compact: the session page's display picker, quality, sound, special
 * keys and bar position (its phone keyboard button is hidden under a fine
 * pointer), then the bar's own stats, fullscreen and end session. reconnect
 * joins end session only while a picture is frozen, and takes its room from
 * the tabs: counted, it folded a lone tab out of a 720 px side bar that held
 * every control before there were tabs.
 */
const CONTROLS = 8;
/** mouse capture, which a mac's owlette swoop does not have. */
const MOUSE_CAPTURE = 1;

// a side bar holds neither window buttons nor traffic lights: they sit in the
// strip above it, and the bar starts below them on the edge the two share
/** the gaps between a side bar's groups: the top bar's chrome less its `px-3`. */
const SIDE_GAPS = TOP_BAR_CHROME - 24;
/** a side bar's `pb-3`. */
const SIDE_PAD_END = 12;
/** a mac's left bar starts under the traffic lights: `md:bar-left:pt-11`. */
const SIDE_INSET_MAC = 44;
/** a windows or linux right bar starts under the window buttons: `md:bar-right:pt-9`. */
const SIDE_INSET_OTHER = 36;

const need = (tabs: number, width: number): number => tabs * width + Math.max(0, tabs - 1) * TAB_GAP;

/**
 * the fold for one bar. `length` is the bar's long side (the window's width for
 * a top bar, its height for a side bar), 0 when not measured yet; `mac` is
 * whether the window is a mac's, with its traffic lights in the bar's window
 * and no mouse capture in its bar.
 */
export function swoopBarFold({
  length,
  tabs,
  mac,
  side,
}: {
  length: number;
  tabs: number;
  mac: boolean;
  side: boolean;
}): SwoopBarFoldResult {
  if (length <= 0) return { fold: 0, menuInBar: true };
  // a side bar is held to the inset of the edge it may share, so it never folds too little
  const room = side
    ? length - SIDE_GAPS - SIDE_PAD_END - (mac ? SIDE_INSET_MAC : SIDE_INSET_OTHER)
    : length - TOP_BAR_CHROME - (mac ? MAC_LIGHTS : WINDOW_BUTTONS);
  const kept = room - PLUS - PEOPLE;
  const controls = (CONTROLS + (mac ? 0 : MOUSE_CAPTURE)) * CONTROL - LAST_GAP;
  const fold: SwoopBarFold = kept - controls >= need(tabs, TAB_READS) ? 0 : kept - MENU_BUTTON >= need(tabs, TAB_LEAST) ? 1 : 2;
  // the main menu is never on a side
  const menuInBar = side || room - NEW_SESSION_CHIP - SITE_PICKER >= need(tabs, TAB_READS);
  return { fold, menuInBar };
}

const subscribeResize = (onChange: () => void): (() => void) => {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
};
const readWidth = (): number => window.innerWidth;
const readHeight = (): number => window.innerHeight;
const unmeasured = (): number => 0;

/**
 * one fold for the whole window, from its size and the number of tabs, never
 * from the tab in front, so the bar holds still from tab to tab. a phone or a
 * touch screen keeps the compact bar.
 */
export function useSwoopBarFold({
  tabs,
  platform,
  position,
}: {
  tabs: number;
  platform: ViewerAppPlatform | null;
  position: SwoopBarPosition;
}): SwoopBarFoldResult {
  const width = useSyncExternalStore(subscribeResize, readWidth, unmeasured);
  const height = useSyncExternalStore(subscribeResize, readHeight, unmeasured);
  const compact = useSwoopCompactBar();
  if (compact) return { fold: 2, menuInBar: false };
  const side = position !== 'top' && width >= SIDE_MIN_WIDTH;
  return swoopBarFold({ length: side ? height : width, tabs, mac: platform === 'mac', side });
}
