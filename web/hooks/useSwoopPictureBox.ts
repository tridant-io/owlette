/**
 * the picture's box inside the stage, for the overlays that place a pointer on it.
 *
 * a pointer's position arrives normalised over the PICTURE — the video's own
 * box, not the stage around it — so the arithmetic here is the same one
 * `session.contentRect()` exists for on the input side, including its
 * `size - 1` convention. measuring is a layout read, so it happens in an
 * effect after a commit and not in render: a position changes 60 times a
 * second and the box changes when the window does.
 */

import { useEffect, useState } from 'react';
import type { SwoopSession } from '@/lib/swoop/features';
import { swoopTouch } from '@/lib/swoop/touch';
import { PICTURE_LAID_OUT } from '@/lib/swoop/view';

/** the picture's box, in the stage's own coordinates. */
export interface PictureBox {
  left: number;
  top: number;
  width: number;
  height: number;
  /** css pixels per machine pixel: how much the picture is scaled from the machine's own size. */
  scale: number;
}

/** null before the first frame: there is no picture yet, and so nothing to put a pointer on. */
function measure(session: SwoopSession): PictureBox | null {
  // the machine's width is the frame's, and 0 until the first one lands.
  const machineWidth = session.video.videoWidth;
  if (machineWidth <= 0) return null;
  const picture = session.contentRect();
  const stage = session.stage.getBoundingClientRect();
  return {
    left: picture.left - stage.left,
    top: picture.top - stage.top,
    width: picture.width,
    height: picture.height,
    scale: picture.width > 0 ? picture.width / machineWidth : 1,
  };
}

const sameBox = (a: PictureBox | null, b: PictureBox | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height &&
    a.scale === b.scale);

/** a normalised coordinate to a pixel along one axis of the box. */
export const toPixel = (normalised: number, offset: number, size: number): number =>
  offset + normalised * Math.max(size - 1, 0);

/**
 * re-measured each time the stage lays the picture out (`PICTURE_LAID_OUT`),
 * which is every change of its box: the window's, fullscreen's and the display
 * switch's included. also on the `<video>` element's own `resize`, whose frame
 * this reads itself — the first one, before which there is no box, and its
 * width, which sets the scale — and on a change of the local zoom
 * (`lib/swoop/zoom.ts`). re-measuring per cursor message instead would be a
 * layout read sixty times a second for a box that changes when the window does.
 */
export function useSwoopPictureBox(session: SwoopSession | null): PictureBox | null {
  const [box, setBox] = useState<PictureBox | null>(null);

  useEffect(() => {
    // no session means nothing is rendered at all, so the last box measured is
    // never read again — and the next session re-measures before it is.
    if (!session) return;
    const sync = () => {
      const next = measure(session);
      setBox((held) => (sameBox(held, next) ? held : next));
    };
    sync();
    session.video.addEventListener('resize', sync);
    // the stage's own word that it laid the picture out, not a resize observer
    // or the window's resize here: this hook's listeners are made before the
    // stage's and so heard first, measuring the box the layout was about to
    // replace, and a picture that only moved (the key row shrinks the area
    // around it) reported nothing after
    session.video.addEventListener(PICTURE_LAID_OUT, sync);
    // a pinch moves the picture without moving the element, so nothing above fires for it
    const offZoom = swoopTouch(session)?.zoom.subscribe(sync);
    // nor for the visible area panning under the phone's keyboard, which moves
    // the area at one size; the padding lands in the render that event starts,
    // so the move is measured a frame on
    let frame = 0;
    const afterPadding = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    window.visualViewport?.addEventListener('resize', afterPadding);
    window.visualViewport?.addEventListener('scroll', afterPadding);
    return () => {
      offZoom?.();
      cancelAnimationFrame(frame);
      window.visualViewport?.removeEventListener('resize', afterPadding);
      window.visualViewport?.removeEventListener('scroll', afterPadding);
      session.video.removeEventListener('resize', sync);
      session.video.removeEventListener(PICTURE_LAID_OUT, sync);
    };
  }, [session]);

  return box;
}
