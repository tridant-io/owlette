/**
 * the owlette swoop window this page is in. a window holds sessions as tabs
 * beside the main menu; a session the app opens beside it (the main menu's
 * "open in new window", or one a window could not take as a tab) gets a
 * window of its own labelled `swoop-*` (`desktop/viewer/src/windows.rs`).
 *
 * read through the app's bridge, `window.__TAURI__`, as the title bar does
 * (`SwoopWindowControls`): in a browser, on the server, or with the bridge
 * missing, there is no window, and nothing here throws.
 *
 * the page and the app shake hands over tabs: the page reports whether it
 * takes sessions as tabs and how many live ones a close would end
 * (`swoop_page_state`), and the app answers with events on `window`: a close
 * the page should ask about first, and a link to open as a tab. either side
 * may be older; a page whose report is refused carries on as before.
 */

/** the slice of tauri's `Window` the pages call; every method is in the app's grant to owlette.app. */
export interface ViewerWindow {
  label: string;
  close(): Promise<void>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  onResized(handler: () => void): Promise<() => void>;
  setTheme(theme: 'dark' | 'light' | null): Promise<void>;
}

type TauriGlobal = {
  core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
  window?: { getCurrentWindow?: () => ViewerWindow };
};

/** the app's event on `window` when the os asks to close it while sessions are live. */
export const VIEWER_CLOSE_REQUEST_EVENT = 'owlette:close-request';
/** the app's `CustomEvent` on `window` handing over a session link, `/swoop/<site>/<machine>`, as `detail`. */
export const VIEWER_OPEN_SESSION_EVENT = 'owlette:open-session';

/** this window, or null with no bridge; `getCurrentWindow` throws when the app's internals are missing. */
export function currentViewerWindow(): ViewerWindow | null {
  try {
    return (window as { __TAURI__?: TauriGlobal }).__TAURI__?.window?.getCurrentWindow?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * asks the app to close this window; the app's close handshake still runs.
 * false when there is no window to close.
 */
export function closeViewerWindow(): boolean {
  const appWindow = currentViewerWindow();
  if (!appWindow) return false;
  appWindow.close().catch(() => {});
  return true;
}

/**
 * tells the app which theme this page shows, so the window's edge takes its
 * colour (`desktop/viewer/src/edge_windows.rs`); null leaves the window on the
 * os theme, which is what 'system' shows. an app without the grant refuses it,
 * and its edge stays as it was. a bridge without the call is skipped: it runs
 * in an effect, where a throw would take down the page.
 */
export function setViewerWindowTheme(theme: 'dark' | 'light' | null): void {
  const appWindow = currentViewerWindow();
  if (typeof appWindow?.setTheme !== 'function') return;
  appWindow.setTheme(theme).catch(() => {});
}

/**
 * tells the app whether this page takes sessions as tabs and how many live
 * ones closing the window would end. true when the app took it; false with no
 * bridge, or from an app older than the command, which refuses it.
 */
export async function reportViewerPageState(state: { tabs: boolean; live: number }): Promise<boolean> {
  try {
    const core = (window as { __TAURI__?: TauriGlobal }).__TAURI__?.core;
    if (typeof core?.invoke !== 'function') return false;
    await core.invoke('swoop_page_state', { tabs: state.tabs, live: state.live });
    return true;
  } catch {
    return false;
  }
}

/**
 * closes the window after the person chose to leave: reporting no live
 * sessions first stops a new app asking again, and an old app, which refuses
 * the report, closes as it always did.
 */
export async function closeViewerWindowConfirmed(): Promise<boolean> {
  await reportViewerPageState({ tabs: true, live: 0 });
  return closeViewerWindow();
}

/** calls `handler` on each close the app holds for the page to ask about; returns the stop. */
export function onViewerCloseRequest(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = () => handler();
  window.addEventListener(VIEWER_CLOSE_REQUEST_EVENT, listener);
  return () => window.removeEventListener(VIEWER_CLOSE_REQUEST_EVENT, listener);
}

/** calls `handler` with each session path the app hands this page; a non-string `detail` is dropped. */
export function onViewerOpenSession(handler: (path: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail === 'string') handler(detail);
  };
  window.addEventListener(VIEWER_OPEN_SESSION_EVENT, listener);
  return () => window.removeEventListener(VIEWER_OPEN_SESSION_EVENT, listener);
}
