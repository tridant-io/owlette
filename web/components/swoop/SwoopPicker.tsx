'use client';

/**
 * the swoop picker (`/swoop`): a site's machines, and whether each one can be
 * watched from here. it is owlette swoop's home — the app opens on it — and a
 * plain page in a browser, beside the dashboard's machine menu.
 *
 * the site is picked in the top bar, in its middle, and the machines are cards
 * of one size, grouped in the middle of the page under it. a card says what
 * someone about to connect wants to know: the machine's system, its displays,
 * who is in its session, and whether this person would control or watch, or
 * why they can't.
 *
 * in a browser a card opens exactly what the dashboard's swoop entry opens: the
 * viewer in a tab of its own; a ready card also has a button in its corner that
 * opens the machine in owlette swoop, signed in as this browser is. inside the
 * app a card opens the session in this window, and a right-click or shift+enter
 * opens it in a new one, which the app turns into a swoop window.
 */

import { useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AppWindow, ArrowLeft, Eye, Loader2, Monitor, MousePointer2 } from 'lucide-react';
import OsLabel from '@/components/OsLabel';
import { SitePicker } from '@/components/SitePicker';
import { SwoopLockup, SwoopLogo } from '@/components/swoop/SwoopLockup';
import { SwoopPickerDisplays } from '@/components/swoop/SwoopPickerDisplays';
import { SwoopVersionTooltip } from '@/components/swoop/SwoopVersionTooltip';
import { useAuth } from '@/contexts/AuthContext';
import { useMachines, useSites, type Machine } from '@/hooks/useFirestore';
import { useMachineDisplays } from '@/hooks/useMachineDisplays';
import { useSwoopSettings } from '@/hooks/useSwoopSettings';
import { LoadingWord } from '@/components/LoadingWord';
import { ServerAnsweringBanner } from '@/components/ServerAnsweringBanner';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SwoopWindowControls, TRAFFIC_LIGHTS_INSET_PX, dragRegion } from '@/components/swoop/SwoopWindowControls';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { SWOOP_SETTINGS_PATH } from '@/lib/siteSettingsPath';
import { openInViewerApp } from '@/lib/swoop/openViewerApp';
import { FIRST_DISPLAY_PARAM, encodeFirstDisplay, type FirstDisplay } from '@/lib/swoop/pickerDisplays';
import { pickerColumns } from '@/lib/swoop/pickerLayout';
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

// a card is 20rem by 9.25rem and the gap between two 1rem; the page pads 1rem a side.
// `--fit-n` is the cards to a row where n fit side by side (`pickerColumns`), and each
// breakpoint is where one more does.
const FITS = [1, 2, 3, 4, 5, 6] as const;
const GROUP =
  '[--cols:var(--fit-1)] min-[44rem]:[--cols:var(--fit-2)] min-[65rem]:[--cols:var(--fit-3)] min-[86rem]:[--cols:var(--fit-4)] min-[107rem]:[--cols:var(--fit-5)] min-[128rem]:[--cols:var(--fit-6)]';
const GROUP_WIDTH = 'calc(var(--cols) * 20rem + (var(--cols) - 1) * 1rem)';

type CardState = 'ready' | 'offline' | 'asleep' | 'incapable' | 'site-off' | 'excluded' | 'no-swoop' | 'this-machine';

