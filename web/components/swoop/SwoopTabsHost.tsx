'use client';

/**
 * the session tabs of an owlette swoop window, mounted by the swoop layout. in
 * the app it holds the window's sessions as tabs and which one is in front, and
 * draws them in one layer over the route's own page: a `SwoopSessionView` per
 * tab, all mounted, only the one in front shown, and the main menu while no tab
 * is. in a browser it renders its children and nothing else.
 *
 * nothing here navigates. opening, switching and closing tabs are state, and
 * the address is written after each change with `history.replaceState`, so it
 * always names what is in front: a next.js navigation would fetch the page from
 * the server on every switch, and after a deploy would reload the window and
 * end every session in it (dev/active/swoop-session-tabs, decision 3).
 *
 * the routes hand over through two markers, `SwoopTabRoute` on a session page
 * and `SwoopMenuRoute` on `/swoop`, which act on a hard load and on a real
 * navigation and never on the tabs host's own address writes. the tabs host
 * draws its layer only while one is mounted, so a page with neither (verify)
 * is left as it is. it reads the address once, for its first render, so what
 * a marker is about to open is already in the server's html (decision 5).
 */

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { SwoopPicker } from '@/components/swoop/SwoopPicker';
import { SwoopSessionView, type SwoopSessionViewHandle } from '@/components/swoop/SwoopSessionView';
import { SwoopTabStrip } from '@/components/swoop/SwoopTabStrip';
import { SwoopLeaveDialog, SwoopWindowCloseContext } from '@/components/swoop/SwoopWindowControls';
import { useSwoopBarFold, type SwoopBarFold } from '@/hooks/useSwoopBarFold';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { currentBarPosition, setBarHeld, subscribeBarPosition, type SwoopBarPosition } from '@/lib/swoop/barPosition';
import { sessionAsk, type FirstDisplay } from '@/lib/swoop/pickerDisplays';
import type { ViewerAppPlatform } from '@/lib/swoop/viewerApp';
import {
  closeTab,
  moveTab,
  openTab,
  readStoredTabs,
  restoreTabs,
  tabBeside,
  tabFromPath,
  tabKey,
  tabPath,
  writeStoredTabs,
  type SwoopTab,
  type SwoopTabStatus,
} from '@/lib/swoop/tabs';
import {
  closeViewerWindowConfirmed,
  onViewerCloseRequest,
  onViewerOpenSession,
  reportViewerPageState,
} from '@/lib/swoop/viewerWindow';
import { cn } from '@/lib/utils';

const MENU_PATH = '/swoop';

const barOnTop = (): SwoopBarPosition => 'top';

type OpenAsk = Omit<SwoopTab, 'key'>;

interface TabsState {
  tabs: readonly SwoopTab[];
  /** the tab in front; null is the main menu. */
  front: string | null;
  statuses: Readonly<Record<string, SwoopTabStatus>>;
  /** the stored tabs have been read: nothing is written before. */
  restored: boolean;
}

type TabsAction =
  | { type: 'open'; ask: OpenAsk }
  | { type: 'front'; key: string | null }
  | { type: 'close'; key: string }
  | { type: 'move'; key: string; to: number }
  | { type: 'restore'; stored: readonly SwoopTab[] }
  | { type: 'status'; key: string; status: SwoopTabStatus };

const EMPTY: TabsState = { tabs: [], front: null, statuses: {}, restored: false };

const sameStatus = (a: SwoopTabStatus | undefined, b: SwoopTabStatus): boolean =>
  !!a && a.phase === b.phase && a.poor === b.poor && a.needsYou === b.needsYou;

function reduce(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case 'open': {
      const tabs = openTab(state.tabs, action.ask);
      const front = tabKey(action.ask.siteId, action.ask.machineId);
      return tabs === state.tabs && front === state.front ? state : { ...state, tabs, front };
    }
    case 'front':
      if (action.key === state.front || (action.key !== null && !state.tabs.some((tab) => tab.key === action.key))) return state;
      return { ...state, front: action.key };
    case 'close': {
      const statuses = Object.fromEntries(Object.entries(state.statuses).filter(([key]) => key !== action.key));
      return { ...state, ...closeTab(state.tabs, action.key, state.front), statuses };
    }
    case 'move': {
      const tabs = moveTab(state.tabs, action.key, action.to);
      return tabs === state.tabs ? state : { ...state, tabs };
    }
    case 'restore':
      return { ...state, tabs: restoreTabs(state.tabs, action.stored), restored: true };
    case 'status':
      if (!state.tabs.some((tab) => tab.key === action.key) || sameStatus(state.statuses[action.key], action.status)) return state;
      return { ...state, statuses: { ...state.statuses, [action.key]: action.status } };
  }
}

