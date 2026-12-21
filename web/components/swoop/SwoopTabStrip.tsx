'use client';

/**
 * the session tabs at the head of an owlette swoop window's bar: a tab per
 * session, named after its machine, then the `+` that opens the main menu. the
 * look is the prototype the owner approved (2026-12-20), in the app's own
 * buttons and tokens.
 *
 * a tab is a box holding two sibling buttons, its own and its ✕, never one
 * inside the other (hoot's conversation rows are the same shape, for the same
 * reason). the ✕ rides over the tab's right edge while it shows, and the name
 * keeps clear of it.
 *
 * when the tabs no longer fit the row scrolls, with no scrollbar and a fade at
 * whichever end is cut; a mouse wheel scrolls it sideways, as a browser's tabs
 * do. on a side bar the same row runs down the bar, each name vertical as the
 * machine name is there, and each tab in the order its name reads: from the
 * top down a right bar, from the foot up a left one. the `bar-side` variants,
 * so it always agrees with the bar around it.
 *
 * the bar is the window's drag surface, and a press on a button never drags.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Loader2, Plus, PowerOff, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BarTooltip } from '@/components/swoop/BarTooltip';
import { VERTICAL } from '@/components/swoop/SwoopToolbar';
import { SwoopVersionTooltip } from '@/components/swoop/SwoopVersionTooltip';
import { tabNote, type SwoopTabStatus } from '@/lib/swoop/tabs';
import { cn } from '@/lib/utils';

export interface SwoopStripTab {
  key: string;
  machineId: string;
  status?: SwoopTabStatus;
}

/** how far the fade at a cut end reaches. */
const FADE = '28px';

// the fade runs along the row: across a top bar, down a side one. a mask, so it fades the
// tabs themselves into whatever the bar is. whole class names, which tailwind can find
const FADED = [
  '[--cut-dir:to_right] md:bar-side:[--cut-dir:to_bottom]',
  '[mask-image:linear-gradient(var(--cut-dir),transparent,black_var(--cut-start),black_calc(100%_-_var(--cut-end)),transparent)]',
  '[-webkit-mask-image:linear-gradient(var(--cut-dir),transparent,black_var(--cut-start),black_calc(100%_-_var(--cut-end)),transparent)]',
].join(' ');

// every bar draws its own copy of the strip, and only the one in the tab in front is seen.
// the copies share where the row is scrolled to, so the tabs hold still under the pointer
// when another tab comes to front
const scrolledTo = { left: 0, top: 0 };

/** a copy in a tab behind is laid out but hidden, by a `visibility` it inherits. */
const seen = (row: HTMLElement): boolean => getComputedStyle(row).visibility !== 'hidden';

/** where to scroll so `[start, start + size)` is whole in a view of `client` scrolled to `scroll`. */
const into = (start: number, size: number, scroll: number, client: number): number =>
  start < scroll ? start : start + size > scroll + client ? start + size - client : scroll;

// in the order of the tab's note (`tabNote`): a session waiting on a second factor is still
// connecting, and says it needs the person before it says it is working
function StatusIcon({ status }: { status?: SwoopTabStatus }) {
  if (status?.phase === 'ended') return <PowerOff aria-hidden className="size-3.5 shrink-0" />;
  if (status?.needsYou) return <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />;
  if (!status || status.phase === 'connecting') return <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" />;
  return status.poor ? <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" /> : null;
}

function SessionTab({
  tab,
  front,
  onSelect,
  onClose,
}: {
  tab: SwoopStripTab;
  front: boolean;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
}) {
  const ended = tab.status?.phase === 'ended';
  return (
    <div
      data-testid="session-tab"
      data-key={tab.key}
      data-phase={tab.status?.phase ?? 'connecting'}
      className={cn(
        // 190 px along the bar as a size, not a flex basis: a row is as wide as its items'
        // sizes say, and under a basis alone each tab was as wide as the names are on average
        'group/tab relative flex h-8 w-[190px] min-w-24 items-center rounded-md',
        'md:bar-side:h-[190px] md:bar-side:min-h-24 md:bar-side:w-8 md:bar-side:min-w-0 md:bar-side:flex-col',
        // the room the name keeps clear of the ✕: 28 px while it shows, else the tab's own 10
        front
          ? 'bg-accent [--chip-room:1.75rem]'
          : '[--chip-room:0.625rem] hover:[--chip-room:1.75rem] has-[[data-tab-close]:focus-visible]:[--chip-room:1.75rem]',
      )}
    >
      <button
        type="button"
        title={`${tab.machineId}${tabNote(tab.status)}`}
        aria-current={front ? 'page' : undefined}
        onClick={front ? undefined : () => onSelect(tab.key)}
        // the middle button would start the browser's autoscroll on a row that scrolls
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event) => {
          if (event.button === 1) onClose(tab.key);
        }}
        className={cn(
          // an inset outline: the row scrolls, so it would clip one drawn outside the tab
          'flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md pr-(--chip-room) pl-2.5 text-left text-sm font-medium -outline-offset-2',
          'md:bar-side:h-auto md:bar-side:min-h-0 md:bar-side:w-full md:bar-side:flex-col md:bar-side:px-0 md:bar-side:pt-2.5 md:bar-side:pb-(--chip-room)',
          // a left bar's names read from the foot up, so the tab starts there too: status, name, ✕
          'md:bar-left:flex-col-reverse md:bar-left:pt-(--chip-room) md:bar-left:pb-2.5',
          front && !ended ? 'text-accent-foreground' : 'text-muted-foreground',
          // the tab in front is already the brightest: it takes no sweep
          !front && 'btn-sweep',
        )}
      >
        <StatusIcon status={tab.status} />
        <span className={cn('min-w-0 truncate md:bar-side:min-h-0', VERTICAL)}>{tab.machineId}</span>
      </button>
      <BarTooltip
        label={ended ? 'close tab' : 'end session'}
        className={cn(
          'absolute top-1/2 right-1.5 -translate-y-1/2 transition-opacity',
          'md:bar-side:top-auto md:bar-side:right-auto md:bar-side:bottom-1.5 md:bar-side:left-1/2 md:bar-side:-translate-x-1/2 md:bar-side:translate-y-0',
          'md:bar-left:top-1.5 md:bar-left:bottom-auto',
          // hidden, it takes no presses meant for the tab under it
          !front &&
            'pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
        )}
      >
        <Button
          variant={ended ? 'row' : 'row-destructive'}
          size="icon-xs"
          data-tab-close
          aria-label={ended ? `close ${tab.machineId}` : `end session on ${tab.machineId}`}
          onClick={() => onClose(tab.key)}
          className="size-5 rounded"
        >
          <X aria-hidden className="size-3" />
        </Button>
      </BarTooltip>
    </div>
  );
}

