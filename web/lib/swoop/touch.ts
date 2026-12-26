/**
 * swoop on a touch screen: what a finger means, as the host takes it.
 *
 * `input.ts` leaves touch alone. a finger has no hover, and what a touch means
 * is the gesture's, not its pointer event's: a finger that lands may be a tap,
 * the start of a drag, a hold, or the first of two. so nothing is pressed
 * until the gesture says which, and this drives the capture's touch half.
 *
 * | gesture | sends |
 * |---|---|
 * | tap | a move there, a click |
 * | a second tap soon after and near the first | a click at the first's point, so the host counts a double-click |
 * | hold, slide, lift | the magnifier, with the pointer following the finger; lift clicks there, lift off the picture clicks nothing |
 * | drag | the left button, down where the finger landed, up where it lifts |
 * | a tap, then a second touch that moves or is held | a drag of what was tapped, by the finger's travel, as a trackpad's tap and drag |
 * | two-finger tap | a right-click at the first finger |
 * | two-finger drag | the wheel; what is under the fingers follows them. zoomed in, nothing: it pans the picture |
 * | pinch | nothing: the picture zooms on this screen, and the fingers' travel pans it |
 *
 * two fingers are a pinch when their spread changes more than their midpoint
 * travels by the time one is past the slop, or when the picture is zoomed in,
 * a scroll otherwise, and stay that until they lift. a finger beyond the ones
 * a gesture uses is ignored. a watcher's fingers send nothing; they still
 * pinch. nor does a gesture that starts on the bars around the picture, as
 * nothing a mouse does there reaches the machine; a pinch there still zooms.
 */

import type { SwoopDetach, SwoopSession } from '@/lib/swoop/features';
import { watched, type InputCapture } from '@/lib/swoop/input';
import {
  NO_ZOOM,
  clampZoom,
  distance,
  midpoint,
  pinchZoom,
  zoomTransform,
  type Box,
  type Point,
  type Size,
  type ZoomState,
} from '@/lib/swoop/zoom';

/** css pixels a finger can wander and still be a tap. */
export const SLOP_PX = 10;
export const HOLD_MS = 400;
export const TWO_FINGER_TAP_MS = 300;
export const DOUBLE_TAP_MS = 350;
export const DOUBLE_TAP_PX = 24;
/**
 * machine pixels to the side of a tap that the drag after it presses at. a
 * machine counts a press this soon after the tap, and this near it, as a
 * double-click, which zooms a window by its title bar instead of moving it:
 * windows within 2 pixels, a mac within 4 points, 8 pixels on a retina display.
 */
export const DRAG_ASIDE_PX = 12;
const HAPTIC_MS = 10;

export type TouchCapture = Pick<InputCapture, 'pointAt' | 'press' | 'release' | 'scroll'>;

/** the magnifier: whether it is up, and the finger under it in client coordinates. */
export interface AimState {
  active: boolean;
  x: number;
  y: number;
}

export const NO_AIM: AimState = { active: false, x: 0, y: 0 };

export interface GestureDeps {
  /** null for a watcher, whose touches send nothing. */
  capture: TouchCapture | null;
  /** where the picture is shown (the area it is laid out in) starts, in client coordinates: a pinch works in its own. */
  stageOrigin(): Point;
  zoom: {
    get(): ZoomState;
    set(next: ZoomState): void;
    /** the picture's box in the area, untransformed. */
    picture(): Box;
    /** the size of where the picture is shown, which a zoom keeps it covering. */
    stage(): Size;
  };
  /** css pixels on screen per machine pixel, the zoom included; 0 before a picture. */
  pictureScale(): number;
  haptic(): void;
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  onAim(state: AimState): void;
}

export interface Gestures {
  down(id: number, x: number, y: number): void;
  move(id: number, x: number, y: number): void;
  up(id: number, x: number, y: number): void;
  cancel(id: number): void;
  /** let go of anything held. */
  dispose(): void;
}

type Phase =
  | { kind: 'idle' }
  // `start` is where the pointer went, the first tap's point on a double-tap;
  // `landed` is the finger's own, which the slop is measured from; `again` is
  // that second tap; `onPicture` is false for a finger that landed on the bars
  // around the picture
  | { kind: 'pending'; id: number; start: Point; landed: Point; again: boolean; onPicture: boolean; timer: unknown }
  | { kind: 'aim'; id: number }
  // `lead` is how far the pointer is from the finger
  | { kind: 'drag'; id: number; lead: Point }
  | { kind: 'pair'; a: number; b: number; a0: Point; b0: Point; at: number; first: Point }
  | { kind: 'scroll'; a: number; b: number; last: Point }
  | { kind: 'pinch'; a: number; b: number; start: { state: ZoomState; a: Point; b: Point } }
  // a gesture that is over, waiting on fingers it left down
  | { kind: 'spent' };