/** the tabs a close would end: every one whose session is not over, a tab with no status yet included. */
const liveTabs = ({ tabs, statuses }: Pick<TabsState, 'tabs' | 'statuses'>): SwoopTab[] => tabs.filter((tab) => statuses[tab.key]?.phase !== 'ended');

/**
 * what the address names, for the first render alone: the main menu at
 * `/swoop`, and at a session's address its tab, in the mode and on the display
 * the query asks for, read as the session page reads it, so its marker finds
 * the tab already open. null where no marker mounts.
 */
function firstState(pathname: string, query: Pick<URLSearchParams, 'getAll'>): TabsState | null {
  if (pathname === MENU_PATH) return EMPTY;
  const at = tabFromPath(pathname);
  if (!at) return null;
  const { control, firstDisplay } = sessionAsk((name) => query.getAll(name));
  const tabs = openTab([], { ...at, control, firstDisplay: firstDisplay ?? undefined });
  return { ...EMPTY, tabs, front: tabs[0].key };
}

/** the page's fullscreen and pointer lock belong to the tab in front, so they go before another comes. */
function leaveFullscreen(): void {
  if (document.pointerLockElement) document.exitPointerLock?.();
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
}

interface SwoopTabsRoutes {
  /** a marker is mounted; returns its unmount. */
  route(): () => void;
  open(ask: OpenAsk): void;
  menu(): void;
}

const RoutesContext = createContext<SwoopTabsRoutes | null>(null);
const StripContext = createContext<React.ReactNode>(null);

// every bar is handed this same element, so a view does not render again when only the
// strip changes (another tab's status, the tab in front): the slot alone does
function SwoopTabsLead() {
  return useContext(StripContext);
}
const LEAD = <SwoopTabsLead />;

/**
 * on a session page in the app: opens its tab, or finds the open one, and puts
 * it in front, once for the machine and mode it names. `firstDisplay` is read
 * as it acts: the page parses it afresh on every render.
 */
export function SwoopTabRoute({
  siteId,
  machineId,
  control,
  firstDisplay,
}: {
  siteId: string;
  machineId: string;
  control: boolean;
  firstDisplay?: FirstDisplay | null;
}) {
  const routes = useContext(RoutesContext);
  const asked = useEffectEvent(() => firstDisplay ?? undefined);
  useEffect(() => routes?.route(), [routes]);
  useEffect(() => {
    routes?.open({ siteId, machineId, control, firstDisplay: asked() });
  }, [routes, siteId, machineId, control]);
  return null;
}

/** on `/swoop` in the app: puts the main menu in front. */
export function SwoopMenuRoute() {
  const routes = useContext(RoutesContext);
  useEffect(() => routes?.route(), [routes]);
  useEffect(() => routes?.menu(), [routes]);
  return null;
}

export function SwoopTabsHost({ children }: { children: React.ReactNode }) {
  // the request's answer, the same on the server and in hydration: no page renders one body and then the other
  const platform = useViewerAppPlatform();
  if (!platform) return children;
  return <TabsHost platform={platform}>{children}</TabsHost>;
}

