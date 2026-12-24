/**
 * the owlette swoop window a page is in (dev/active/swoop-viewer, task 2.11b):
 * closing it and setting its theme, all through the app's bridge, and nothing in a browser. then the
 * page's half of the handshake with the app (dev/active/swoop-session-tabs,
 * task 1.5): the page state it reports and the two events it hears.
 */

import {
  VIEWER_CLOSE_REQUEST_EVENT,
  VIEWER_OPEN_SESSION_EVENT,
  closeViewerWindow,
  closeViewerWindowConfirmed,
  onViewerCloseRequest,
  onViewerOpenSession,
  reportViewerPageState,
  setViewerWindowTheme,
} from '@/lib/swoop/viewerWindow';

type TauriHolder = { __TAURI__?: unknown };

/** a stand-in for the app's `window.__TAURI__` on a window with this label and these methods. */
function fakeBridge(label: string, methods: Record<string, jest.Mock> = {}) {
  (window as TauriHolder).__TAURI__ = { window: { getCurrentWindow: () => ({ label, ...methods }) } };
}

afterEach(() => {
  delete (window as TauriHolder).__TAURI__;
});

describe('viewerWindow', () => {
  it('closes its own window through the bridge', () => {
    const close = jest.fn(() => Promise.resolve());
    fakeBridge('swoop-site-1/B4A', { close });
    expect(closeViewerWindow()).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('swallows a refused close', async () => {
    const close = jest.fn(() => Promise.reject(new Error('not allowed')));
    fakeBridge('main', { close });
    expect(closeViewerWindow()).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    // node reports an unhandled rejection once the microtasks have drained, and
    // jest fails the running test on it (it takes the process's listeners for
    // the test's duration, so a listener here would hear nothing)
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('has no window in a browser', () => {
    expect(closeViewerWindow()).toBe(false);
  });

  it('has no window when the bridge is missing its internals', () => {
    (window as TauriHolder).__TAURI__ = {
      window: {
        getCurrentWindow: () => {
          throw new Error('window.__TAURI_INTERNALS__ is undefined');
        },
      },
    };
    expect(closeViewerWindow()).toBe(false);

    (window as TauriHolder).__TAURI__ = {};
    expect(closeViewerWindow()).toBe(false);
  });

  it('sets its own window theme through the bridge, or none to follow the os', () => {
    const setTheme = jest.fn(() => Promise.resolve());
    fakeBridge('main', { setTheme });
    setViewerWindowTheme('light');
    setViewerWindowTheme(null);
    expect(setTheme.mock.calls).toEqual([['light'], [null]]);
  });

  it('swallows a refused theme, as an app without the grant answers', async () => {
    const setTheme = jest.fn(() => Promise.reject(new Error('not allowed')));
    fakeBridge('main', { setTheme });
    setViewerWindowTheme('dark');
    expect(setTheme).toHaveBeenCalledTimes(1);
    // see 'swallows a refused close'
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('sets no theme in a browser', () => {
    expect(() => setViewerWindowTheme('dark')).not.toThrow();
  });

  it('sets no theme through a bridge without the call, and does not throw', () => {
    fakeBridge('main', { close: jest.fn(() => Promise.resolve()) });
    expect(() => setViewerWindowTheme('dark')).not.toThrow();
  });
});

/** the bridge with a window and, when given, the app's `core.invoke`. */
function fakeAppBridge(invoke?: jest.Mock, methods: Record<string, jest.Mock> = {}) {
  (window as TauriHolder).__TAURI__ = {
    ...(invoke ? { core: { invoke } } : {}),
    window: { getCurrentWindow: () => ({ label: 'main', ...methods }) },
  };
}

describe('the page state handshake', () => {
  it('reports the page state with the swoop_page_state command', async () => {
    const invoke = jest.fn(() => Promise.resolve(null));
    fakeAppBridge(invoke);
    await expect(reportViewerPageState({ tabs: true, live: 2 })).resolves.toBe(true);
    expect(invoke.mock.calls).toEqual([['swoop_page_state', { tabs: true, live: 2 }]]);
  });

  it('reports nothing in a browser', async () => {
    await expect(reportViewerPageState({ tabs: true, live: 1 })).resolves.toBe(false);
  });

  it('reports nothing through a bridge without invoke', async () => {
    fakeAppBridge();
    await expect(reportViewerPageState({ tabs: true, live: 1 })).resolves.toBe(false);

    (window as TauriHolder).__TAURI__ = { core: {} };
    await expect(reportViewerPageState({ tabs: true, live: 1 })).resolves.toBe(false);
  });

  it('resolves false when an older app refuses the command', async () => {
    const invoke = jest.fn(() => Promise.reject(new Error('command swoop_page_state not allowed')));
    fakeAppBridge(invoke);
    await expect(reportViewerPageState({ tabs: true, live: 1 })).resolves.toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('resolves false when invoke throws instead of rejecting', async () => {
    const invoke = jest.fn(() => {
      throw new Error('window.__TAURI_INTERNALS__ is undefined');
    });
    fakeAppBridge(invoke);
    await expect(reportViewerPageState({ tabs: false, live: 0 })).resolves.toBe(false);
  });

  it('reports live 0 before it closes the window', async () => {
    const order: string[] = [];
    const invoke = jest.fn((_cmd: string, args: unknown) => {
      order.push(`report ${JSON.stringify(args)}`);
      return Promise.resolve(null);
    });
    const close = jest.fn(() => {
      order.push('close');
      return Promise.resolve();
    });
    fakeAppBridge(invoke, { close });
    await expect(closeViewerWindowConfirmed()).resolves.toBe(true);
    expect(order).toEqual(['report {"tabs":true,"live":0}', 'close']);
  });

  it('still closes when the report is refused, as an older app closes', async () => {
    const invoke = jest.fn(() => Promise.reject(new Error('not allowed')));
    const close = jest.fn(() => Promise.resolve());
    fakeAppBridge(invoke, { close });
    await expect(closeViewerWindowConfirmed()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('swoop_page_state', { tabs: true, live: 0 });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes nothing in a browser', async () => {
    await expect(closeViewerWindowConfirmed()).resolves.toBe(false);
  });

  it('hears a close request until it stops listening', () => {
    const handler = jest.fn();
    const stop = onViewerCloseRequest(handler);
    window.dispatchEvent(new Event(VIEWER_CLOSE_REQUEST_EVENT));
    expect(handler).toHaveBeenCalledTimes(1);

    stop();
    window.dispatchEvent(new Event(VIEWER_CLOSE_REQUEST_EVENT));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('hears a session handed over until it stops listening', () => {
    const handler = jest.fn();
    const stop = onViewerOpenSession(handler);
    window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: '/swoop/default_site/TEC-B4A' }));
    expect(handler.mock.calls).toEqual([['/swoop/default_site/TEC-B4A']]);

    stop();
    window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: '/swoop/default_site/TEC-B7A' }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ignores a handed session whose detail is not a string', () => {
    const handler = jest.fn();
    const stop = onViewerOpenSession(handler);
    window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: { path: '/swoop/a/b' } }));
    window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT));
    window.dispatchEvent(new Event(VIEWER_OPEN_SESSION_EVENT));
    expect(handler).not.toHaveBeenCalled();
    stop();
  });

  it('names the events the app dispatches', () => {
    expect(VIEWER_CLOSE_REQUEST_EVENT).toBe('owlette:close-request');
    expect(VIEWER_OPEN_SESSION_EVENT).toBe('owlette:open-session');
  });
});
