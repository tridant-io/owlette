/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * the session tabs host in owlette swoop: one window holds several sessions as
 * tabs beside the main menu, all mounted, only the one in front shown, and
 * nothing navigates. the view and the main menu are stand-ins that show what
 * the tabs host hands them; the strip is the real one.
 */

import React, { StrictMode, useContext } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server.node';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ViewerAppProvider } from '@/contexts/ViewerAppContext';
import type { SwoopSessionViewProps } from '@/components/swoop/SwoopSessionView';
import type { SwoopOpenAsk } from '@/components/swoop/SwoopPicker';
import { SwoopWindowCloseContext } from '@/components/swoop/SwoopWindowControls';
import { SwoopMenuRoute, SwoopTabRoute, SwoopTabsHost } from '@/components/swoop/SwoopTabsHost';
import { setBarHeld } from '@/lib/swoop/barPosition';
import type { SwoopTabStatus } from '@/lib/swoop/tabs';
import {
  VIEWER_CLOSE_REQUEST_EVENT,
  VIEWER_OPEN_SESSION_EVENT,
  closeViewerWindowConfirmed,
  reportViewerPageState,
} from '@/lib/swoop/viewerWindow';

let mockPathname = '/swoop';
let mockQuery = '';
const mockRouter = { push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() };
jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockQuery),
  useRouter: () => mockRouter,
}));

jest.mock('@/lib/swoop/viewerWindow', () => ({
  ...jest.requireActual('@/lib/swoop/viewerWindow'),
  reportViewerPageState: jest.fn(() => Promise.resolve(true)),
  closeViewerWindowConfirmed: jest.fn(() => Promise.resolve(true)),
}));

jest.mock('@/lib/swoop/barPosition', () => ({
  ...jest.requireActual('@/lib/swoop/barPosition'),
  setBarHeld: jest.fn(),
}));

// what happened to the views, in order: `end a`, `unmount a`
const mockLog: string[] = [];
const mockRenders: Record<string, number> = {};
const mockViews: Record<string, SwoopSessionViewProps> = {};
jest.mock('@/components/swoop/SwoopSessionView', () => {
  const { useEffect, useImperativeHandle } = jest.requireActual<typeof React>('react');
  return {
    SwoopSessionView: function MockSessionView(props: SwoopSessionViewProps) {
      const { machineId } = props;
      mockRenders[machineId] = (mockRenders[machineId] ?? 0) + 1;
      mockViews[machineId] = props;
      useImperativeHandle(props.ref, () => ({ end: () => mockLog.push(`end ${machineId}`) }), [machineId]);
      useEffect(() => () => void mockLog.push(`unmount ${machineId}`), [machineId]);
      return (
        <div data-testid="view" data-machine={machineId} data-active={String(props.active)}>
          {props.active && props.lead}
          <button type="button" onClick={props.onClose}>
            bar end session on {machineId}
          </button>
        </div>
      );
    },
  };
});

const mockPicker = jest.fn();
jest.mock('@/components/swoop/SwoopPicker', () => ({
  SwoopPicker: (props: { lead?: React.ReactNode }) => {
    mockPicker(props);
    return <div data-testid="picker">{props.lead}</div>;
  },
}));

const report = reportViewerPageState as jest.Mock;
const closeConfirmed = closeViewerWindowConfirmed as jest.Mock;
const held = setBarHeld as jest.Mock;

const SITE = 's';
const STORE = 'owlette.swoop.tabs';

function CloseWindow() {
  const close = useContext(SwoopWindowCloseContext);
  return (
    <button type="button" onClick={close ?? undefined}>
      close window
    </button>
  );
}

const tree = (children: React.ReactNode, platform: 'windows' | 'mac' | null = 'windows') => (
  <ViewerAppProvider platform={platform} nativeKeys={false} version={null}>
    <TooltipProvider>
      <SwoopTabsHost>{children}</SwoopTabsHost>
    </TooltipProvider>
  </ViewerAppProvider>
);

/** the app on the main menu, as a load of `/swoop`. */
function atMenu() {
  mockPathname = '/swoop';
  return render(tree(<SwoopMenuRoute />));
}

const picker = (): { lead?: React.ReactNode; menuInBar?: boolean; openKeys?: ReadonlySet<string>; onOpen: (ask: SwoopOpenAsk) => void } =>
  mockPicker.mock.calls[mockPicker.mock.calls.length - 1][0];

