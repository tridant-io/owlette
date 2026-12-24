'use client';

/**
 * the picture, and the surface everything else overlays.
 *
 * gate g1 chose the rtp media track, so the picture is a `<video>` element rather
 * than the canvas the plan's arm A would have drawn into. `video/receiver.ts`
 * owns that element — it attaches the track, sets `srcObject`, mutes it for
 * autoplay and runs the single `requestVideoFrameCallback` chain. this
 * component only places it and hands the hook the ref.
 *
 * over the video lies smooth scaling's canvas, which the presenter draws a
 * picture shown below 1:1 on and hides otherwise. while it draws, it sets the
 * video to opacity 0 under it (`video/smooth.ts` says why); it takes no
 * pointer, so input still lands on the stage.
 *
 * the wrapper is what input capture binds to, which is why it is focusable and
 * why the fullscreen/keyboard-lock gesture in the toolbar targets it. input
 * capture itself is attached by the `input` feature in `lib/swoop/features.ts`
 * — this component must not attach a second one.
 *
 * **the video's own box is the picture's box.** the video sits in an area, the
 * stage's content box, and `useSwoopView` writes its left, top, width and
 * height from `layoutPicture` (`lib/swoop/view.ts`): whole device pixels,
 * snapped or sharp. `session.contentRect()` is that element's rect, so input,
 * touch and the overlays read the one box the picture is drawn in, and the bars
 * around it are the area's. giving the video a size or position of its own here,
 * or a fit other than `object-fill`, puts the picture somewhere input does not
 * think it is.
 */

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { swoopInputCapture, type SwoopSession } from '@/lib/swoop/features';
import { hasKeyboardLock } from '@/lib/swoop/keyboardLock';
import { readMouseCapture, subscribeMouseCapture } from '@/lib/swoop/mouseCapture';
import { isViewerApp } from '@/lib/swoop/viewerApp';
import { failureCause } from '@/lib/swoop/machineFailure';
import type { SwoopSessionState, SwoopStallRecovery } from '@/hooks/useSwoopSession';
import { useViewerAppPlatform } from '@/hooks/useViewerAppPlatform';
import { useSwoopView } from '@/hooks/useSwoopView';
import type { SwoopNoPath } from '@/lib/swoop/peer';

export interface SwoopStageProps {
  session: SwoopSession | null;
  state: SwoopSessionState;
  /** why the session ended or failed; said in the middle of the stage, where it is seen. */
  error?: string | null;
  /** seconds until the next automatic reconnect, while one is scheduled. */
  retryIn?: number | null;
  /** the machine said it is restarting or updating; this speaks for the stage until its picture is back. */
  restarting?: boolean;
  /** the path under a session with a picture is down, so what shows is its last frame. */
  linkLost?: boolean;
  /**
   * the api's code for a refusal that is final; `swoop_disabled` says where to
   * turn swoop on, `plan_required` where to upgrade.
   */
  refusal?: string | null;
  /** what the machine said went wrong; the stage says the cause it names, or else its own words. */
  endDetail?: string | null;
  /** where this user turns swoop on for the site; null for one who cannot. */
  settingsHref?: string | null;
  /** where this user upgrades the site's plan; null for one who doesn't pay for it. */
  upgradeHref?: string | null;
  /** connecting found no media path; the stage says so instead of a bare "connecting". */
  noPath?: SwoopNoPath | null;
  /** Incoming frames supersede a stale monitor report even before video plays. */
  displayStatus?: 'missing' | 'streaming';
  /** asks again for the same machine; the notice offers it first, ahead of the way back. */
  onTryAgain?: () => void;
  /** where a lapsed sign-in signs in again and comes back here; offered first, as `onTryAgain` is. */
  signInHref?: string | null;
  /** what the page is doing about a frozen picture; the stage says it over the picture. */
  stall?: SwoopStallRecovery;
  stageRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  /** smooth scaling's canvas, over the video. */
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /**
   * where keyboard focus goes when it leaves the stage — escape twice, see
   * `InputCapture.onEscapeTwice`. without it the stage only lets focus go.
   */
  onLeave?: () => void;
  /** whether this is the session tab in front; only that one takes the keyboard. */
  active?: boolean;
  children?: React.ReactNode;
}