export function SwoopTabStrip({
  tabs,
  front,
  onSelect,
  onClose,
  onMenu,
}: {
  tabs: readonly SwoopStripTab[];
  /** the tab in front; null while the main menu is. */
  front: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onMenu: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState({ start: false, end: false });

  // which ends of the row have tabs out of view. one axis scrolls, the other never does
  const measure = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    if (seen(row)) Object.assign(scrolledTo, { left: row.scrollLeft, top: row.scrollTop });
    const start = row.scrollLeft > 1 || row.scrollTop > 1;
    const end =
      row.scrollLeft + row.clientWidth < row.scrollWidth - 1 || row.scrollTop + row.clientHeight < row.scrollHeight - 1;
    setCut((was) => (was.start === start && was.end === end ? was : { start, end }));
  }, []);

  // the tab in front stays whole in view, in the copy that is seen: it takes up the row where
  // the last one seen left it, then moves it no further than that tab needs
  const reveal = useCallback(() => {
    const row = rowRef.current;
    if (!row || !seen(row)) return;
    if (row.scrollLeft !== scrolledTo.left) row.scrollLeft = scrolledTo.left;
    if (row.scrollTop !== scrolledTo.top) row.scrollTop = scrolledTo.top;
    const tab = [...row.children].find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.key === front,
    );
    if (!tab) return;
    const left = into(tab.offsetLeft, tab.offsetWidth, row.scrollLeft, row.clientWidth);
    const top = into(tab.offsetTop, tab.offsetHeight, row.scrollTop, row.clientHeight);
    if (left !== row.scrollLeft) row.scrollLeft = left;
    if (top !== row.scrollTop) row.scrollTop = top;
  }, [front]);

  // when another tab comes to front, and when one opens or goes: before that commit paints, so
  // the row never shows where an unseen copy had it. the ends are read a frame on, once the row
  // has laid out what changed
  useLayoutEffect(() => {
    reveal();
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [reveal, measure, tabs.length]);

  // and when the row is squeezed or given room
  useEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      reveal();
      measure();
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [reveal, measure]);

  // a mouse wheel scrolls a row that runs across the bar sideways, as a browser's tabs do. a
  // listener of its own: react's is passive, and the page under the bar must not scroll with
  // it. a side bar's row has nothing to scroll sideways, and scrolls down by itself
  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || !event.deltaY || row.scrollWidth <= row.clientWidth) return;
      event.preventDefault();
      row.scrollLeft += event.deltaY;
    };
    row.addEventListener('wheel', onWheel, { passive: false });
    return () => row.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <nav aria-label="sessions" className="flex min-w-0 items-center gap-1 md:bar-side:min-h-0 md:bar-side:flex-col">
      <div
        ref={rowRef}
        data-testid="session-tabs"
        onScroll={measure}
        style={
          cut.start || cut.end
            ? ({ '--cut-start': cut.start ? FADE : '0px', '--cut-end': cut.end ? FADE : '0px' } as CSSProperties)
            : undefined
        }
        className={cn(
          'relative flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          'md:bar-side:min-h-0 md:bar-side:flex-col md:bar-side:overflow-x-hidden md:bar-side:overflow-y-auto',
          (cut.start || cut.end) && FADED,
        )}
      >
        {tabs.map((tab) => (
          <SessionTab key={tab.key} tab={tab} front={tab.key === front} onSelect={onSelect} onClose={onClose} />
        ))}
      </div>
      {front === null ? (
        // the main menu is where the person is, so this is where they are, not a way there.
        // it carries the app's version, which the main menu's mark did before the tabs took its place
        <SwoopVersionTooltip>
          <span
            aria-current="page"
            data-testid="new-session-chip"
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent pr-3 pl-2.5 text-sm font-medium whitespace-nowrap text-accent-foreground"
          >
            <Plus aria-hidden className="size-4" />
            new session
          </span>
        </SwoopVersionTooltip>
      ) : (
        <BarTooltip label="new session">
          <Button variant="ghost" size="icon-sm" aria-label="new session" onClick={onMenu}>
            <Plus aria-hidden />
          </Button>
        </BarTooltip>
      )}
    </nav>
  );
}