const tabs = () => screen.queryAllByTestId('session-tab');
const tabKeys = () => tabs().map((tab) => tab.dataset.key);
const tab = (machineId: string) => tabs().find((el) => el.dataset.key === `${SITE}/${machineId}`)!;
const boxes = () => screen.queryAllByTestId('session-view');
const box = (machineId: string) => boxes().find((el) => el.dataset.key === `${SITE}/${machineId}`)!;
const frontMachine = () => boxes().find((el) => el.dataset.front === 'true')?.dataset.key ?? null;

/** a machine from the main menu, opening the menu first with `+` when a tab is in front. */
function openFromMenu(machineId: string, control = true) {
  if (!screen.queryByTestId('picker')) fireEvent.click(screen.getByRole('button', { name: 'new session' }));
  act(() => picker().onOpen({ siteId: SITE, machineId, control }));
}

const select = (machineId: string) => fireEvent.click(within(tab(machineId)).getAllByRole('button')[0]);
const closeByX = (machineId: string) => fireEvent.click(within(tab(machineId)).getByRole('button', { name: /^(end session on|close) / }));
const status = (machineId: string, next: Partial<SwoopTabStatus>) =>
  act(() => mockViews[machineId].onStatus!({ phase: 'connected', poor: false, needsYou: false, ...next }));

const stored = () => JSON.parse(sessionStorage.getItem(STORE) ?? 'null');

let replaceState: jest.SpyInstance;

beforeEach(() => {
  window.history.replaceState(null, '', '/swoop');
  mockPathname = '/swoop';
  mockQuery = '';
  replaceState = jest.spyOn(window.history, 'replaceState');
  sessionStorage.clear();
  mockLog.length = 0;
  for (const key of Object.keys(mockRenders)) delete mockRenders[key];
  for (const key of Object.keys(mockViews)) delete mockViews[key];
});

afterEach(() => {
  replaceState.mockRestore();
});

describe('the shortcut between tabs', () => {
  // what the machine would be sent: the stage's own listener, on an element inside the page
  const press = (init: KeyboardEventInit) => {
    const stage = box('a').querySelector('button')!;
    const reached = jest.fn();
    stage.addEventListener('keydown', reached);
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    act(() => void stage.dispatchEvent(event));
    stage.removeEventListener('keydown', reached);
    return { reached: reached.mock.calls.length > 0, prevented: event.defaultPrevented };
  };
  const swallowed = { reached: false, prevented: true };
  const left = { reached: true, prevented: false };
  const next = { code: 'BracketRight', shiftKey: true };
  const previous = { code: 'BracketLeft', shiftKey: true };

  function open(platform: 'windows' | 'mac', machines: string[]) {
    render(tree(<SwoopMenuRoute />, platform));
    for (const machine of machines) openFromMenu(machine);
  }

  it.each([
    ['ctrl on windows', 'windows', { ctrlKey: true }],
    ['cmd on a mac', 'mac', { metaKey: true }],
  ] as const)('with %s, shift and a bracket steps through the tabs, round the ends, and the machine gets nothing', (_, platform, held) => {
    open(platform, ['a', 'b', 'c']);
    expect(press({ ...next, ...held })).toEqual(swallowed);
    expect(frontMachine()).toBe('s/a');
    expect(press({ ...next, ...held })).toEqual(swallowed);
    expect(frontMachine()).toBe('s/b');
    expect(press({ ...previous, ...held })).toEqual(swallowed);
    expect(press({ ...previous, ...held })).toEqual(swallowed);
    expect(frontMachine()).toBe('s/c');
  });

  it('works from the main menu', () => {
    open('windows', ['a', 'b']);
    fireEvent.click(screen.getByRole('button', { name: 'new session' }));
    expect(frontMachine()).toBeNull();
    expect(press({ ...previous, ctrlKey: true })).toEqual(swallowed);
    expect(frontMachine()).toBe('s/b');
  });

  it('switches once however long it is held', () => {
    open('windows', ['a', 'b', 'c']);
    expect(press({ ...next, ctrlKey: true })).toEqual(swallowed);
    expect(press({ ...next, ctrlKey: true, repeat: true })).toEqual(swallowed);
    expect(frontMachine()).toBe('s/a');
  });

  it('leaves every other combination, and a lone tab, to the machine', () => {
    open('mac', ['a', 'b']);
    for (const other of [
      { ...next, ctrlKey: true },
      { ...next, metaKey: true, altKey: true },
      { ...next, metaKey: true, ctrlKey: true },
      { ...next, metaKey: true, shiftKey: false },
      { ...next, metaKey: true, code: 'KeyT' },
      next,
    ]) {
      expect(press(other)).toEqual(left);
    }
    expect(frontMachine()).toBe('s/b');
    closeByX('b');
    expect(press({ ...next, metaKey: true })).toEqual(left);
  });
});