const HINT_MS = 4000;
/** the fullscreen hint's fade; matches its `motion-safe:duration-300`. */
const HINT_FADE_MS = 300;
const mouseFree = (): boolean => false;
/** what holds the keyboard on purpose: a field being typed in, or an open menu or dialog. */
const HOLDS_KEYBOARD = 'input, textarea, select, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** four seconds, once per entry, then gone. */
function Hint({ children, onDone }: { children: React.ReactNode; onDone: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onDone, HINT_MS);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <p className="pointer-events-none absolute inset-x-0 bottom-4 text-center text-xs text-swoop-stage-ink">
      {children}
    </p>
  );
}

/**
 * owlette swoop's way out of fullscreen, said on every entry: the app has no
 * browser overlay that says it, and a toast would sit outside the fullscreen
 * element, unseen. four seconds, then a fade; with reduced motion it just goes.
 */
function FullscreenHint({ onDone }: { onDone: () => void }) {
  const [fading, setFading] = useState(false);
  useEffect(() => {
    const fade = setTimeout(() => setFading(true), HINT_MS);
    const done = setTimeout(onDone, HINT_MS + HINT_FADE_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(done);
    };
  }, [onDone]);
  return (
    <p
      role="status"
      data-testid="fullscreen-hint"
      className={`rounded-full border border-border bg-card/90 px-3 py-1.5 text-xs text-foreground shadow-sm motion-safe:transition-opacity motion-safe:duration-300 ${fading ? 'opacity-0' : ''}`}
    >
      press and hold esc to exit fullscreen
    </p>
  );
}

/** the stage's centred notice, over the picture or in place of it. */
const NOTICE = 'pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-base text-swoop-stage-ink';
/** a notice's second line, one size down from its first; every notice uses it. */
const NOTICE_DETAIL = 'max-w-sm text-center text-sm';

// The machine may still report a monitor while Windows waits for an output.
// Give the viewer a check they can make while capture is still starting.
function WaitingForPicture({ displayStatus }: Pick<SwoopStageProps, 'displayStatus'>) {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaiting(true), 5_000);
    return () => clearTimeout(timer);
  }, []);

  if (displayStatus === 'missing') {
    return (
      <>
        no monitor reported
        <span className={NOTICE_DETAIL}>checking for a live picture. make sure a monitor is connected to the remote machine.</span>
      </>
    );
  }
  if (!waiting) return 'connecting';
  if (displayStatus === 'streaming') return 'starting video';
  return (
    <>
      waiting for a picture
      <span className={NOTICE_DETAIL}>check that a monitor is connected and awake on the remote machine.</span>
    </>
  );
}

/**
 * why there is no path, as far as this end can tell: whether a relay was
 * there, and which ends reached it. each sentence names the network to look
 * at, because "check your network" sent people the wrong way (#328: the
 * viewer's network was fine and the machine held no relay).
 */
function noPathDetail(noPath: SwoopNoPath): string {
  if (!noPath.relayConfigured) {
    return 'no relay is set up for this site, so swoop only connects when both ends can reach each other directly.';
  }
  if (!noPath.hostRelay) {
    return "the machine's side never reached the relay. its network has to allow udp out to the relay, and its agent has to be up to date.";
  }
  if (noPath.browserRelay === false) {
    return 'the machine reached the relay but this browser did not. check that this network allows udp or tcp out, or try another network.';
  }
  return 'the relay was reached and still no path came up. reconnect to try again, or try another network.';
}

