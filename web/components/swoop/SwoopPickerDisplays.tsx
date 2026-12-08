'use client';

/**
 * a swoop picker card's displays, on one row whatever the machine has, so every
 * card is the same size: one display is written out, two or more are a count
 * that opens their list over the grid, on hover, a click, a tap or a key.
 *
 * the list is the session bar's display menu (`SwoopDisplayPicker`) before a
 * session: where the card can open its machine in control, a display in it
 * opens the machine on that display. only a display whose size, or being the
 * primary one, tells it from the rest can be picked (`lib/swoop/pickerDisplays`).
 */

import { useRef, useState } from 'react';
import { ChevronDown, Monitor } from 'lucide-react';
import { MENU_SURFACE } from '@/components/SiteSwitcherList';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useHoverOpen } from '@/hooks/useHoverOpen';
import { canPickDisplay, displayMode, type PickerDisplay } from '@/lib/swoop/pickerDisplays';
import { cn } from '@/lib/utils';

const ROW = 'flex h-7 min-w-0 items-center gap-1.5 text-xs text-muted-foreground';

export function SwoopPickerDisplays({
  machineId,
  displays,
  onPick,
  shared = false,
  className,
}: {
  machineId: string;
  /** null where the machine reports none: a mac, a linux machine, an older agent */
  displays: readonly PickerDisplay[] | null;
  /** opens the machine on a display; absent where the card cannot open it in control */
  onPick?: (display: PickerDisplay) => void;
  /** someone is in the machine's session, whose picture a pick would move */
  shared?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const hover = useHoverOpen(setOpen);
  const countRef = useRef<HTMLButtonElement>(null);

  if (!displays || displays.length === 0) {
    return (
      <p data-testid={`swoop-picker-displays-${machineId}`} className={cn(ROW, 'pointer-events-none opacity-70', className)}>
        <Monitor aria-hidden className="size-3.5 shrink-0" />
        no display data
      </p>
    );
  }
  if (displays.length === 1) {
    return (
      <p data-testid={`swoop-picker-displays-${machineId}`} className={cn(ROW, 'pointer-events-none', className)}>
        <Monitor aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate tabular-nums">{displayMode(displays[0])}</span>
      </p>
    );
  }

  const unpickable = onPick ? displays.filter((display) => !canPickDisplay(display, displays)).length : 0;
  return (
    // only the count takes the pointer: a press on the rest of the row still opens the card
    <div className={cn(ROW, 'pointer-events-none', className)}>
      {/* not modal: the grid under an open list still scrolls, and its cards still take the pointer */}
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={(next) => {
          hover.cancel();
          setOpen(next);
        }}
      >
        <DropdownMenuTrigger
          asChild
          // a press never closes what hover opened. on the trigger, not its button: the
          // trigger's own press handler only stands down for a default prevented here
          onPointerDown={(e) => {
            if (open && e.pointerType === 'mouse') e.preventDefault();
          }}
        >
          <Button
            ref={countRef}
            variant="ghost"
            size="xs"
            data-testid={`swoop-picker-displays-${machineId}`}
            onPointerEnter={hover.enter}
            onPointerLeave={hover.leave}
            className="pointer-events-auto -ml-2 px-2 font-normal text-muted-foreground aria-expanded:text-foreground sm:px-2 has-[>svg]:px-2"
          >
            <Monitor aria-hidden className="size-3.5" />
            <span className="tabular-nums">{displays.length} displays</span>
            <ChevronDown aria-hidden className="size-3 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          collisionPadding={12}
          data-testid={`swoop-picker-display-list-${machineId}`}
          onPointerEnter={hover.stay}
          onPointerLeave={hover.leave}
          // nor does the list take that press for one outside it
          onInteractOutside={(e) => {
            if (countRef.current?.contains(e.target as Node)) e.preventDefault();
          }}
          className={cn(MENU_SURFACE, 'w-72 max-w-[calc(100vw-1.5rem)]')}
        >
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {onPick ? 'open on a display' : 'displays'}
          </DropdownMenuLabel>
          {displays.map((display, i) => {
            const row = <DisplayRow display={display} number={i + 1} />;
            // a list where nothing can be opened: rows, not dimmed menu items
            if (!onPick) {
              return (
                <div key={i} className="flex items-center gap-2 px-2 py-1.5 text-sm">
                  {row}
                </div>
              );
            }
            return (
              <DropdownMenuItem
                key={i}
                disabled={!canPickDisplay(display, displays)}
                onSelect={() => onPick(display)}
                className="cursor-pointer"
              >
                {row}
              </DropdownMenuItem>
            );
          })}
          {(unpickable > 0 || (onPick && shared)) && (
            <>
              <DropdownMenuSeparator />
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                {unpickable > 0
                  ? "displays that look the same can't be told apart from here. open the machine, then pick one from its display menu."
                  : 'switching moves the picture for everyone watching.'}
              </p>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** the session bar's display row, with the monitor's name and its refresh rate. */
function DisplayRow({ display, number }: { display: PickerDisplay; number: number }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span>
        display {number}
        {display.primary && ' · primary'}
      </span>
      <span className="truncate text-xs text-muted-foreground tabular-nums">
        {display.name && `${display.name} · `}
        {displayMode(display)}
      </span>
    </span>
  );
}