describe('tabs', () => {
  it('opening three machines mounts three views, one in front', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    openFromMenu('c');
    expect(boxes().map((el) => el.dataset.key)).toEqual(['s/a', 's/b', 's/c']);
    expect(screen.getAllByTestId('view').map((el) => el.dataset.active)).toEqual(['false', 'false', 'true']);
    expect(frontMachine()).toBe('s/c');
    expect(tabKeys()).toEqual(['s/a', 's/b', 's/c']);
    expect(screen.queryByTestId('picker')).toBeNull();
  });

  it('hands each view its machine, its mode and where it starts', () => {
    atMenu();
    const firstDisplay = { width: 2560, height: 1440, primary: false };
    act(() => picker().onOpen({ siteId: SITE, machineId: 'a', control: false, firstDisplay }));
    openFromMenu('b');
    expect(mockViews.a).toMatchObject({ siteId: SITE, machineId: 'a', control: false, firstDisplay });
    // never undefined: a tab's view reads no display off the address
    expect(mockViews.b).toMatchObject({ siteId: SITE, machineId: 'b', control: true, firstDisplay: null });
  });

  it('selecting a tab swaps which view is in front and writes the address, without navigating', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b', false);
    expect(box('a')).toHaveAttribute('inert');
    expect(box('a')).toHaveClass('invisible');
    expect(box('b')).not.toHaveAttribute('inert');
    expect(box('b')).not.toHaveClass('invisible');
    expect(window.location.pathname + window.location.search).toBe('/swoop/s/b?view=1');

    select('a');
    expect(frontMachine()).toBe('s/a');
    expect(mockViews.a.active).toBe(true);
    expect(mockViews.b.active).toBe(false);
    expect(box('a')).not.toHaveAttribute('inert');
    expect(box('b')).toHaveAttribute('inert');
    expect(box('b')).toHaveClass('invisible');
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/swoop/s/a');
    expect(window.location.pathname).toBe('/swoop/s/a');
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('writes the address only when it changes', () => {
    atMenu();
    expect(replaceState).not.toHaveBeenCalled();
    openFromMenu('a');
    expect(replaceState).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'new session' }));
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/swoop');
    expect(replaceState).toHaveBeenCalledTimes(2);
  });

  it('opening a machine that has a tab only brings it to front', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    openFromMenu('a', false);
    expect(tabKeys()).toEqual(['s/a', 's/b']);
    expect(frontMachine()).toBe('s/a');
    expect(mockViews.a.control).toBe(true);
    expect(mockLog).toEqual([]);
  });

  it('closing goes right, then left, then to the main menu, ending only that view before it unmounts', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    openFromMenu('c');
    select('b');

    closeByX('b');
    expect(mockLog).toEqual(['end b', 'unmount b']);
    expect(frontMachine()).toBe('s/c');
    expect(tabKeys()).toEqual(['s/a', 's/c']);

    // the bar's end session closes as the ✕ does
    fireEvent.click(screen.getByRole('button', { name: 'bar end session on c' }));
    expect(mockLog).toEqual(['end b', 'unmount b', 'end c', 'unmount c']);
    expect(frontMachine()).toBe('s/a');

    closeByX('a');
    expect(mockLog).toEqual(['end b', 'unmount b', 'end c', 'unmount c', 'end a', 'unmount a']);
    expect(boxes()).toEqual([]);
    expect(screen.getByTestId('main-menu')).toContainElement(screen.getByTestId('picker'));
    expect(window.location.pathname).toBe('/swoop');
  });

  it('a middle click on a tab closes it', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    fireEvent(within(tab('a')).getAllByRole('button')[0], new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(mockLog).toEqual(['end a', 'unmount a']);
    expect(tabKeys()).toEqual(['s/b']);
    expect(frontMachine()).toBe('s/b');
  });

  it('closing a tab behind leaves the one in front', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    closeByX('a');
    expect(mockLog).toEqual(['end a', 'unmount a']);
    expect(frontMachine()).toBe('s/b');
  });

  it('leaves fullscreen and pointer lock before another tab comes to front', () => {
    const exitFullscreen = jest.fn(() => Promise.resolve());
    const exitPointerLock = jest.fn();
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
    Object.defineProperty(document, 'exitPointerLock', { configurable: true, value: exitPointerLock });
    try {
      atMenu();
      openFromMenu('a');
      openFromMenu('b');
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.body });
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => document.body });
      select('a');
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(exitPointerLock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => null });
      delete (document as { exitFullscreen?: unknown }).exitFullscreen;
      delete (document as { exitPointerLock?: unknown }).exitPointerLock;
    }
  });

  it('statuses reach the strip', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    status('a', { phase: 'ended' });
    status('b', { phase: 'connected', poor: true });
    expect(tab('a')).toHaveAttribute('data-phase', 'ended');
    expect(within(tab('a')).getByRole('button', { name: 'close a' })).toBeInTheDocument();
    expect(tab('b')).toHaveAttribute('data-phase', 'connected');
    expect(within(tab('b')).getAllByRole('button')[0]).toHaveAttribute('title', 'b · poor connection');
  });

  it("a view whose props did not change does not render again when another tab's status changes", () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    const before = { ...mockRenders };
    status('a', { phase: 'connected' });
    status('b', { phase: 'connected', poor: true });
    expect(mockRenders).toEqual(before);
    expect(tab('b')).toHaveAttribute('data-phase', 'connected');
  });

  it('one fold for every bar, from the number of tabs', () => {
    atMenu();
    openFromMenu('a');
    expect(mockViews.a.fold).toBe(0);
    openFromMenu('b');
    openFromMenu('c');
    expect([mockViews.a.fold, mockViews.b.fold, mockViews.c.fold]).toEqual([1, 1, 1]);
  });
});