/** whether a finger lifting or cancelling is one the gesture is made of. */
const owns = (phase: Phase, id: number): boolean => {
  switch (phase.kind) {
    case 'pending':
    case 'aim':
    case 'drag':
      return phase.id === id;
    case 'pair':
    case 'scroll':
    case 'pinch':
      return phase.a === id || phase.b === id;
    default:
      return false;
  }
};

export function createGestures(deps: GestureDeps): Gestures {
  const { capture } = deps;
  /** every finger down, in client coordinates. */
  const fingers = new Map<number, Point>();
  let phase: Phase = { kind: 'idle' };
  let lastTap: { at: number; point: Point } | null = null;

  const local = (point: Point): Point => {
    const origin = deps.stageOrigin();
    return { x: point.x - origin.x, y: point.y - origin.y };
  };
  const finger = (id: number): Point => fingers.get(id) ?? { x: 0, y: 0 };
  const click = (button: number): void => {
    capture?.press(button);
    capture?.release(button);
  };
  const settle = (): void => {
    phase = fingers.size === 0 ? { kind: 'idle' } : { kind: 'spent' };
  };
  /** what a gesture holds, let go when it ends without a lift: its timer, the magnifier, the button. */
  const letGo = (): void => {
    if (phase.kind === 'pending') deps.clearTimer(phase.timer);
    if (phase.kind === 'aim') deps.onAim(NO_AIM);
    if (phase.kind === 'drag') capture?.release(0);
  };

  /**
   * the pointer put where the drag after a tap presses: beside the tap, on the
   * side the finger goes. returns the drag's `lead`.
   */
  const pointAside = (touch: TouchCapture, { id, start, landed }: Extract<Phase, { kind: 'pending' }>): Point => {
    const aside = DRAG_ASIDE_PX * deps.pictureScale() * (finger(id).x < landed.x ? -1 : 1);
    // at the picture's edge, the other side
    const x = [start.x + aside, start.x - aside].find((side) => touch.pointAt(side, start.y)) ?? start.x;
    // the pair is spent: a tap after the drag is a first one
    lastTap = null;
    return { x: x - landed.x, y: start.y - landed.y };
  };

  const onHold = (): void => {
    if (phase.kind !== 'pending') return;
    // a watcher has nothing to aim
    if (!capture) {
      phase = { kind: 'spent' };
      return;
    }
    if (phase.again && phase.onPicture) {
      const lead = pointAside(capture, phase);
      capture.press(0);
      phase = { kind: 'drag', id: phase.id, lead };
      deps.haptic();
      return;
    }
    const at = finger(phase.id);
    phase = { kind: 'aim', id: phase.id };
    capture.pointAt(at.x, at.y);
    deps.onAim({ active: true, x: at.x, y: at.y });
    deps.haptic();
  };

  const scrollBy = (current: { a: number; b: number; last: Point }): void => {
    const now = midpoint(finger(current.a), finger(current.b));
    const scale = deps.pictureScale();
    // in machine pixels, the way a trackpad's wheel is: the host turns 100 into a notch
    if (scale > 0) capture?.scroll(-(now.x - current.last.x) / scale, -(now.y - current.last.y) / scale);
    current.last = now;
  };

  const pinchBy = (current: { a: number; b: number; start: { state: ZoomState; a: Point; b: Point } }): void => {
    const now = { a: local(finger(current.a)), b: local(finger(current.b)) };
    deps.zoom.set(pinchZoom(current.start, now, deps.zoom.picture(), deps.zoom.stage()));
  };

  return {
    down(id, x, y) {
      const point = { x, y };
      fingers.set(id, point);
      if (phase.kind === 'idle') {
        const again =
          lastTap !== null &&
          deps.now() - lastTap.at <= DOUBLE_TAP_MS &&
          distance(lastTap.point, point) <= DOUBLE_TAP_PX;
        const start = again && lastTap ? lastTap.point : point;
        const onPicture = capture?.pointAt(start.x, start.y) ?? false;
        phase = { kind: 'pending', id, start, landed: point, again, onPicture, timer: deps.setTimer(onHold, HOLD_MS) };
        return;
      }
      if (phase.kind === 'pending') {
        deps.clearTimer(phase.timer);
        phase = {
          kind: 'pair',
          a: phase.id,
          b: id,
          a0: finger(phase.id),
          b0: point,
          at: deps.now(),
          first: phase.start,
        };
      }
    },

    move(id, x, y) {
      if (!fingers.has(id)) return;
      fingers.set(id, { x, y });
      switch (phase.kind) {
        case 'pending': {
          if (id !== phase.id || distance({ x, y }, phase.landed) <= SLOP_PX) return;
          deps.clearTimer(phase.timer);
          // a watcher's drag sends nothing, and nor does one from the bars, as a mouse's would not
          if (!capture || !phase.onPicture) {
            phase = { kind: 'spent' };
            return;
          }
          // down where the finger landed, where the pointer already is, unless a tap was just there
          const lead = phase.again ? pointAside(capture, phase) : { x: 0, y: 0 };
          capture.press(0);
          capture.pointAt(x + lead.x, y + lead.y);
          phase = { kind: 'drag', id, lead };
          return;
        }
        case 'aim':
          if (id !== phase.id) return;
          capture?.pointAt(x, y);
          deps.onAim({ active: true, x, y });
          return;
        case 'drag':
          if (id === phase.id) capture?.pointAt(x + phase.lead.x, y + phase.lead.y);
          return;
        case 'pair': {
          const a = finger(phase.a);
          const b = finger(phase.b);
          if (distance(a, phase.a0) <= SLOP_PX && distance(b, phase.b0) <= SLOP_PX) return;
          const spreadChange = Math.abs(distance(a, b) - distance(phase.a0, phase.b0));
          const travel = distance(midpoint(a, b), midpoint(phase.a0, phase.b0));
          // zoomed in, a pinch's own travel is the pan: there is no other way to move the picture
          if (spreadChange > travel || deps.zoom.get().scale > 1) {
            const pinch = {
              kind: 'pinch' as const,
              a: phase.a,
              b: phase.b,
              start: { state: deps.zoom.get(), a: local(phase.a0), b: local(phase.b0) },
            };
            phase = pinch;
            pinchBy(pinch);
          } else {
            // the wheel turns what is under the pointer, so the pointer goes under the fingers;
            // fingers on the bars scroll nothing
            const last = midpoint(phase.a0, phase.b0);
            if (!capture?.pointAt(last.x, last.y)) {
              phase = { kind: 'spent' };
              return;
            }
            const scroll = { kind: 'scroll' as const, a: phase.a, b: phase.b, last };
            phase = scroll;
            scrollBy(scroll);
          }
          return;
        }
        case 'scroll':
          if (owns(phase, id)) scrollBy(phase);
          return;
        case 'pinch':
          if (owns(phase, id)) pinchBy(phase);
          return;
        default:
          return;
      }
    },

    up(id, x, y) {
      if (!fingers.has(id)) return;
      switch (phase.kind) {
        case 'pending':
          deps.clearTimer(phase.timer);
          if (!phase.onPicture) break;
          click(0);
          lastTap = { at: deps.now(), point: phase.start };
          break;
        case 'aim':
          if (id !== phase.id) break;
          deps.onAim(NO_AIM);
          // lifted off the picture is a change of mind
          if (capture?.pointAt(x, y)) click(0);
          break;
        case 'drag':
          if (id === phase.id) capture?.release(0);
          break;
        case 'pair':
          if (capture && deps.now() - phase.at <= TWO_FINGER_TAP_MS && capture.pointAt(phase.first.x, phase.first.y)) {
            click(2);
            deps.haptic();
          }
          break;
        default:
          break;
      }
      const ended = owns(phase, id) || phase.kind === 'spent';
      fingers.delete(id);
      if (ended) settle();
    },

    cancel(id) {
      if (!fingers.has(id)) return;
      const ended = owns(phase, id) || phase.kind === 'spent';
      if (ended) letGo();
      fingers.delete(id);
      if (ended) settle();
    },

    dispose() {
      letGo();
      fingers.clear();
      phase = { kind: 'idle' };
    },
  };
}

