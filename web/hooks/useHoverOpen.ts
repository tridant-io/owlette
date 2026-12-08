'use client';

import { useCallback, useEffect, useRef, type PointerEvent } from 'react';

// the admin panel's tooltip delay, and a beat to cross the gap from a trigger into what it opened
const OPEN_DELAY_MS = 100;
const CLOSE_DELAY_MS = 150;

/**
 * a mouse's hover for something that also opens on a click, a tap or a key: the
 * site list's machines card and a swoop picker card's displays. `enter` and
 * `leave` go on the trigger, `stay` and `leave` on what it opened, so crossing
 * the gap between the two does not close it. hover is a mouse's alone: a
 * finger's enter and leave come with its tap. `cancel` drops a pending change,
 * for whoever sets the state itself.
 */
export function useHoverOpen(setOpen: (open: boolean) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const later = (next: boolean, ms: number) => {
    cancel();
    timer.current = setTimeout(() => setOpen(next), ms);
  };

  return {
    cancel,
    enter: (e: PointerEvent) => {
      if (e.pointerType === 'mouse') later(true, OPEN_DELAY_MS);
    },
    leave: (e: PointerEvent) => {
      if (e.pointerType === 'mouse') later(false, CLOSE_DELAY_MS);
    },
    stay: (e: PointerEvent) => {
      if (e.pointerType === 'mouse') cancel();
    },
  };
}
