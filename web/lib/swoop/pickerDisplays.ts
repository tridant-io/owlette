/**
 * a machine's displays as the swoop picker's cards show them, and the display
 * a card asks a session to open on.
 *
 * the cards read the display profile the agent keeps on the machine
 * (`hardware/display`); a session knows its displays only as `hello-host`'s
 * roster, `{index, width, height, primary}` in the streamer's own order. the
 * two share no key, so a card's display reaches a roster index by its picture's
 * size and whether it is the primary one, and only when that names one display.
 * identical displays beside each other cannot be told apart this way, so a card
 * does not offer them: the streamer would have to say where each display sits.
 */

/** a monitor as the agent writes it to the display profile; only what a card reads. */
export interface ProfileMonitor {
  friendlyName?: string;
  resolution?: { width?: number; height?: number };
  refreshHz?: number;
  rotation?: number;
  primary?: boolean;
  mirrorOf?: string | null;
}

/** one display on a card, at the size its picture is streamed: a rotated panel reads upright. */
export interface PickerDisplay {
  name: string;
  width: number;
  height: number;
  /** whole hz, or 0 when the agent did not report one. */
  hz: number;
  primary: boolean;
}

/** the display a session is asked to open on: the picture's size and whether it is the primary one. */
export interface FirstDisplay {
  width: number;
  height: number;
  primary: boolean;
}

/** the session page's query parameter that carries a `FirstDisplay`. */
export const FIRST_DISPLAY_PARAM = 'display';

/** the session page's query parameter that asks to watch without control: `view=1`. */
export const VIEW_PARAM = 'view';

const FIRST_DISPLAY_RE = /^([1-9]\d{0,4})x([1-9]\d{0,4})(p?)$/;

const whole = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/**
 * the profile's monitors as displays, in the agent's order, which is how the
 * dashboard numbers them. a mirror of another display is the same picture, so
 * it is left out, and so is a monitor with no size.
 */
export function pickerDisplays(monitors: readonly ProfileMonitor[] | undefined): PickerDisplay[] {
  const displays: PickerDisplay[] = [];
  for (const monitor of monitors ?? []) {
    if (monitor.mirrorOf) continue;
    const native = { width: whole(monitor.resolution?.width), height: whole(monitor.resolution?.height) };
    if (!native.width || !native.height) continue;
    const turned = monitor.rotation === 90 || monitor.rotation === 270;
    displays.push({
      name: typeof monitor.friendlyName === 'string' ? monitor.friendlyName.trim() : '',
      width: turned ? native.height : native.width,
      height: turned ? native.width : native.height,
      hz: whole(monitor.refreshHz),
      primary: monitor.primary === true,
    });
  }
  return displays;
}

/** "3840×2160 @60", as the dashboard's display table writes a mode; the size alone without a rate. */
export function displayMode(display: Pick<PickerDisplay, 'width' | 'height' | 'hz'>): string {
  const size = `${display.width}×${display.height}`;
  return display.hz ? `${size} @${display.hz}` : size;
}

const same = (a: FirstDisplay, b: FirstDisplay): boolean =>
  a.width === b.width && a.height === b.height && a.primary === b.primary;

/** whether size and primary name exactly one of the machine's displays: only then can a session be asked for it. */
export function canPickDisplay(display: PickerDisplay, all: readonly PickerDisplay[]): boolean {
  return all.filter((other) => same(other, display)).length === 1;
}

/** `3840x2160p`: the size, and `p` for the primary display. */
export function encodeFirstDisplay(display: FirstDisplay): string {
  return `${display.width}x${display.height}${display.primary ? 'p' : ''}`;
}

export function parseFirstDisplay(value: string | null | undefined): FirstDisplay | null {
  const match = value ? FIRST_DISPLAY_RE.exec(value) : null;
  return match ? { width: Number(match[1]), height: Number(match[2]), primary: match[3] === 'p' } : null;
}

/**
 * what a session's address asks of it: control unless `view=1` (the picker's
 * "view", for someone who could control), and the display a card asked for. a
 * parameter given twice asks for nothing. `all` reads every value of one
 * parameter, so the session page and the tabs host read an address alike.
 */
export function sessionAsk(
  all: (name: string) => readonly string[],
): { control: boolean; firstDisplay: FirstDisplay | null } {
  const once = (name: string): string | null => {
    const values = all(name);
    return values.length === 1 ? values[0] : null;
  };
  return { control: once(VIEW_PARAM) !== '1', firstDisplay: parseFirstDisplay(once(FIRST_DISPLAY_PARAM)) };
}

/**
 * the roster index a `FirstDisplay` names, or null when none or several of the
 * session's displays match it: a guess between two would open the wrong screen.
 */
export function firstDisplayIndex(
  wanted: FirstDisplay,
  roster: readonly ({ index: number } & FirstDisplay)[],
): number | null {
  const matches = roster.filter((display) => same(display, wanted));
  return matches.length === 1 ? matches[0].index : null;
}