const SessionBox = memo(function SessionBox({
  tab,
  front,
  fold,
  onStatus,
  onClose,
  hold,
}: {
  tab: SwoopTab;
  front: boolean;
  fold: SwoopBarFold;
  onStatus: (key: string, status: SwoopTabStatus) => void;
  onClose: (key: string) => void;
  hold: (key: string, handle: SwoopSessionViewHandle | null) => void;
}) {
  const { key } = tab;
  const status = useCallback((next: SwoopTabStatus) => onStatus(key, next), [onStatus, key]);
  const close = useCallback(() => onClose(key), [onClose, key]);
  const handle = useCallback((next: SwoopSessionViewHandle | null) => hold(key, next), [hold, key]);
  return (
    // hidden, never `display: none`: the video keeps its size. the strip in its bar tells a hidden copy by this
    <div
      data-testid="session-view"
      data-key={key}
      data-front={String(front)}
      inert={!front}
      className={cn('absolute inset-0 overflow-hidden', !front && 'invisible')}
    >
      <SwoopSessionView
        ref={handle}
        siteId={tab.siteId}
        machineId={tab.machineId}
        control={tab.control}
        // never undefined, which would read a display off the address meant for another tab
        firstDisplay={tab.firstDisplay ?? null}
        active={front}
        lead={LEAD}
        fold={fold}
        onStatus={status}
        onClose={close}
      />
    </div>
  );
});