export interface SwoopTouch {
  zoom: { get(): ZoomState; subscribe(listener: () => void): () => void; reset(): void };
  aim: { get(): AimState; subscribe(listener: () => void): () => void };
}

const touches = new WeakMap<SwoopSession, SwoopTouch>();

/** the live touch layer, or null before attach. */
export const swoopTouch = (session: SwoopSession | null): SwoopTouch | null =>
  session ? (touches.get(session) ?? null) : null;

/**
 * the touch layer on a session's stage. `features.ts` hands it the input
 * capture, which is null for a watcher.
 */
export function attach(session: SwoopSession, capture: InputCapture | null): SwoopDetach {
  const { stage, video } = session;
  // what the picture is shown in: SwoopStage's area, the stage's content box,
  // so the stage less what it pads out from under the phone keyboard
  const area = video.parentElement ?? stage;
  const zoom = watched<ZoomState>(NO_ZOOM);
  const aim = watched<AimState>(NO_AIM);

  // the video's layout box in the area, which the transform does not change:
  // useSwoopView lays it out as the picture's box, and the area is its offset parent
  const picture = (): Box => ({
    left: video.offsetLeft,
    top: video.offsetTop,
    width: video.offsetWidth,
    height: video.offsetHeight,
  });
  const areaSize = (): Size => ({ width: area.offsetWidth, height: area.offsetHeight });
  // the transform before the word: a listener measures the picture's box as it is told.
  // about the area's origin, so a zoom means the same wherever the picture sits in the area
  const setZoom = (next: ZoomState): void => {
    video.style.transformOrigin = `${-video.offsetLeft}px ${-video.offsetTop}px`;
    video.style.transform = zoomTransform(next);
    zoom.set(next);
  };

  const gestures = createGestures({
    capture,
    // the area's origin, which the transform is about
    stageOrigin: () => {
      const box = area.getBoundingClientRect();
      return { x: box.left, y: box.top };
    },
    zoom: { get: zoom.get, set: setZoom, picture, stage: areaSize },
    pictureScale: () => (video.videoWidth > 0 ? session.contentRect().width / video.videoWidth : 0),
    haptic: () => {
      // android only: an iphone has no vibration a page may use
      if (typeof navigator.vibrate === 'function') navigator.vibrate(HAPTIC_MS);
    },
    now: () => performance.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    onAim: aim.set,
  });

  // the picture's own touches, the bars around it included: the stage's
  // controls (the fit pill, the key row) keep theirs as plain taps
  const onPicture = (event: Event): boolean =>
    event.target === video || event.target === area || event.target === stage;

  const onDown = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch' || !onPicture(event)) return;
    // a finger that slides off the stage still lifts here
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // a pointer already gone; nothing to capture
    }
    gestures.down(event.pointerId, event.clientX, event.clientY);
  };
  const onMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') gestures.move(event.pointerId, event.clientX, event.clientY);
  };
  const onUp = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') gestures.up(event.pointerId, event.clientX, event.clientY);
  };
  const onCancel = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') gestures.cancel(event.pointerId);
  };
  // the browser's own reading of a touch on the picture: the mouse events and
  // the click after it, which would move focus off the phone keyboard
  const onTouch = (event: TouchEvent): void => {
    if (onPicture(event)) event.preventDefault();
  };
  // safari's pinch, which would zoom the page instead of the picture
  const onGesture = (event: Event): void => event.preventDefault();
  // the picture's box moves with the area and the frame, and the zoom with it
  const reclamp = (): void => setZoom(clampZoom(zoom.get(), picture(), areaSize()));
  // the keyboard's padding resizes the area, and so the picture, with no window resize to say so
  const resizes = typeof ResizeObserver === 'function' ? new ResizeObserver(reclamp) : null;

  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', onUp);
  stage.addEventListener('pointercancel', onCancel);
  stage.addEventListener('touchstart', onTouch, { passive: false });
  stage.addEventListener('touchend', onTouch, { passive: false });
  stage.addEventListener('gesturestart', onGesture);
  window.addEventListener('resize', reclamp);
  document.addEventListener('fullscreenchange', reclamp);
  video.addEventListener('resize', reclamp);
  resizes?.observe(video);
  resizes?.observe(area);

  touches.set(session, {
    zoom: { get: zoom.get, subscribe: zoom.subscribe, reset: () => setZoom(NO_ZOOM) },
    aim: { get: aim.get, subscribe: aim.subscribe },
  });

  return () => {
    touches.delete(session);
    gestures.dispose();
    stage.removeEventListener('pointerdown', onDown);
    stage.removeEventListener('pointermove', onMove);
    stage.removeEventListener('pointerup', onUp);
    stage.removeEventListener('pointercancel', onCancel);
    stage.removeEventListener('touchstart', onTouch);
    stage.removeEventListener('touchend', onTouch);
    stage.removeEventListener('gesturestart', onGesture);
    window.removeEventListener('resize', reclamp);
    document.removeEventListener('fullscreenchange', reclamp);
    video.removeEventListener('resize', reclamp);
    resizes?.disconnect();
    video.style.removeProperty('transform');
    video.style.removeProperty('transform-origin');
  };
}
