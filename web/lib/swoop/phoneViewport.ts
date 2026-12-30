/**
 * how far below its visual viewport chrome on android still shows the page while
 * the phone's keyboard is up.
 *
 * chrome has a row of buttons along the bottom: home, new tab, tabs. it hides
 * that row for the keyboard but goes on taking its height off the page and the
 * visual viewport, so what is placed on the viewport's bottom edge floats that
 * far above the keyboard. `navigator.virtualKeyboard` is off by as much. the
 * screen between the phone's own bars is right, so the row is found from that.
 */

import type { NavigatorUAData } from '@/lib/swoop/viewStore';

/** the row's heights, with the address bar at the bottom and at the top (chrome 159, 2026-12-30). */
const BUTTON_ROW_PX = [48, 56];
/** chrome rounds the screen's edges to whole pixels, and the page's height too. */
const ROUNDING_PX = 3;
/** with its address bar at the bottom, chrome keeps a strip with the site's name on the keyboard. */
const SITE_STRIP_PX = 29;
/** no phone keyboard is this low; an address bar sliding away is. */
const KEYBOARD_MIN_PX = 120;

export interface PhoneScreen {
  /** the screen between the phone's own bars, in css pixels from its top. */
  top: number;
  bottom: number;
  /** where the page starts on it: lower than `top` with the address bar above the page. */
  pageTop: number;
  /** the page's layout height, short of the hidden row's. */
  pageHeight: number;
}

/** the height of the button row the page is missing, or 0. it means something only while the keyboard is up. */
export function hiddenButtonRow({ top, bottom, pageTop, pageHeight }: PhoneScreen): number {
  const strip = pageTop - top < SITE_STRIP_PX ? SITE_STRIP_PX : 0;
  const missing = bottom - pageTop - pageHeight - strip;
  return BUTTON_ROW_PX.find((height) => Math.abs(missing - height) <= ROUNDING_PX) ?? 0;
}

/** chrome itself on a phone: the browsers built on it have bars of their own. */
export function isPhoneChrome(nav: { userAgentData?: NavigatorUAData }): boolean {
  const hints = nav.userAgentData;
  return !!hints && hints.mobile && hints.brands.some(({ brand }) => brand === 'Google Chrome');
}

/**
 * where the page stops showing, in its own css pixels: the visual viewport's
 * bottom, or the button row's height below it. `pageTop` is where the page
 * starts on the screen, which only a touch tells, or null before one.
 */
export function visibleBottom(viewport: VisualViewport, pageTop: number | null): number {
  const bottom = viewport.offsetTop + viewport.height;
  const pageHeight = document.documentElement.clientHeight;
  if (pageTop === null || viewport.height > pageHeight - KEYBOARD_MIN_PX || !isPhoneChrome(navigator as never)) {
    return bottom;
  }
  // chrome's own, untyped by the dom lib
  const { availTop, availHeight } = window.screen as Screen & { availTop: number };
  return bottom + hiddenButtonRow({ top: availTop, bottom: availTop + availHeight, pageTop, pageHeight });
}
