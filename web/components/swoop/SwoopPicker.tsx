'use client';

/**
 * the swoop picker (`/swoop`): a site's machines, and whether each one can be
 * watched from here. it is owlette swoop's home — the app opens on it — and a
 * plain page in a browser, beside the dashboard's machine menu.
 *
 * the site is picked in the top bar, in its middle, and the machines are cards
 * of one size, grouped in the middle of the page under it. a card says what
 * someone about to connect wants to know: the machine's system, its displays,
 * who is in its session, and why it won't open when it can't.
 *
 * a click on a card opens the machine in control, or to watch for someone who
 * may only watch. the other ways in are a menu, on the "…" in the card's corner
 * and on a right-click: watch only, one of its displays, and, in a browser,
 * owlette swoop signed in as this browser is.
 *
 * in a browser a card opens exactly what the dashboard's swoop entry opens: the
 * viewer in a tab of its own. inside the app it is the main menu under the
 * session tabs: a card hands its machine to the tabs host (`onOpen`), and the
 * menu's new window or shift+enter opens it in a swoop window of its own.
 */

import { useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import Link from 'next/link';
import { AppWindow, ArrowLeft, Ellipsis, Eye, Loader2, Monitor, MousePointer2 } from 'lucide-react';
import OsLabel from '@/components/OsLabel';
import { SitePicker } from '@/components/SitePicker';
import { MENU_SURFACE } from '@/components/SiteSwitcherList';
import { SwoopLockup, SwoopLogo } from '@/components/swoop/SwoopLockup';
import { BAR_BOX } from '@/components/swoop/SwoopToolbar';
import { SwoopVersionTooltip } from '@/components/swoop/SwoopVersionTooltip';
import { useAuth } from '@/contexts/AuthContext';
import { useMachines, useSites, type Machine } from '@/hooks/useFirestore';
import { useMachineDisplays } from '@/hooks/useMachineDisplays';
import { useSwoopSettings } from '@/hooks/useSwoopSettings';
import { LoadingWord } from '@/components/LoadingWord';
import { ServerAnsweringBanner } from '@/components/ServerAnsweringBanner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { SwoopWindowControls, TRAFFIC_LIGHTS_INSET_PX, dragRegion } from '@/components/swoop/SwoopWindowControls';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { SWOOP_SETTINGS_PATH } from '@/lib/siteSettingsPath';
import { openInViewerApp } from '@/lib/swoop/openViewerApp';
import {
  FIRST_DISPLAY_PARAM,
  VIEW_PARAM,
  canPickDisplay,
  displayMode,
  encodeFirstDisplay,
  type FirstDisplay,
} from '@/lib/swoop/pickerDisplays';
import { pickerColumns } from '@/lib/swoop/pickerLayout';
import { tabKey } from '@/lib/swoop/tabs';
import { isThisMachine, subscribeThisMachine } from '@/lib/swoop/thisMachine';
import { viewerLabel } from '@/lib/swoop/viewerName';
import type { SwoopMode } from '@/lib/swoopMode';
import { cn } from '@/lib/utils';

// past this many machines the page grows a filter, as the metrics panel's machine switcher does.
const FILTER_MIN = 8;
// a card's second row has room for two people beside the system; the rest are a count.
const SHOWN_PEOPLE = 2;

// a top bar in three parts whose ends take equal shares, so the site in the middle is in the
// middle of the window whatever sits at either end.
const BAR = 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center';
// the site's trigger in a bar: never so wide that an end loses its room
const BAR_SITE = 'max-w-[min(20rem,36vw)]';
// under the session tabs the bar is the session bar's box, so it holds still and keeps its tone
// when a tab and the main menu swap
const SESSION_BAR = cn(BAR_BOX, 'h-12 shrink-0');

// a card is 20rem by 7rem and the gap between two 1rem; the page pads 1rem a side.
// `--fit-n` is the cards to a row where n fit side by side (`pickerColumns`), and each
// breakpoint is where one more does.
const FITS = [1, 2, 3, 4, 5, 6] as const;
const GROUP =
  '[--cols:var(--fit-1)] min-[44rem]:[--cols:var(--fit-2)] min-[65rem]:[--cols:var(--fit-3)] min-[86rem]:[--cols:var(--fit-4)] min-[107rem]:[--cols:var(--fit-5)] min-[128rem]:[--cols:var(--fit-6)]';
const GROUP_WIDTH = 'calc(var(--cols) * 20rem + (var(--cols) - 1) * 1rem)';

/** what a card asks of the session it opens: a display to start on, or to watch without control */
interface OpenAsk {
  display?: FirstDisplay;
  view?: boolean;
}

type CardState = 'ready' | 'offline' | 'asleep' | 'incapable' | 'site-off' | 'excluded' | 'no-swoop' | 'this-machine';

/** what a card asks the tabs host to open */
export interface SwoopOpenAsk {
  siteId: string;
  machineId: string;
  control: boolean;
  firstDisplay?: FirstDisplay;
}

export function SwoopPicker({
  lead,
  openKeys,
  menuInBar = true,
  onOpen,
}: {
  /** the session tabs, at the start of the top bar; the app only */
  lead?: React.ReactNode;
  /** `tabKey`s of the machines that have a session tab */
  openKeys?: ReadonlySet<string>;
  /** with `lead`: false moves the site picker and the filter into the page, under the bar */
  menuInBar?: boolean;
  /** the tabs host's open; without it a card opens a window of its own */
  onOpen?: (ask: SwoopOpenAsk) => void;
} = {}) {
  const { user, loading, isSuperadmin, isSiteAdmin, machineScope, swoopMode, userSites, lastSiteId, updateLastSite } = useAuth();
  const { sites, loading: sitesLoading } = useSites(user?.uid, userSites, isSuperadmin);
  // the dashboard's restore, so both open on the same site: the saved site from
  // firestore or this browser, else the first — derived rather than set from an
  // effect, and only once `useSites` has settled. a pick made here wins after that.
  const [chosenSiteId, setChosenSiteId] = useState<string | null>(null);
  const savedSiteId = useMemo(() => {
    if (sitesLoading || sites.length === 0) return '';
    const savedSite = lastSiteId || localStorage.getItem('owlette_current_site');
    return savedSite && sites.some((s) => s.id === savedSite) ? savedSite : sites[0].id;
  }, [sites, sitesLoading, lastSiteId]);
  const siteId = chosenSiteId && sites.some((s) => s.id === chosenSiteId) ? chosenSiteId : savedSiteId;
  const [filter, setFilter] = useState('');
  const { machines, loading: machinesLoading } = useMachines(siteId, machineScope(siteId));
  const { settings: swoop, loading: swoopLoading } = useSwoopSettings(siteId);
  // the app's home has no dashboard to go back to, and its top bar is the window's title bar.
  const platform = useViewerAppPlatform();
  const inApp = platform !== null;
  // without the tabs the site picker and the filter are always the bar's
  const inBar = !lead || menuInBar;

  const handleSiteChange = (next: string) => {
    setChosenSiteId(next);
    setFilter('');
    updateLastSite(next);
  };

  const sorted = useMemo(
    () => [...machines].sort((a, b) =>
      Number(b.online) - Number(a.online)
      || a.machineId.localeCompare(b.machineId, undefined, { sensitivity: 'base' }),
    ),
    [machines],
  );
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? sorted.filter((m) => m.machineId.toLowerCase().includes(q)) : sorted;
  }, [sorted, filter]);

  // with a display, the session opens on it (`lib/swoop/displays.ts`); with view, it only watches
  const sessionPath = (machineId: string, ask: OpenAsk = {}) => {
    const query = new URLSearchParams();
    if (ask.display) query.set(FIRST_DISPLAY_PARAM, encodeFirstDisplay(ask.display));
    if (ask.view) query.set(VIEW_PARAM, '1');
    const asked = query.toString();
    return `/swoop/${encodeURIComponent(siteId)}/${encodeURIComponent(machineId)}${asked && `?${asked}`}`;
  };

  // identical to the dashboard's openSwoop: its own window, no token in the url.
  const openSwoopWindow = (machineId: string, ask?: OpenAsk) => {
    window.open(sessionPath(machineId, ask), '_blank', 'noopener');
  };

  const openCard = (machineId: string, ask: OpenAsk = {}) => {
    if (onOpen) onOpen({ siteId, machineId, control: !ask.view, firstDisplay: ask.display });
    else openSwoopWindow(machineId, ask);
  };

  const openInApp = (machineId: string) => openInViewerApp(siteId, machineId);

  // the loading word says it while the server isn't answering, so the strip waits for it to go
  const waiting =
    loading || (!!user && (sitesLoading || (sites.length > 0 && (machinesLoading || swoopLoading))));

  let body: React.ReactNode;
  if (waiting) {
    body = <Notice busy><LoadingWord /></Notice>;
  } else if (!user) {
    body = null;
  } else if (sites.length === 0) {
    body = <Notice>you&apos;re not a member of any site yet</Notice>;
  } else if (machines.length === 0) {
    body = <Notice>no machines in this site yet</Notice>;
  } else if (filtered.length === 0) {
    body = <Notice>no machines match</Notice>;
  } else {
    const canEnable = isSiteAdmin(siteId);
    const mode = swoopMode(siteId, swoop.membersMayWatch);
    const fits = Object.fromEntries(FITS.map((fit) => [`--fit-${fit}`, pickerColumns(filtered.length, fit)]));
    body = (
      // auto margins, not centring: a group taller than the page starts at its top and scrolls
      <ul
        data-testid="swoop-picker-grid"
        className={cn('m-auto flex w-full flex-wrap justify-center gap-4', GROUP)}
        style={{ ...fits, maxWidth: GROUP_WIDTH } as CSSProperties}
      >
        {filtered.map((machine) => (
          <PickerCard
            key={machine.machineId}
            siteId={siteId}
            machine={machine}
            currentUid={user?.uid}
            siteSwoopOn={swoop.enabled}
            excluded={swoop.excludedMachineIds.includes(machine.machineId)}
            mode={mode}
            canEnable={canEnable}
            inTab={openKeys?.has(tabKey(siteId, machine.machineId)) ?? false}
            onOpen={openCard}
            onOpenInApp={inApp ? undefined : openInApp}
            onOpenNewWindow={inApp ? openSwoopWindow : undefined}
          />
        ))}
      </ul>
    );
  }

  const site = sites.length > 0 && (
    <SitePicker
      data-testid="swoop-picker-site"
      sites={sites}
      value={siteId}
      onChange={handleSiteChange}
      align="center"
      className={BAR_SITE}
    />
  );
  // at the bar's far end, where it never moves: a group that shrinks as it is filtered re-centres
  const filterField = (className: string) =>
    machines.length > FILTER_MIN && (
      <Input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="filter machines…"
        aria-label="filter machines"
        className={cn('h-9 min-w-0', className)}
      />
    );
  const menu = (
    <>
      {site}
      {filterField('w-44')}
    </>
  );
  // the tabs take the room that is left, so they shrink before the site picker does
  const leadParts = (
    <>
      <div className="flex min-w-0 flex-1 items-center">{lead}</div>
      {inBar && <div className="flex shrink-0 items-center gap-2">{menu}</div>}
    </>
  );

  return (
    <div data-testid="swoop-picker" className="flex min-h-screen flex-col bg-background">
      {lead && platform === 'mac' ? (
        <div {...dragRegion} data-testid="swoop-picker-top" className={cn(SESSION_BAR, 'sticky top-0 z-30')}>
          <span aria-hidden className="-ml-3 shrink-0 self-stretch" style={{ width: TRAFFIC_LIGHTS_INSET_PX }} />
          {leadParts}
        </div>
      ) : lead ? (
        <header {...dragRegion} className="sticky top-0 z-30">
          <div data-testid="swoop-picker-header-row" className={SESSION_BAR}>
            {leadParts}
            <SwoopWindowControls className="-my-2 -mr-3 self-stretch" />
          </div>
        </header>
      ) : platform === 'mac' ? (
        // the menu bar already names the app, so a mac window has no header: the site's bar is
        // its top bar, under the traffic lights, and the surface that drags the window. it
        // wears the page's tone, not the session bar's: a bar of card colour would be a header
        <div
          {...dragRegion}
          data-testid="swoop-picker-top"
          className={cn(BAR, 'sticky top-0 z-30 h-12 shrink-0 bg-background')}
        >
          <span aria-hidden style={{ width: TRAFFIC_LIGHTS_INSET_PX }} />
          <div>{site}</div>
          <div className="flex min-w-0 justify-end pl-3 pr-4">{filterField('w-44')}</div>
        </div>
      ) : (
        <header
          {...(inApp ? dragRegion : {})}
          // a title bar stays put while a long list scrolls
          // in the app the header wears the session bar's tone, so moving between the two is a
          // change of content, not a jump of colour
          className={cn('bg-background shadow-[inset_0_-1px_0_0_var(--border)]', inApp && 'sticky top-0 z-30 bg-card')}
        >
          {/* a title bar keeps its mark in the corner, like the desktop app's; a web page keeps
              its bar to the page's width, and under md the site and the filter take rows of their own */}
          <div
            data-testid="swoop-picker-header-row"
            className={cn(
              BAR,
              'gap-x-3',
              inApp ? 'h-12' : 'mx-auto max-w-6xl px-4 max-md:grid-cols-[minmax(0,1fr)_auto]',
            )}
          >
            <SwoopVersionTooltip>
              {/* the padding is the mark's, not the bar's: the bar's two ends must stay equal */}
              <div data-testid="swoop-picker-mark" className={cn('flex h-12 min-w-0 items-center gap-1.5 justify-self-start', inApp && 'pl-4')}>
                <SwoopLogo size={24} className="translate-y-[1px]" />
                <SwoopLockup className="translate-y-[1px]" />
              </div>
            </SwoopVersionTooltip>
            <div className={cn('min-w-0', !inApp && 'max-md:col-span-2 max-md:row-start-2 max-md:pb-3')}>{site}</div>
            {inApp ? (
              <div className="flex h-full min-w-0 items-center justify-end gap-3">
                {filterField('w-44')}
                <SwoopWindowControls className="h-full" />
              </div>
            ) : (
              <div className="flex min-w-0 items-center justify-end gap-3 max-md:contents">
                {filterField('w-44 max-md:col-span-2 max-md:row-start-3 max-md:mb-3 max-md:w-full')}
                <Button asChild variant="ghost" size="sm" className="max-md:col-start-2 max-md:row-start-1 max-md:justify-self-end">
                  <Link href="/dashboard" data-testid="swoop-picker-dashboard-link">
                    <ArrowLeft />
                    dashboard
                  </Link>
                </Button>
              </div>
            )}
          </div>
        </header>
      )}
      {!waiting && <ServerAnsweringBanner />}

      <main
        className={cn(
          'flex w-full flex-1 flex-col p-4 md:py-6',
          // coming back from a session, the group fades in rather than snapping
          inApp && 'motion-safe:animate-in fade-in-0 duration-300',
        )}
      >
        {!inBar && <div className="mb-4 flex shrink-0 justify-center gap-2">{menu}</div>}
        {body}
      </main>
    </div>
  );
}