export function SwoopStage({
  session,
  state,
  error = null,
  retryIn = null,
  restarting = false,
  linkLost = false,
  refusal = null,
  endDetail = null,
  settingsHref = null,
  upgradeHref = null,
  noPath,
  displayStatus,
  onTryAgain,
  signInHref = null,
  stall = 'none',
  stageRef,
  videoRef,
  canvasRef,
  onLeave,
  active = true,
  children,
}: SwoopStageProps) {
  const [locked, setLocked] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const areaRef = useRef<HTMLDivElement | null>(null);
  useSwoopView({ videoRef, areaRef, session });
  // in the app a settled session stays as its tab, so its notice offers no way back
  const inApp = useViewerAppPlatform() !== null;
  // the way out, said on each entry into fullscreen and only where it is not
  // obvious: owlette swoop always says it (its hold is its own, and nothing
  // else tells it), a browser only with the keyboard captured, where a tap of
  // esc goes to the machine and the hold is the exit the browser reserves.
  // without the lock a tap leaves as usual.
  const [escHint, setEscHint] = useState<'app' | 'browser' | null>(null);
  // stable, or every stats tick re-renders the stage and restarts the timer.
  const hideEscHint = useCallback(() => setEscHint(null), []);
  // windowed, every key — tab too — goes to the machine. the way out is told
  // to a screen reader only: on screen it was noise.
  const leaveHintId = useId();
  // a view-only session captures nothing, so its keys never leave the page.
  const capture = swoopInputCapture(session);
  // fullscreen leaves the mouse free unless the session bar's toggle says otherwise
  const mouseCapture = useSyncExternalStore(subscribeMouseCapture, readMouseCapture, mouseFree);

  // escape twice hands the keyboard to the page, which keeps it until focus is back in the stage
  const leftByKeyboard = useRef(false);

  useEffect(() => {
    if (!capture) return;
    return capture.onEscapeTwice(() => {
      leftByKeyboard.current = true;
      if (onLeave) onLeave();
      else stageRef.current?.blur();
    });
  }, [capture, onLeave, stageRef]);

  useEffect(() => {
    const syncLock = () => setLocked(document.pointerLockElement === stageRef.current);
    // the hint comes with an entry into fullscreen, not with a pointer lock change inside one
    const syncFullscreen = () => {
      syncLock();
      const on = document.fullscreenElement === stageRef.current;
      setFullscreen(on);
      if (!on) setEscHint(null);
      else if (isViewerApp()) setEscHint('app');
      else setEscHint(hasKeyboardLock() ? 'browser' : null);
    };
    document.addEventListener('pointerlockchange', syncLock);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('pointerlockchange', syncLock);
      document.removeEventListener('fullscreenchange', syncFullscreen);
    };
  }, [stageRef]);

  // keys only reach input capture while the stage holds focus, and it cannot
  // take focus on a click: input capture calls `preventDefault` on pointerdown
  // to keep the browser from starting a selection, which also suppresses the
  // default focus. so focus is taken explicitly, here and on first picture, and
  // by a connected tab brought to front.
  useEffect(() => {
    if (active && state === 'connected') stageRef.current?.focus();
  }, [active, state, stageRef]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent) => {
      const stage = stageRef.current;
      // the phone keyboard's field is in the stage, and a tap on the picture keeps it typing
      if (!stage?.contains(document.activeElement)) stage?.focus();
      // a finger has no pointer to capture
      if (event.pointerType === 'touch') return;
      // escape drops pointer lock but leaves fullscreen, and the toolbar is off
      // screen at that point — a click is the way back in.
      if (fullscreen && !locked && mouseCapture) void swoopInputCapture(session)?.requestPointerLock();
    },
    [fullscreen, locked, mouseCapture, session, stageRef],
  );

  // a click on the bar, a menu closing or the window dragged by its bar leaves
  // the keyboard with the page: no key reaches the machine, and tab walks the
  // bar. the mouse back over the picture brings the keyboard with it, unless
  // something holds it on purpose or this session's tab is behind another.
  const onPointerMove = useCallback(() => {
    const stage = stageRef.current;
    if (!active || !capture || !stage || leftByKeyboard.current) return;
    const held = document.activeElement;
    if (stage.contains(held) || held?.closest(HOLDS_KEYBOARD)) return;
    stage.focus({ preventScroll: true });
  }, [active, capture, stageRef]);

  const windowedCapture = capture !== null && !fullscreen;
  const captureHint = state === 'connected' && fullscreen && !locked && mouseCapture;
  // a stall recovery speaks for the stage until the page is connecting again.
  const recovering = stall === 'reattaching' || stall === 'reconnecting';
  // an ended or failed session is not connecting: it says why, and the way on.
  const settled = state === 'ended' || state === 'error';
  // a machine that said it is restarting speaks for the stage, unless the network is the problem.
  const restartNotice = restarting && !noPath && state !== 'connected' && stall === 'none';
  const swoopOff = refusal === 'swoop_disabled';
  // only a refused create sets this (a refused lease ends as ended, on its own sentence): the session never started.
  const noSwoopAccess = refusal === 'capability_missing';
  // the site's plan leaves swoop out, so its switch would not help and an upgrade would.
  const planLocked = refusal === 'plan_required';
  // the picture behind a stall notice is the frozen frame, so it sits on a wash of the stage.
  const washed = `${NOTICE} bg-swoop-stage/80`;

  return (
    // touch-none: a drag is the machine's, never a page pan, and android's
    // pull-to-refresh must not reload the page mid-session. select-none and no
    // callout: a hold is the magnifier's, not a text selection or ios's
    // save-image sheet. `dark` scopes the
    // night palette to the stage in both themes: it is a video surface, not
    // chrome, so its overlays read the same over any picture and on the black
    // of fullscreen. the letterbox and hints follow the page instead: mid grey
    // by day, the night page at night.
    <div
      ref={stageRef}
      data-testid="swoop-stage"
      tabIndex={-1}
      role={capture ? 'application' : undefined}
      aria-label={capture ? 'remote screen' : undefined}
      aria-describedby={windowedCapture ? leaveHintId : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onFocus={() => {
        leftByKeyboard.current = false;
      }}
      className="dark relative h-full w-full overflow-hidden bg-swoop-stage outline-none touch-none overscroll-none select-none [-webkit-touch-callout:none] [&:fullscreen]:bg-black"
    >
      {/* the area is in flow, so the phone keyboard's padding on the stage shrinks it. the
          video's box is useSwoopView's alone: max-w-none keeps preflight's max-width off it */}
      <div ref={areaRef} data-testid="swoop-area" className="relative h-full w-full">
        <video ref={videoRef} muted playsInline className="absolute max-w-none object-fill" aria-label="remote screen" />
        <canvas ref={canvasRef} aria-hidden className="pointer-events-none absolute inset-0 size-full" />
      </div>
      {recovering && (
        <p role="status" className={washed}>
          <Loader2 className="size-6 animate-spin" aria-hidden />
          {stall === 'reattaching' ? 'picture stalled — restarting the picture' : 'picture stalled — reconnecting'}
        </p>
      )}
      {stall === 'frozen' && (
        // the session is still up; only the automatic recovery has stopped.
        <p role="alert" className={washed}>
          the picture froze
          <span className={NOTICE_DETAIL}>
            it kept freezing, so swoop stopped fixing it on its own. reconnect from the bar to try again.
          </span>
        </p>
      )}
      {restartNotice && (
        <p role="status" className={NOTICE}>
          <Loader2 className="size-6 animate-spin" aria-hidden />
          machine is restarting
          <span className={NOTICE_DETAIL}>swoop reconnects when it&apos;s back.</span>
        </p>
      )}
      {linkLost && state === 'connected' && stall === 'none' && (
        <p role="status" className={washed}>
          <Loader2 className="size-6 animate-spin" aria-hidden />
          connection lost
          <span className={NOTICE_DETAIL}>trying to reach this machine again.</span>
        </p>
      )}
      {!restartNotice && state !== 'connected' && !settled && stall === 'none' && (
        <p role="status" className={`${NOTICE} px-4 text-center`}>
          <Loader2 className="size-6 animate-spin" aria-hidden />
          {noPath ? (
            <>
              can&apos;t reach this machine from your network
              <span className={NOTICE_DETAIL}>{noPathDetail(noPath)}</span>
            </>
          ) : state === 'connecting' ? (
            <WaitingForPicture displayStatus={displayStatus} />
          ) : 'connecting'}
        </p>
      )}
      {!restartNotice && settled && stall === 'none' && (
        <p role="alert" className={`${NOTICE} px-4 text-center`}>
          {state === 'ended' ? 'session ended' : noSwoopAccess ? "you can't use swoop on this site" : error}
          {state === 'ended' && error && <span className={NOTICE_DETAIL}>{error}</span>}
          {/* clamped: a raw detail runs to 500 characters, and the way back must stay on screen; the logs page has it whole */}
          {endDetail && (
            <span className={`${NOTICE_DETAIL} line-clamp-3 break-words`}>{failureCause(endDetail) ?? endDetail}</span>
          )}
          {/* a session that failed after finding no path keeps saying which network to look at */}
          {noPath && <span className={NOTICE_DETAIL}>{noPathDetail(noPath)}</span>}
          {retryIn !== null && <span className={NOTICE_DETAIL}>reconnecting in {retryIn} s…</span>}
          {swoopOff && (
            <span className={NOTICE_DETAIL}>
              {settingsHref ? 'turn it on in swoop settings.' : 'ask a site owner or admin to turn it on.'}
            </span>
          )}
          {planLocked && (
            <span className={NOTICE_DETAIL}>
              {upgradeHref ? 'swoop is part of core.' : 'swoop is part of core. ask the site owner to upgrade.'}
            </span>
          )}
          {noSwoopAccess && (
            <span className={NOTICE_DETAIL}>a site owner or admin sets who can watch and control. ask one of them.</span>
          )}
          {/* text lines carry leading above and below their ink and the buttons' edge does not,
              so the same gap reads 7px tighter there; measured at these sizes. in owlette swoop a
              notice can have no button at all, and the empty row then takes no room */}
          <span className="pointer-events-auto mt-[7px] flex gap-2 empty:hidden">
            {onTryAgain && (
              <Button type="button" size="sm" onClick={onTryAgain}>
                try again
              </Button>
            )}
            {signInHref && (
              <Button asChild size="sm">
                <Link href={signInHref}>sign in again</Link>
              </Button>
            )}
            {swoopOff && settingsHref && (
              <Button asChild size="sm">
                <Link href={settingsHref}>open swoop settings</Link>
              </Button>
            )}
            {planLocked && upgradeHref && (
              <Button asChild size="sm">
                <Link href={upgradeHref}>upgrade</Link>
              </Button>
            )}
            {!inApp && (
              <Button asChild variant="outline" size="sm">
                <Link href="/dashboard">back to dashboard</Link>
              </Button>
            )}
          </span>
        </p>
      )}
      {(escHint === 'app' || captureHint) && (
        // one column, so the two never overlap while the pointer lock is on its way
        <div className="pointer-events-none absolute inset-x-0 top-4 flex flex-col items-center gap-2">
          {escHint === 'app' && <FullscreenHint onDone={hideEscHint} />}
          {captureHint && <p className="text-center text-xs text-swoop-stage-ink">click to capture the mouse</p>}
        </div>
      )}
      {state === 'connected' && escHint === 'browser' && (
        <Hint onDone={hideEscHint}>hold esc for two seconds to leave fullscreen</Hint>
      )}
      {windowedCapture && (
        <span id={leaveHintId} className="sr-only">
          press escape twice to leave the remote screen
        </span>
      )}
      {children}
    </div>
  );
}