export function SwoopPicker() {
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
  const router = useRouter();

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

  // with a display, the session opens on it (`lib/swoop/displays.ts`)
  const sessionPath = (machineId: string, display?: FirstDisplay) =>
    `/swoop/${encodeURIComponent(siteId)}/${encodeURIComponent(machineId)}${
      display ? `?${FIRST_DISPLAY_PARAM}=${encodeFirstDisplay(display)}` : ''
    }`;

  // identical to the dashboard's openSwoop: its own window, no token in the url.
  const openSwoopWindow = (machineId: string, display?: FirstDisplay) => {
    window.open(sessionPath(machineId, display), '_blank', 'noopener');
  };

  // the app's window is the session's until it ends, then the picker's again.
  const openSwoopHere = (machineId: string, display?: FirstDisplay) => {
    router.push(sessionPath(machineId, display));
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
            onOpen={inApp ? openSwoopHere : openSwoopWindow}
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

  return (
    <div data-testid="swoop-picker" className="flex min-h-screen flex-col bg-background">
      {platform === 'mac' ? (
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
  onOpen: (machineId: string, display?: FirstDisplay) => void;
  /** a browser's way into owlette swoop; inside the app the card itself opens the session */
  onOpenInApp?: (machineId: string) => void;
  /** inside the app, the session in a swoop window of its own instead of this one */
  onOpenNewWindow?: (machineId: string) => void;
}) {
  const { machineId, online } = machine;
  const cardRef = useRef<HTMLButtonElement>(null);
  // where the right-click was, while its menu is open
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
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
  // as on the machine menu: a stale mirror never names anyone on a machine that cannot stream.
  const seats = online && capable ? (machine.swoopSeats ?? []) : [];
  const people = seatedPeople(seats, currentUid);
  const everyone = people.map((person) => `${person.full}${person.you ? ' (you)' : ''}`).join(', ');
  const statusId = `swoop-picker-reason-${machineId}`;
  const openNewWindow = ready ? onOpenNewWindow : undefined;
  // a card that stops being ready drops its menu, so the menu cannot come back on its own
  if (!openNewWindow && menuAt) setMenuAt(null);
  const ModeIcon = mode === 'control' ? MousePointer2 : Eye;

  return (
    // the card is a frame, not the button: the button fills it, and the displays, the last
    // line and the app button in its corner lie over it as siblings, so no button sits
    // inside another. every card is one size, so its rows sit at fixed heights.
    // focus shows as the app-wide outline, as on the dashboard's cards.
    <li className="relative h-[9.25rem] w-[min(20rem,100%)] rounded-xl border border-border bg-card">
      <button
        ref={cardRef}
        type="button"
        data-testid={`swoop-picker-machine-${machineId}`}
        disabled={!ready}
        aria-describedby={statusId}
        title={openNewWindow ? 'right-click or shift+enter for a new window' : undefined}
        onClick={() => onOpen(machineId)}
        onContextMenu={
          openNewWindow
            ? (e) => {
                e.preventDefault();
                setMenuAt({ x: e.clientX, y: e.clientY });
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
          'flex h-full w-full min-w-0 flex-col gap-0.5 rounded-[inherit] px-4 pt-3.5 text-left transition-colors',
          ready ? 'cursor-pointer hover:bg-accent' : 'cursor-not-allowed',
        )}
      >
        <span className={cn('flex h-6 w-full min-w-0 items-center gap-2', ready && onOpenInApp && 'pr-8')}>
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
      <SwoopPickerDisplays
        machineId={machineId}
        displays={displays}
        onPick={ready && mode === 'control' ? (display) => onOpen(machineId, display) : undefined}
        shared={people.length > 0}
        className="absolute inset-x-4 top-[4.375rem] pl-4"
      />
      {ready && onOpenInApp && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="open in the owlette swoop desktop app"
              data-testid={`swoop-picker-app-${machineId}`}
              onClick={() => onOpenInApp(machineId)}
              className="absolute right-1.5 top-1.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Monitor aria-hidden className="h-3.5 w-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent>
            <p>open in the owlette swoop desktop app</p>
          </TooltipContent>
        </Tooltip>
      )}
      {openNewWindow && (
        <DropdownMenu open={menuAt !== null} onOpenChange={(open) => !open && setMenuAt(null)}>
          {/* the menu hangs from where the pointer was, not from a button of its own */}
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              className="pointer-events-none fixed size-0"
              style={{ left: menuAt?.x ?? 0, top: menuAt?.y ?? 0 }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={0}
            className="border-border bg-raised"
            // back to the card, not to the empty anchor
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              cardRef.current?.focus();
            }}
          >
            <DropdownMenuItem
              data-testid={`swoop-picker-new-window-${machineId}`}
              onSelect={() => openNewWindow(machineId)}
              className="cursor-pointer"
            >
              <AppWindow />
              open in new window
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {/* the card's last line and the button's description: what opening it gives, or why it won't open.
          only its link takes the pointer, so a press beside it still opens the card */}
      <p
        id={statusId}
        data-testid={ready ? `swoop-picker-mode-${machineId}` : statusId}
        className="pointer-events-none absolute inset-x-4 top-[6.5rem] line-clamp-2 pl-4 text-xs text-muted-foreground [&_a]:pointer-events-auto"
      >
        {ready ? (
          <span className="flex items-center gap-1.5">
            <ModeIcon aria-hidden className="size-3 shrink-0" />
            {mode === 'control' ? 'control' : 'view only'}
          </span>
        ) : (
          <Reason state={state} canEnable={canEnable} />
        )}
      </p>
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