describe('the main menu', () => {
  it('is mounted only while in front, with the strip, the fold and the open tabs', () => {
    atMenu();
    expect(screen.getByTestId('main-menu')).toContainElement(screen.getByTestId('picker'));
    expect(picker()).toMatchObject({ menuInBar: true, openKeys: new Set() });
    openFromMenu('a');
    expect(screen.queryByTestId('main-menu')).toBeNull();
    expect(screen.queryByTestId('picker')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'new session' }));
    expect(picker().openKeys).toEqual(new Set(['s/a']));
    expect(within(screen.getByTestId('picker')).getByTestId('new-session-chip')).toBeInTheDocument();
    expect(tabKeys()).toEqual(['s/a']);
    expect(frontMachine()).toBeNull();
    // the tab behind keeps its session
    expect(mockLog).toEqual([]);
  });

  it('holds the bar on top while in front', () => {
    const { unmount } = atMenu();
    expect(held.mock.calls).toEqual([[true]]);
    openFromMenu('a');
    expect(held.mock.calls).toEqual([[true], [false]]);
    fireEvent.click(screen.getByRole('button', { name: 'new session' }));
    expect(held.mock.calls).toEqual([[true], [false], [true]]);
    unmount();
    expect(held.mock.calls).toEqual([[true], [false], [true], [false]]);
  });
});