/** centred in the space under the top bar, in the stage's "connecting" dress: a spinner over one line. */
function Notice({ children, busy = false }: { children: React.ReactNode; busy?: boolean }) {
  return (
    <p
      role={busy ? 'status' : undefined}
      className="flex flex-1 flex-col items-center justify-center gap-3 py-8 text-center text-base text-muted-foreground"
    >
      {busy && <Loader2 className="size-6 animate-spin" aria-hidden />}
      {children}
    </p>
  );
}

interface SeatedPerson {
  uid: string;
  /** first name and last initial, or "viewer". */
  short: string;
  /** the full name, or "viewer". */
  full: string;
  ctl: boolean;
  you: boolean;
}

/**
 * the people in a machine's session, from the seats the server mirrors onto
 * the machine (`syncMachineSwoopViewers`): a page cannot read a session. in the
 * mirror's order, and a person's several tabs are one person, in control if
 * any of them is.
 */
function seatedPeople(seats: NonNullable<Machine['swoopSeats']>, currentUid: string | undefined): SeatedPerson[] {
  const people = new Map<string, SeatedPerson>();
  for (const seat of seats) {
    const known = people.get(seat.uid);
    if (known) {
      if (seat.ctl) known.ctl = true;
      continue;
    }
    people.set(seat.uid, {
      uid: seat.uid,
      ...viewerLabel({ displayName: seat.displayName, email: null }),
      ctl: seat.ctl,
      you: seat.uid === currentUid,
    });
  }
  return [...people.values()];
}