function TabsHost({ platform, children }: { platform: ViewerAppPlatform; children: React.ReactNode }) {
  // the tabs host's one read of the address, for the first render only: what a marker is about
  // to open is in the server's html, so a window never starts empty
  const pathname = usePathname();
  const query = useSearchParams();
  const [first] = useState(() => firstState(pathname, query));
  const [routed, setRouted] = useState(first !== null);
  const markers = useRef(0);
  const [state, dispatch] = useReducer(reduce, first ?? EMPTY);
  const { tabs, front, statuses, restored } = state;
  // the actions are stable, so a marker never acts twice; they read the state as it last rendered
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  });
  const handles = useRef(new Map<string, SwoopSessionViewHandle>());

  const route = useCallback(() => {
    markers.current += 1;
    setRouted(true);
    return () => {
      markers.current -= 1;
      if (markers.current === 0) setRouted(false);
    };
  }, []);
  const open = useCallback((ask: OpenAsk) => {
    if (latest.current.front !== tabKey(ask.siteId, ask.machineId)) leaveFullscreen();
    dispatch({ type: 'open', ask });
  }, []);
  const select = useCallback((key: string | null) => {
    if (latest.current.front !== key) leaveFullscreen();
    dispatch({ type: 'front', key });
  }, []);
  const menu = useCallback(() => select(null), [select]);
  // cmd+shift+[ and ] on a mac, ctrl elsewhere. on the window as the event goes down, so the
  // machine in front never gets it; with no other tab it is the machine's own shortcut
  const onTabShortcut = useEffectEvent((event: KeyboardEvent) => {
    const step = { BracketLeft: -1, BracketRight: 1 }[event.code] as 1 | -1 | undefined;
    const [held, other] = platform === 'mac' ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey];
    if (!step || !routed || !held || !event.shiftKey || other || event.altKey) return;
    const key = tabBeside(tabs, front, step);
    if (key === null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) select(key);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onTabShortcut(event);
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, []);
  // the ✕, a middle click and the bar's end session alike: the person's own end, so the server
  // hears `closed` and the session is not resumed, where an unmount alone would keep it
  const close = useCallback((key: string) => {
    if (latest.current.front === key) leaveFullscreen();
    handles.current.get(key)?.end();
    dispatch({ type: 'close', key });
  }, []);
  const move = useCallback((key: string, to: number) => dispatch({ type: 'move', key, to }), []);
  const report = useCallback((key: string, status: SwoopTabStatus) => dispatch({ type: 'status', key, status }), []);
  const hold = useCallback((key: string, handle: SwoopSessionViewHandle | null) => {
    if (handle) handles.current.set(key, handle);
    else handles.current.delete(key);
  }, []);
  const routes = useMemo(() => ({ route, open, menu }), [route, open, menu]);

  const stripTabs = useMemo(
    () => tabs.map((tab) => ({ key: tab.key, machineId: tab.machineId, status: statuses[tab.key] })),
    [tabs, statuses],
  );
  const strip = useMemo(
    () => <SwoopTabStrip tabs={stripTabs} front={front} onSelect={select} onClose={close} onMove={move} onMenu={menu} />,
    [stripTabs, front, select, close, move, menu],
  );
  // the views never follow the strip's order: react would move their elements, and a video
  // taken out of the page and put back stops
  const views = useMemo(() => [...tabs].sort((a, b) => (a.key < b.key ? -1 : 1)), [tabs]);
  const openKeys = useMemo(() => new Set(tabs.map((tab) => tab.key)), [tabs]);
  const position = useSyncExternalStore(subscribeBarPosition, currentBarPosition, barOnTop);
  const { fold, menuInBar } = useSwoopBarFold({ tabs: tabs.length, platform, position });

  // the main menu has no side layout. never while unrouted: the boot script's mark stands until
  // a session address has its tab
  const held = routed && front === null;
  const holding = useRef(false);
  useLayoutEffect(() => {
    if (holding.current === held) return;
    holding.current = held;
    setBarHeld(held);
  }, [held]);
  useLayoutEffect(
    () => () => {
      if (!holding.current) return;
      holding.current = false;
      setBarHeld(false);
    },
    [],
  );

  const frontTab = front === null ? null : tabs.find((tab) => tab.key === front);
  const address = frontTab ? tabPath(frontTab) : frontTab === null ? MENU_PATH : null;
  useEffect(() => {
    if (!routed || address === null) return;
    if (`${window.location.pathname}${window.location.search}` !== address) window.history.replaceState(null, '', address);
  }, [routed, address]);

  // a marker's tab is open by now (a child's effects run first): the stored tabs go before it in
  // the strip, and it stays in front. nothing is written before this read: under strict mode the
  // second read would otherwise find only the marker's tab
  useEffect(() => {
    dispatch({ type: 'restore', stored: readStoredTabs() });
  }, []);
  const live = useMemo(() => liveTabs({ tabs, statuses }), [tabs, statuses]);
  useEffect(() => {
    if (restored) writeStoredTabs(live);
  }, [restored, live]);

  const liveCount = live.length;
  useEffect(() => {
    void reportViewerPageState({ tabs: true, live: liveCount });
  }, [liveCount]);
  // a client-side navigation out of swoop unmounts this with no new document, and a new
  // document is all the app forgets a page's state on: left standing, the report would have
  // the app ask a page that no longer listens before a close, and hand it links as tabs
  useEffect(() => () => void reportViewerPageState({ tabs: false, live: 0 }), []);

  // the machines the question names, as they were when it was asked
  const [leaving, setLeaving] = useState<readonly string[]>([]);
  const askToClose = useCallback(() => {
    const machines = liveTabs(latest.current).map((tab) => tab.machineId);
    if (machines.length === 0) void closeViewerWindowConfirmed();
    else setLeaving(machines);
  }, []);
  const stay = useCallback(() => {
    setLeaving([]);
    void reportViewerPageState({ tabs: true, live: liveTabs(latest.current).length });
  }, []);
  const leave = useCallback(() => {
    setLeaving([]);
    void closeViewerWindowConfirmed();
  }, []);
  useEffect(() => onViewerCloseRequest(askToClose), [askToClose]);
  useEffect(
    () =>
      onViewerOpenSession((path) => {
        const at = tabFromPath(path);
        if (at) open({ ...at, control: true });
      }),
    [open],
  );

  return (
    <RoutesContext.Provider value={routes}>
      <SwoopWindowCloseContext.Provider value={askToClose}>
        <StripContext.Provider value={strip}>
          {children}
          {/* over the route's own box and under the dialogs' portal, which comes later in the body */}
          {routed && (
            <div className="fixed inset-0 overflow-hidden bg-background">
              {views.map((tab) => (
                <SessionBox
                  key={tab.key}
                  tab={tab}
                  front={tab.key === front}
                  fold={fold}
                  onStatus={report}
                  onClose={close}
                  hold={hold}
                />
              ))}
              {front === null && (
                <div data-testid="main-menu" className="absolute inset-0 overflow-y-auto">
                  <SwoopPicker lead={LEAD} menuInBar={menuInBar} onOpen={open} openKeys={openKeys} />
                </div>
              )}
            </div>
          )}
          <SwoopLeaveDialog machines={leaving} onCancel={stay} onLeave={leave} />
        </StripContext.Provider>
      </SwoopWindowCloseContext.Provider>
    </RoutesContext.Provider>
  );
}