describe('the route markers', () => {
  it('a session address opens its tab in front, with the mode and the display it names', () => {
    mockPathname = '/swoop/s/c';
    mockQuery = 'view=1&display=1920x1080p';
    window.history.replaceState(null, '', '/swoop/s/c?view=1&display=1920x1080p');
    const firstDisplay = { width: 1920, height: 1080, primary: true };
    render(tree(<SwoopTabRoute siteId={SITE} machineId="c" control={false} firstDisplay={firstDisplay} />));
    expect(frontMachine()).toBe('s/c');
    expect(mockViews.c).toMatchObject({ control: false, firstDisplay, active: true });
    expect(window.location.pathname + window.location.search).toBe('/swoop/s/c?view=1');
    // a session address has no main menu to hold the bar for
    expect(held).not.toHaveBeenCalled();
  });

  it('acts once: a re-render after its tab was closed leaves it closed', () => {
    mockPathname = '/swoop/s/c';
    const page = () => tree(<SwoopTabRoute siteId={SITE} machineId="c" control firstDisplay={{ width: 800, height: 600, primary: true }} />);
    const { rerender } = render(page());
    closeByX('c');
    expect(boxes()).toEqual([]);
    rerender(page());
    rerender(page());
    expect(boxes()).toEqual([]);
    expect(screen.getByTestId('picker')).toBeInTheDocument();
  });

  it('the main menu marker brings the main menu to front', () => {
    mockPathname = '/swoop/s/c';
    const { rerender } = render(tree(<SwoopTabRoute siteId={SITE} machineId="c" control />));
    rerender(tree(<SwoopMenuRoute />));
    expect(frontMachine()).toBeNull();
    expect(screen.getByTestId('picker')).toBeInTheDocument();
    expect(tabKeys()).toEqual(['s/c']);
  });

  it('without a marker the tabs host shows only the page', () => {
    mockPathname = '/swoop/s/c/verify';
    render(tree(<p>verify</p>));
    expect(screen.getByText('verify')).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).toBeNull();
    expect(boxes()).toEqual([]);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('at /swoop the main menu is in the first render, before any effect', () => {
    mockPathname = '/swoop';
    const html = renderToString(tree(<SwoopMenuRoute />));
    expect(html).toContain('data-testid="main-menu"');
    expect(html).toContain('data-testid="picker"');
  });

  it('at a session address its tab is in the first render, before any effect, in the mode and on the display the address asks for', () => {
    mockPathname = '/swoop/s/c';
    mockQuery = 'view=1&display=1920x1080p';
    const html = renderToString(tree(<SwoopTabRoute siteId={SITE} machineId="c" control={false} />));
    expect(html).toContain('data-testid="session-view"');
    expect(html).toContain('data-testid="session-tab"');
    expect(html).not.toContain('data-testid="picker"');
    expect(mockViews.c).toMatchObject({ control: false, firstDisplay: { width: 1920, height: 1080, primary: true }, active: true });
  });
});

describe('a reload', () => {
  const store = (...machines: string[]) =>
    sessionStorage.setItem(STORE, JSON.stringify(machines.map((machineId) => ({ siteId: SITE, machineId, control: true }))));

  it("restores the stored tabs behind the marker's tab", () => {
    store('a', 'b');
    mockPathname = '/swoop/s/c';
    render(tree(<SwoopTabRoute siteId={SITE} machineId="c" control />));
    expect(tabKeys()).toEqual(['s/a', 's/b', 's/c']);
    expect(frontMachine()).toBe('s/c');
    expect(stored().map((entry: { machineId: string }) => entry.machineId)).toEqual(['a', 'b', 'c']);
  });

  it('keeps no ended tab', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    status('a', { phase: 'ended' });
    expect(stored()).toEqual([{ siteId: SITE, machineId: 'b', control: true }]);
  });

  it('never writes the store before reading it, under strict mode too', () => {
    store('a', 'b');
    mockPathname = '/swoop/s/c';
    const order: string[] = [];
    const realGet = Storage.prototype.getItem;
    const realSet = Storage.prototype.setItem;
    const gets = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === STORE) order.push('read');
      return realGet.call(this, key);
    });
    const sets = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === STORE) order.push('write');
      realSet.call(this, key, value);
    });
    try {
      render(<StrictMode>{tree(<SwoopTabRoute siteId={SITE} machineId="c" control />)}</StrictMode>);
    } finally {
      gets.mockRestore();
      sets.mockRestore();
    }
    expect(order[0]).toBe('read');
    expect(order.indexOf('write')).toBeGreaterThan(order.lastIndexOf('read'));
    expect(tabKeys()).toEqual(['s/a', 's/b', 's/c']);
    expect(stored().map((entry: { machineId: string }) => entry.machineId)).toEqual(['a', 'b', 'c']);
  });
});

describe('a link the app hands over', () => {
  it('opens as a tab in control, or brings its tab to front', () => {
    atMenu();
    act(() => {
      window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: '/swoop/s/a' }));
    });
    expect(frontMachine()).toBe('s/a');
    expect(mockViews.a.control).toBe(true);
    openFromMenu('b');
    act(() => {
      window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: '/swoop/s/a' }));
    });
    expect(tabKeys()).toEqual(['s/a', 's/b']);
    expect(frontMachine()).toBe('s/a');
  });

  it('is ignored when its path is not a session', () => {
    atMenu();
    act(() => {
      for (const detail of ['/swoop/s/a?view=1', '/swoop/s', '/dashboard', '/swoop/s/a/verify', 42]) {
        window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail }));
      }
    });
    expect(tabs()).toEqual([]);
    expect(screen.getByTestId('picker')).toBeInTheDocument();
  });
});