/** why a machine's card cannot be opened, or that it can; the first thing in the way wins. */
function cardState(
  machine: Machine,
  { siteSwoopOn, excluded, mode, onThisMachine }: { siteSwoopOn: boolean; excluded: boolean; mode: SwoopMode; onThisMachine: boolean },
): CardState {
  if (!machine.online) return machine.asleep ? 'asleep' : 'offline';
  if (machine.capabilities?.swoop !== 1) return 'incapable';
  if (!siteSwoopOn) return 'site-off';
  if (excluded) return 'excluded';
  if (mode === 'none') return 'no-swoop';
  return onThisMachine ? 'this-machine' : 'ready';
}

function PickerCard({
  siteId,
  machine,
  currentUid,
  siteSwoopOn,
  excluded,
  mode,
  canEnable,
  inTab,
  onOpen,
  onOpenInApp,
  onOpenNewWindow,
}: {
  siteId: string;
  machine: Machine;
  /** the signed-in account, whose seats are marked "(you)" */
  currentUid?: string;
  siteSwoopOn: boolean;
  /** the site's swoop settings leave this machine out */
  excluded: boolean;
  /** this person's swoop mode on the site: whether a ready card opens in control or to watch */
  mode: SwoopMode;
  /** an owner or admin of the site, who can turn swoop on for it */
  canEnable: boolean;
  /** the machine has a session tab in this window */
  inTab: boolean;
  onOpen: (machineId: string, ask?: OpenAsk) => void;
  /** a browser's way into owlette swoop; inside the app the card itself opens the session */
  onOpenInApp?: (machineId: string) => void;
  /** inside the app, the session in a swoop window of its own instead of this one */
  onOpenNewWindow?: (machineId: string) => void;
}) {
  const { machineId, online } = machine;
  // what opened the menu, which gets the focus back when it closes
  const openerRef = useRef<HTMLButtonElement | null>(null);
  // where the menu hangs: under its button, ending at the button's end so it stays over its own
  // card, or starting where the right-click was. kept once it closes, so it fades out in place
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; align: 'start' | 'end' }>({ x: 0, y: 0, align: 'start' });
  const [menuOpen, setMenuOpen] = useState(false);
  // the machine this browser runs on, once its streamer has said so
  const onThisMachine = useSyncExternalStore(
    subscribeThisMachine,
    () => isThisMachine(siteId, machineId),
    () => false,
  );
  const displays = useMachineDisplays(siteId, machineId);
  const capable = machine.capabilities?.swoop === 1;
  const state = cardState(machine, { siteSwoopOn, excluded, mode, onThisMachine });
  const ready = state === 'ready';
  const control = mode === 'control';
  // as on the machine menu: a stale mirror never names anyone on a machine that cannot stream.
  const seats = online && capable ? (machine.swoopSeats ?? []) : [];
  const people = seatedPeople(seats, currentUid);
  const everyone = people.map((person) => `${person.full}${person.you ? ' (you)' : ''}`).join(', ');
  const lineId = `swoop-picker-line-${machineId}`;
  const openNewWindow = ready ? onOpenNewWindow : undefined;
  // a card that stops being ready drops its menu, so the menu cannot come back on its own
  if (!ready && menuOpen) setMenuOpen(false);
  // one display is written out, more are a count: their list is in the menu
  const shown = displays?.length
    ? displays.length === 1 ? displayMode(displays[0]) : `${displays.length} displays`
    : displays ? 'no monitor reported' : null;
  const listed = displays && displays.length > 1 ? displays : [];
  const unpickable = control && listed.some((display) => !canPickDisplay(display, listed));
  // a ready machine with a tab says so in place of its displays: a click brings the tab to front
  const tabbed = ready && inTab;
  const hasLine = !ready || tabbed || !control || shown !== null;

  return (
    // the card is a frame, not the button: the button fills it, and its last line and the
    // menu's button in its corner lie over it as siblings, so no button sits inside another.
    // every card is one size, so its rows sit at fixed heights.
    // focus shows as the app-wide outline, as on the dashboard's cards. the frame takes the
    // hover, so the card stays lit under the pointer on its menu's button and while the menu is open.
    <li
      className={cn(
        'relative h-28 w-[min(20rem,100%)] rounded-xl border border-border bg-card',
        ready && 'transition-colors hover:bg-accent has-[[aria-expanded=true]]:bg-accent',
      )}
    >
      <button
        type="button"
        data-testid={`swoop-picker-machine-${machineId}`}
        disabled={!ready}
        aria-describedby={hasLine ? lineId : undefined}
        onClick={() => onOpen(machineId)}
        onContextMenu={
          ready
            ? (e) => {
                e.preventDefault();
                openerRef.current = e.currentTarget;
                setMenuAt({ x: e.clientX, y: e.clientY, align: 'start' });
                setMenuOpen(true);
              }
            : undefined
        }
        onKeyDown={
          openNewWindow
            ? (e) => {
                if (e.key !== 'Enter' || !e.shiftKey) return;
                // enter would also click the card, which opens it here
                e.preventDefault();
                openNewWindow(machineId);
              }
            : undefined
        }
        className={cn(
          'flex h-full w-full min-w-0 flex-col gap-0.5 rounded-[inherit] px-4 pt-3.5 text-left',
          ready ? 'cursor-pointer' : 'cursor-not-allowed',
        )}
      >
        <span className={cn('flex h-6 w-full min-w-0 items-center gap-2', ready && 'pr-8')}>
          <span
            aria-hidden
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              online ? 'bg-success' : state === 'asleep' ? 'bg-info-solid' : 'bg-muted-foreground/40',
            )}
          />
          <span title={machineId} className={cn('min-w-0 flex-1 truncate text-base font-medium', ready ? 'text-foreground' : 'text-muted-foreground')}>
            {machineId}
          </span>
        </span>
        <span className="flex h-5 w-full min-w-0 items-center gap-2 pl-4 text-xs text-muted-foreground">
          {machine.osVersion ? (
            <OsLabel osVersion={machine.osVersion} className="min-w-0 flex-1" testId={`swoop-picker-os-${machineId}`} />
          ) : (
            <span className="shrink-0">{machine.osFamily ?? 'windows'}</span>
          )}
          {people.length > 0 && (
            // beside the system, where the row has room and the name above keeps its own.
            // the names are drawn short; a screen reader hears the sentence at the end instead
            <span title={everyone} className="ml-auto flex min-w-0 max-w-[65%] shrink-0 items-center justify-end gap-2">
              {people.slice(0, SHOWN_PEOPLE).map((person) => {
                const Icon = person.ctl ? MousePointer2 : Eye;
                return (
                  <span key={person.uid} aria-hidden className="flex min-w-0 items-center gap-1">
                    <Icon aria-hidden className="size-3 shrink-0" />
                    <span className="truncate">
                      {person.short}
                      {person.you && ' (you)'}
                    </span>
                  </span>
                );
              })}
              {people.length > SHOWN_PEOPLE && (
                <span aria-hidden className="shrink-0 tabular-nums">
                  +{people.length - SHOWN_PEOPLE}
                </span>
              )}
              <span className="sr-only">{`${people.length} in the session: ${everyone}`}</span>
            </span>
          )}
        </span>
      </button>
      {/* the card's last line and the button's description: its displays, with "view only" for
          someone who may only watch, or why it won't open. only its link takes the pointer, so a
          press beside it still opens the card */}
      {hasLine && (
        <p
          id={lineId}
          data-testid={`swoop-picker-${ready ? 'displays' : 'reason'}-${machineId}`}
          className={cn(
            'pointer-events-none absolute inset-x-4 top-[3.875rem] line-clamp-2 pl-4 text-xs tabular-nums [&_a]:pointer-events-auto',
            tabbed ? 'text-primary' : 'text-muted-foreground',
          )}
        >
          {tabbed ? (
            'open in a tab'
          ) : ready ? (
            <span className="flex items-center gap-1.5">
              {!control && (
                <>
                  <Eye aria-hidden className="size-3 shrink-0" />
                  view only
                </>
              )}
              {!control && shown && <span aria-hidden>·</span>}
              {shown}
            </span>
          ) : (
            <Reason state={state} canEnable={canEnable} />
          )}
        </p>
      )}
      {ready && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`more ways to open ${machineId}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid={`swoop-picker-more-${machineId}`}
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              openerRef.current = e.currentTarget;
              setMenuAt({ x: box.right, y: box.bottom + 4, align: 'end' });
              setMenuOpen(true);
            }}
            className="absolute right-1.5 top-1.5 text-muted-foreground aria-expanded:text-foreground"
          >
            <Ellipsis aria-hidden />
          </Button>
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            {/* the menu hangs from a point, not from a button: a right-click opens it too */}
            <DropdownMenuTrigger asChild>
              <span
                aria-hidden
                className="pointer-events-none fixed size-0"
                style={{ left: menuAt.x, top: menuAt.y }}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align={menuAt.align}
              sideOffset={0}
              collisionPadding={12}
              data-testid={`swoop-picker-menu-${machineId}`}
              className={cn(MENU_SURFACE, 'min-w-56 max-w-[calc(100vw-1.5rem)]')}
              // back to what opened it, not to the empty anchor
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                openerRef.current?.focus();
              }}
            >
              {control && (
                <DropdownMenuItem onSelect={() => onOpen(machineId)} className="cursor-pointer">
                  <MousePointer2 />
                  control
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                // someone who may control asks to watch; someone who may only watch gets that anyway
                onSelect={() => onOpen(machineId, control ? { view: true } : undefined)}
                className="cursor-pointer"
              >
                <Eye />
                view
              </DropdownMenuItem>
              {openNewWindow && (
                <DropdownMenuItem
                  data-testid={`swoop-picker-new-window-${machineId}`}
                  onSelect={() => openNewWindow(machineId)}
                  className="cursor-pointer"
                >
                  <AppWindow />
                  new window
                </DropdownMenuItem>
              )}
              {onOpenInApp && (
                <DropdownMenuItem
                  data-testid={`swoop-picker-app-${machineId}`}
                  onSelect={() => onOpenInApp(machineId)}
                  className="cursor-pointer"
                >
                  <AppWindow />
                  open in owlette swoop
                </DropdownMenuItem>
              )}
              {listed.length > 0 && <DropdownMenuSeparator />}
              {listed.map((display, i) => {
                const row = (
                  <>
                    <Monitor />
                    display {i + 1}
                    <span className="ml-auto pl-4 text-xs text-muted-foreground tabular-nums">{displayMode(display)}</span>
                  </>
                );
                // someone who may only watch cannot move the picture: rows, not dimmed menu items
                return control ? (
                  <DropdownMenuItem
                    key={i}
                    disabled={!canPickDisplay(display, listed)}
                    onSelect={() => onOpen(machineId, { display })}
                    className="cursor-pointer"
                  >
                    {row}
                  </DropdownMenuItem>
                ) : (
                  <div key={i} className="flex items-center gap-2 px-2 py-1.5 text-sm [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
                    {row}
                  </div>
                );
              })}
              {(unpickable || (control && listed.length > 0 && people.length > 0)) && (
                <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
                  {unpickable
                    ? "displays that look the same can't be told apart from here. open the machine, then pick one from its display menu."
                    : 'switching moves the picture for everyone watching.'}
                </p>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </li>
  );
}

function Reason({ state, canEnable }: { state: CardState; canEnable: boolean }) {
  switch (state) {
    case 'offline':
      return <>offline</>;
    case 'asleep':
      return <>asleep</>;
    case 'incapable':
      return <>agent can&apos;t stream yet</>;
    case 'this-machine':
      return <>you&apos;re on this machine</>;
    case 'excluded':
      return <>swoop is off for this machine</>;
    case 'no-swoop':
      return <>your access to this site doesn&apos;t include swoop</>;
    case 'site-off':
      return (
        <>
          swoop is off for this site ·{' '}
          {canEnable ? (
            <Link href={SWOOP_SETTINGS_PATH} className="hl-link text-accent-cyan">
              open swoop settings
            </Link>
          ) : (
            'ask a site owner or admin to turn it on'
          )}
        </>
      );
    default:
      return null;
  }
}