describe('closing the window', () => {
  it('reports the page state on mount and on each change of the live count', () => {
    atMenu();
    expect(report.mock.calls).toEqual([[{ tabs: true, live: 0 }]]);
    openFromMenu('a');
    openFromMenu('b');
    expect(report.mock.calls).toEqual([[{ tabs: true, live: 0 }], [{ tabs: true, live: 1 }], [{ tabs: true, live: 2 }]]);
    status('a', { phase: 'connected' });
    expect(report).toHaveBeenCalledTimes(3);
    status('a', { phase: 'ended' });
    expect(report).toHaveBeenLastCalledWith({ tabs: true, live: 1 });
    closeByX('a');
    expect(report).toHaveBeenCalledTimes(4);
  });

  it('withdraws its report when it unmounts, as a client-side navigation out of swoop unmounts it', () => {
    const { unmount } = atMenu();
    openFromMenu('a');
    report.mockClear();
    unmount();
    expect(report.mock.calls).toEqual([[{ tabs: false, live: 0 }]]);
  });

  it('asks by name for one live session', () => {
    mockPathname = '/swoop';
    render(tree(<><SwoopMenuRoute /><CloseWindow /></>));
    openFromMenu('a');
    fireEvent.click(screen.getByRole('button', { name: 'close window' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('leave a and close the window?');
    expect(closeConfirmed).not.toHaveBeenCalled();
  });

  it('asks with a count for several, leaving out the ended ones', () => {
    mockPathname = '/swoop';
    render(tree(<><SwoopMenuRoute /><CloseWindow /></>));
    openFromMenu('a');
    openFromMenu('b');
    openFromMenu('c');
    status('c', { phase: 'ended' });
    fireEvent.click(screen.getByRole('button', { name: 'close window' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('leave 2 sessions and close the window?');
  });

  it('closes at once with no live session', () => {
    mockPathname = '/swoop';
    render(tree(<><SwoopMenuRoute /><CloseWindow /></>));
    fireEvent.click(screen.getByRole('button', { name: 'close window' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(closeConfirmed).toHaveBeenCalledWith();
  });

  it("asks when the app holds a close for the page, and cancel reports the page's state again", () => {
    atMenu();
    openFromMenu('a');
    act(() => {
      window.dispatchEvent(new Event(VIEWER_CLOSE_REQUEST_EVENT));
    });
    expect(screen.getByRole('dialog')).toHaveTextContent('leave a and close the window?');
    report.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(report.mock.calls).toEqual([[{ tabs: true, live: 1 }]]);
    expect(closeConfirmed).not.toHaveBeenCalled();
    expect(mockLog).toEqual([]);
  });

  it('leave reports nothing live and closes', () => {
    atMenu();
    openFromMenu('a');
    act(() => {
      window.dispatchEvent(new Event(VIEWER_CLOSE_REQUEST_EVENT));
    });
    fireEvent.click(screen.getByTestId('window-close-confirm'));
    expect(closeConfirmed).toHaveBeenCalledTimes(1);
    expect(closeConfirmed).toHaveBeenCalledWith();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('putting the tabs in another order', () => {
  it('moves the tab and keeps the order for a reload, without moving a view, its picture or the focus', () => {
    atMenu();
    openFromMenu('a');
    openFromMenu('b');
    openFromMenu('c');
    select('a');
    // a video taken out of the page and put back stops, so no view may move
    const moves = new MutationObserver(() => undefined);
    moves.observe(box('a').parentElement!, { childList: true });
    const button = () => within(tab('a')).getAllByRole('button')[0];
    button().focus();
    fireEvent.keyDown(button(), { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(button(), { key: 'ArrowRight', shiftKey: true });

    expect(tabKeys()).toEqual(['s/b', 's/c', 's/a']);
    expect(stored().map((entry: { machineId: string }) => entry.machineId)).toEqual(['b', 'c', 'a']);
    expect(moves.takeRecords()).toEqual([]);
    expect(frontMachine()).toBe('s/a');
    expect(button()).toHaveFocus();
    expect(mockLog).toEqual([]);
  });
});

describe('in a browser', () => {
  it('renders its children and nothing else, and reports nothing', () => {
    mockPathname = '/swoop';
    render(tree(<p>the picker</p>, null));
    expect(screen.getByText('the picker')).toBeInTheDocument();
    expect(screen.queryByTestId('main-menu')).toBeNull();
    expect(mockPicker).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(held).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new CustomEvent(VIEWER_OPEN_SESSION_EVENT, { detail: '/swoop/s/a' }));
    });
    expect(boxes()).toEqual([]);
    expect(sessionStorage.getItem(STORE)).toBeNull();
  });
});
