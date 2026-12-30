'use client';

/**
 * one swoop session, from the session-create POST to the last teardown.
 *
 * this hook is the page's only moving part, and it is deliberately the only
 * place that knows the order the wave-3 client pieces go together:
 *
 *   identity (dtls certificate) → session-create → signaling → peer →
 *   receiver + presenter → features
 *
 * the parts that are easy to get wrong, all of them measured or decided
 * upstream rather than derived here:
 *
 * - **the certificate comes first.** a viewer token carries the browser's dtls
 *   fingerprint, so the api needs it in the create body — before any peer
 *   traffic and before any offer.
 * - **`video/receiver.ts` owns the `<video>` element**, the single
 *   `requestVideoFrameCallback` chain and `jitterBufferTarget`. this hook hands
 *   it the element and never touches any of the three. in chrome
 *   `jitterBufferTarget` is a *minimum*, not a target: a non-zero value only
 *   raises the playout floor, and 250 would have tripled the 31 ms the lan row
 *   measured.
 * - **the viewer token reaches the host as the first frame on
 *   `swoop-control`**, because the `offer` message has no field for it.
 *   `peer.ts` does that through `leaseToken`; §10's renewal is the same path.
 *   the host sends nothing until that first lease verifies, so the grant
 *   carries it, and it is presented when the channel opens (`firstLease`).
 *   from a server whose grant has none it is asked for as soon as the peer
 *   connection exists, unless the reconnect ladder started the run; every
 *   other token comes from `mintViewerToken`.
 * - **a refused websocket upgrade is invisible here.** it arrives as close 1006
 *   with nothing in it, so "the room was full" and "the room is not the one you
 *   were given" are indistinguishable. every failure message below says what
 *   happened, never why it guesses it happened.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import {
  SWOOP_FEATURES,
  swoopFeedback,
  type SwoopDetach,
  type SwoopLease,
  type SwoopSession,
} from '@/lib/swoop/features';
import type { SwoopFeedbackDiagnostics } from '@/lib/swoop/feedback';
import { leaseFailure, SwoopLeaseRefused } from '@/lib/swoop/lease';
import { createSwoopIdentity, createSwoopPeer, type SwoopNoPath, type SwoopPeer } from '@/lib/swoop/peer';
import { backoffDelayMs, isPlanRefusal, isTransientEnd, isWithdrawal } from '@/lib/swoop/backoff';
import { MACHINE_FAILURE_REASONS, machineFailureCopy, machineFailureStops } from '@/lib/swoop/machineFailure';
import { probeClientCaps } from '@/lib/swoop/clientCaps';
import { clearThisMachine, markThisMachine } from '@/lib/swoop/thisMachine';
import { readContinuity, writeContinuity } from '@/lib/swoop/continuityStore';
import { readCodecChoice, writeCodecChoice } from '@/lib/swoop/codecStore';
import { avoidsDirect, setAvoidsDirect } from '@/lib/swoop/routeStore';
import {
  base64UrlDecode,
  type SignalingMessage,
  type SwoopChannel,
} from '@/lib/swoop/protocol';
import {
  createSwoopSignaling,
  type SwoopSignaling,
  type SwoopSignalStatus,
} from '@/lib/swoop/signaling';
import {
  createPresenter,
  type PresenterStats,
  type SwoopPresenter,
} from '@/lib/swoop/video/presenter';
import {
  SwoopReceiver,
  type FrameObservation,
  type SwoopReceiverDiagnostics,
} from '@/lib/swoop/video/receiver';
import {
  classifyStall,
  createStallDetector,
  type InboundVideoStats,
  type StallAction,
  type StallKind,
  type StallTick,
  type SwoopStallReport,
} from '@/lib/swoop/video/stall';
import {
  stepUpRefusal,
  SwoopStepUpError,
  type SwoopStepUpAnswer,
  type SwoopStepUpProof,
} from '@/lib/swoop/stepUp';
// type-only: mfaFactors.server.ts is Admin-SDK code that must never reach the client bundle
import type { MfaFactorInventory } from '@/lib/mfaFactors.server';
import { isViewerApp } from '@/lib/swoop/viewerApp';
import type { FirstDisplay } from '@/lib/swoop/pickerDisplays';
import { smoothActive } from '@/hooks/useSwoopView';

/**
 * the reconnect ladder: 2 s, 4 s, … 30 s between sessions, reset after one
 * held for `RETRY_RESET_MS`. five minutes, not thirty seconds: every attempt
 * spawns a streamer on the machine, whose own ceiling is five spawns in ten
 * minutes, and a host that comes up for a minute and drops used to reset the
 * ladder to 2 s each time and burn that ceiling on its own (b4a, 2026-09-25).
 */
const RETRY_LADDER = { baseMs: 2000, capMs: 30000 };
const RETRY_RESET_MS = 5 * 60 * 1000;

/**
 * how long a machine may leave every offer unanswered, with no picture, before
 * the tab stops asking. a machine whose streamer fails before it answers is
 * otherwise asked again every 45 s for as long as the tab is open (bryant
 * place's m5 max, two hours, 2026-10-12); a slow path off the lan still gets a
 * picture within a few tries (davor, amber-opal), so this is time, not tries.
 */
const HOST_SILENT_LIMIT_MS = 10 * 60 * 1000;
const HOST_SILENT_FINAL =
  'this machine has not answered for ten minutes, so swoop stopped trying. check that it is on the network; on a Mac, the owlette app must be running and macOS may be asking someone to allow screen recording.';

/**
 * a machine's own end of a session that never showed a picture, as its record
 * carries it: its agent refused to start the streamer, or the streamer exited
 * before it answered. nothing is said on the wire for either, so the record is
 * read while the picture is awaited. `host_exit` is a refusal or an exit this
 * page has no sentence for, the agent's start backoff after a crash among
 * them. every other reason a record ends on reaches the page some other way:
 * a bye, a refused lease, or this page's own end.
 */
const MACHINE_ENDS: ReadonlySet<string> = new Set(['host_exit', 'error', ...MACHINE_FAILURE_REASONS]);
const MACHINE_DID_NOT_START = 'this machine could not start the session.';

/**
 * when the record is read while a run waits for its picture, from the moment
 * it starts connecting. an agent holds its next start back for seconds after
 * its streamer crashed, which is when the page asks again: the refusal was on
 * the record within a second, and the page sat out the peer's twenty-second
 * answer timer on it (tec-b4a, 2026-11-29: a display mode change, 31 s to the
 * next picture). three reads and no more: the record route allows a person
 * twenty requests a minute, leases and the other record reads included.
 */
const RECORD_WATCH_AT_MS = [2_500, 6_000, 12_000];

/** what someone a revocation was for is told when the api refuses their way back in. */
const ACCESS_REMOVED = 'your access to this machine was removed.';

/** told to the one a kick was for, who may rejoin. */
const KICKED = 'a site admin took you out of this session.';

/** a machine removed from the site, or one that left it from its own tray: there is nothing to reconnect to. */
const LEFT_SITE = 'this machine has left the site.';

/**
 * a frozen or missing picture is replaced with a new session on its own at
 * most this often. past it a new session has not held, so the operator
 * decides: a frozen picture's session stays up, and one that never showed a
 * picture fails. a loop of new sessions would only spend the machine's
 * streamer spawns. a reattach is cheap and never counts.
 */
const STALL_RECOVERY_CAP = 2;
const STALL_RECOVERY_WINDOW_MS = 10 * 60 * 1000;
/** how long a reattached element has to show a frame before the session is replaced. */
const REATTACH_GRACE_MS = 2000;

/**
 * how long the first picture may take to show once the machine is heard
 * sending it, with the link up and the tab in front; past it the session is
 * replaced as a frozen picture's is, under the same cap. a frame record on
 * `swoop-meta` goes out only for a frame written to the track, the first of
 * them a recovery point, so a healthy picture shows within a second or two of
 * it. 2026-12-04: the machine sent 60 fps for six minutes into a page that
 * showed nothing, and a second session showed the picture.
 */
const FIRST_PICTURE_MS = 10_000;
/**
 * and how long, from the link coming up, while the machine has sent no frame
 * at all: a Windows machine whose display is asleep sends its first one 18 to
 * 77 s in until its streamer wakes the display itself, and a picture on its
 * way must not be cut off by a reconnect.
 */
const FIRST_PICTURE_SILENT_MS = 90_000;
const NO_FIRST_PICTURE = 'no picture showed from this machine, so swoop stopped trying. reconnect from the bar to try again.';

/**
 * how long the machine has to answer a ping once the page is back on screen.
 * a phone freezes the page of an app that is left, the link with it, and the
 * machine lets a viewer that silent go, so what comes back is often a dead
 * picture. the pong watchdog took eight seconds to say so and the ladder a
 * few more, after every look at another app (android chrome, 2026-12-26).
 */
const RETURN_ANSWER_MS = 3_000;

/**
 * how long after the machine's first answer a session with no media path is
 * replaced by a fresh one, once. a path over the relay is up within seven
 * seconds; a machine still starting can answer before it knows the servers its
 * own candidates come from, and that session never finds one (tec-mba from a
 * phone on mobile data, 2026-12-30). the next joins the same streamer, which
 * knows them by then, and is given the peer's own `NO_PATH_MS`.
 */
const FIRST_NO_PATH_MS = 10_000;

/**
 * how old the first lease may be when `swoop-control` opens, whether the grant
 * carried it or it was asked for at the grant. a viewer token lives 60 s
 * (PROTOCOL.md §8), and its age is counted from the ask that brought it rather
 * than the mint, so the host still has 15 s or more to verify it.
 */
const PREFETCHED_LEASE_MS = 45_000;

/**
 * how far the page has got. `ended` and `error` count down to the next session
 * while `retryIn` is set, and otherwise wait for the operator.
 */
export type SwoopSessionState =
  | 'idle'
  | 'authorizing'
  | 'connecting'
  | 'connected'
  | 'ended'
  | 'error';

/**
 * what the page is doing about a frozen or missing picture: nothing,
 * reattaching the element, waiting on the reconnect that replaces the session,
 * or nothing more, because `STALL_RECOVERY_CAP` was reached: a frozen
 * picture's session stays up and the operator decides (a missing picture's
 * fails instead, back at `none`).
 */
export type SwoopStallRecovery = 'none' | 'reattaching' | 'reconnecting' | 'frozen';

export interface SwoopStallStats {
  recovery: SwoopStallRecovery;
  /** stalls declared in this tab. */
  episodes: number;
  /** where the last one died. */
  kind: StallKind | null;
}

export interface SwoopStats {
  signal: SwoopSignalStatus;
  presenter: PresenterStats;
  receiver: SwoopReceiverDiagnostics;
  /**
   * the most recently presented frame with its host stamps — the overlay's
   * per-stage breakdown, sampled on this hook's timer rather than re-rendering
   * the page sixty times a second.
   */
  frame: FrameObservation | null;
  /** the feedback loop's numbers, including the measured app-level rtt. */
  feedback: SwoopFeedbackDiagnostics | null;
  /** when the lease currently held lapses; 0 before one exists. */
  leaseExpiresAt: number;
  /** whether the path under the session is up. the feedback above is its last word when it is not. */
  linkUp: boolean;
  stall: SwoopStallStats;
}

export interface SwoopStepUpControls {
  required: boolean;
  /** the account's second factors; none at all means it cannot take control. */
  factors: MfaFactorInventory;
  /** settles once the create it rides on answers; rejects with what to say in the dialog. */
  submitProof: (answer: SwoopStepUpAnswer) => Promise<void>;
  cancel: () => void;
  /** the operator cancelled the step-up, and the page waits on them to try again. */
  cancelled: boolean;
}

export interface UseSwoopSession {
  state: SwoopSessionState;
  error: string | null;
  /** the api's code when it refused the session for good, such as `swoop_disabled`; the stage explains it. */
  refusal: string | null;
  /** what the machine said went wrong, in its own words, when `error` is its failure and it said anything. */
  endDetail: string | null;
  stats: SwoopStats;
  /**
   * the live session, once the peer is up. this is what every toolbar, menu and
   * overlay a later wave adds talks to, so none of them needs the page or this
   * hook changed to reach the control channel.
   */
  session: SwoopSession | null;
  /**
   * the element the receiver attaches the track to. gate g1 chose the rtp media
   * track, so this is a `<video>` — not the canvas arm A would have drawn into.
   */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** smooth scaling's canvas, over the video; the presenter draws on it. */
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** the surface input capture binds to; it wraps the video. */
  stageRef: RefObject<HTMLDivElement | null>;
  stepUp: SwoopStepUpControls;
  /** end the session and stop the streamer. */
  end: () => void;
  /** a fresh session to the same machine, from the ended or failed state. */
  reconnect: () => void;
  /**
   * seconds until the next automatic reconnect, or null when none is due: a
   * session that ended for a reason that was not a decision is started
   * again on a ladder, and the operator can reconnect now instead.
   */
  retryIn: number | null;
  /** set while connecting finds no media path between this browser and the machine; see `NO_PATH_MS`. */
  noPath: SwoopNoPath | null;
  /** the machine said it is restarting or updating, and the reconnects are waiting for it. */
  restarting: boolean;
  /** the api no longer takes this browser's sign-in, so the way on is signing in again. */
  signedOut: boolean;
}

/** how a session's record says it ended: why, whom a revocation was for, and the machine's own words. */
interface RecordedEnd {
  reason: string;
  endedFor: string | null;
  detail: string | null;
}

/**
 * what the api answers someone whose own access went, to a record read or to
 * the ask that would bring them back: removed from the site (the site
 * wrapper's 404), an account deleted, or a demotion where plain members may
 * not watch.
 */
const REVOKED_REFUSALS: ReadonlySet<string> = new Set(['not_found', 'user_inactive', 'members_may_not_watch']);

/**
 * whom a kill was for, read off its record. one streamer serves everyone on the
 * machine and cannot drop one viewer, so a revocation or a kick ends the
 * session for all of them, and the record names whom it was for. a record this
 * user may no longer read is a revocation of them. a record that names nobody
 * is the decision a kill always was.
 */
function killedFor(ended: RecordedEnd | 'refused' | null, uid: string | null): 'me' | 'another' | 'nobody' {
  if (ended === 'refused') return 'me';
  if (ended === null || (ended.reason !== 'revoked' && ended.reason !== 'kicked') || ended.endedFor === null) {
    return 'nobody';
  }
  return ended.endedFor === uid ? 'me' : 'another';
}

/** whether the record says this user was kicked from it: their access is intact, so only the record stops them. */
const kickedMe = (ended: RecordedEnd | 'refused' | null, uid: string | null): boolean =>
  uid !== null && ended !== null && ended !== 'refused' && ended.reason === 'kicked' && ended.endedFor === uid;

/**
 * whether the record says the machine left the site: its removal ends its
 * sessions as `machine_removed`, and its agent byes its viewers as it unpairs,
 * the way a service stopping to come back does.
 */
const leftTheSite = (ended: RecordedEnd | 'refused' | null): boolean =>
  ended !== null && ended !== 'refused' && ended.reason === 'machine_removed';

interface SessionGrant {
  sid: string;
  viewerId: string;
  ctl: boolean;
  viewerJwt: string;
  /** the first lease, minted beside `viewerJwt`; absent from an older server, whose page asks the lease route. */
  leaseJwt?: string;
  k: string;
  iceServers: RTCIceServer[];
  signalUrl: string;
  /** the LEASE expiry, not the 60 s life of the jwt beside it. */
  expiresAt: number;
  /**
   * a control session's continuity token: presented on this tab's next mint
   * in place of a passkey. kept for the tab's life (`continuityStore.ts`), so
   * a reload keeps it and a new tab does not have it.
   */
  continuity?: string;
}

const EMPTY_STATS: SwoopStats = {
  signal: 'idle',
  presenter: {
    width: 0,
    height: 0,
    presentedFrames: 0,
    gaps: 0,
    duplicates: 0,
    displayPhaseMs: null,
    scaling: 'standard',
    smoothEstimateMs: null,
  },
  receiver: {
    framesObserved: 0,
    metaRecords: 0,
    metaDropped: {},
    unjoinableFrames: 0,
    unmatchedHostRecordsDropped: 0,
    unmatchedClientFramesDropped: 0,
    jitterBufferTargetApplied: null,
    requestVideoFrameCallback: false,
    rvfcCallbacks: 0,
    codec: null,
  },
  frame: null,
  feedback: null,
  leaseExpiresAt: 0,
  linkUp: true,
  stall: { recovery: 'none', episodes: 0, kind: null },
};

/**
 * how long a session record read may take. a bye is settled off it before the
 * run ends, so a read that hangs must not leave the page on a frozen picture.
 */
const RECORD_READ_MS = 5_000;

/** how often the overlay's numbers are resampled. */
const STATS_INTERVAL_MS = 1000;

export function useSwoopSession(
  siteId: string,
  machineId: string,
  options?: {
    control?: boolean;
    /** whether this session is the session tab in front (`SwoopSession.isActive`). */
    active?: boolean;
    /** the display this mount's first session starts on (`SwoopSession.firstDisplay`). */
    firstDisplay?: FirstDisplay | null;
  },
): UseSwoopSession {
  const control = options?.control ?? true;
  const active = options?.active ?? true;
  // the runs' closures read it here, and each change is told to the listeners once
  const activeRef = useRef(active);
  const activeListenersRef = useRef(new Set<(active: boolean) => void>());
  useEffect(() => {
    if (activeRef.current === active) return;
    activeRef.current = active;
    for (const listener of [...activeListenersRef.current]) listener(active);
  }, [active]);
  // read once: a reconnect starts where the picture is, not where the page first asked
  const firstDisplayRef = useRef(options?.firstDisplay);
  const { mfaFactors, user } = useAuth();
  // a run's callbacks outlive the render they were made in, so they read whose page this is here
  const uid = user?.uid ?? null;
  const uidRef = useRef(uid);
  useEffect(() => {
    uidRef.current = uid;
  }, [uid]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [state, setState] = useState<SwoopSessionState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [endDetail, setEndDetail] = useState<string | null>(null);
  const [stats, setStats] = useState<SwoopStats>(EMPTY_STATS);
  const [stepUpRequired, setStepUpRequired] = useState(false);
  const [stepUpCancelled, setStepUpCancelled] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [session, setSession] = useState<SwoopSession | null>(null);
  const [noPath, setNoPath] = useState<SwoopNoPath | null>(null);
  // bumping this is what re-runs the sequence after a step-up ceremony.
  const [attempt, setAttempt] = useState(0);
  // the automatic reconnect: when it is due, and which rung of the ladder it
  // is on. the rung resets once a session has held for `RETRY_RESET_MS`.
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const retryIn = retryAt === null ? null : Math.max(0, Math.ceil((retryAt - now) / 1000));
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // the session the ladder is retrying from: its record says whether the
  // machine ended it for a reason a retry cannot fix.
  const lastSidRef = useRef<string | null>(null);
  // the last session was ended by a revocation of this user, so the api
  // refusing the ask that would bring them back is that, said plainly.
  const revokedRef = useRef(false);
  // bumped whenever the ladder is cleared, so a record read still in flight
  // when the operator reconnects or ends cannot act on a run it no longer owns.
  const retryGenRef = useRef(0);
  // the next run is the ladder's own, not the first or one somebody asked for;
  // see `prefetchLease`. the run reads it once and clears it.
  const automaticRef = useRef(false);
  // how the session before this one ended at the machine's hand, for the
  // reasons that stop the ladder only on the second in a row.
  const lastMachineFailureRef = useRef<string | null>(null);
  // when this tab last replaced a frozen picture's session on its own; see `STALL_RECOVERY_CAP`.
  const stallReconnectsRef = useRef<number[]>([]);
  // when the machine first left an offer unanswered since its last picture; see `HOST_SILENT_LIMIT_MS`.
  const silentSinceRef = useRef<number | null>(null);
  // the machine said it was going away to come back, and no picture has shown since.
  const [restarting, setRestarting] = useState(false);

  const setStall = useCallback((patch: Partial<SwoopStallStats>) => {
    setStats((prev) => ({ ...prev, stall: { ...prev.stall, ...patch } }));
  }, []);

  // the proof is held in a ref, never in state: state lands in a devtools
  // snapshot and a live second-factor proof has no business being there.
  const proofRef = useRef<SwoopStepUpProof | null>(null);
  const endRef = useRef<(reason: string, message?: string) => void>(() => {});
  // the live run, let go of without a DELETE; a no-op once it has ended.
  const abandonRef = useRef<() => void>(() => {});
  const stoppedRef = useRef(false);
  /**
   * the page left the screen with a picture up, and the session has not been
   * heard from since it came back. its end waits for no rung: the person is
   * looking, and it was the page that went away, not the machine. good for one
   * retry, so a machine that keeps failing is still asked on the ladder.
   */
  const leftLiveRef = useRef(false);
  /** a session with no path was replaced, and no picture has shown since. */
  const noPathReplacedRef = useRef(false);

  // the dialog's answer in flight: the create it rides on settles it, and the
  // dialog stays open until then, so a refusal is said there and not on a page.
  const answerRef = useRef<{ resolve: () => void; reject: (err: Error) => void } | null>(null);
  const settleAnswer = useCallback((refusal?: string) => {
    const answer = answerRef.current;
    answerRef.current = null;
    if (!answer) return;
    if (refusal === undefined) answer.resolve();
    else answer.reject(new SwoopStepUpError(refusal));
  }, []);

  const submitProof = useCallback(
    (answer: SwoopStepUpAnswer) =>
      new Promise<void>((resolve, reject) => {
        // a window opened in the browser is the server's to find: that retry sends no proof
        proofRef.current = 'kind' in answer ? null : answer;
        answerRef.current = { resolve, reject };
        // exactly one retry, never a loop: a refused one is said in the dialog,
        // and the operator decides again.
        setAttempt((n) => n + 1);
      }),
    [],
  );

  const cancel = useCallback(() => {
    // a check still in flight is let go of: its run is torn down, so a create
    // that hangs never holds the dialog open
    const inFlight = answerRef.current !== null;
    settleAnswer();
    stoppedRef.current = true;
    setRestarting(false);
    setStepUpRequired(false);
    setStepUpCancelled(true);
    setState('ended');
    if (inFlight) setAttempt((n) => n + 1);
  }, [settleAnswer]);

  /**
   * a fresh session to the same machine from the ended or failed state. the
   * effect below keys on `attempt`, so bumping it tears the old run down and
   * starts a new one; the step-up proof is not reused (a new session is a new
   * ceremony if the window has closed).
   */
  const clearRetry = useCallback(() => {
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
    retryGenRef.current += 1;
    setRetryAt(null);
  }, []);

  const startNext = useCallback((automatic = false) => {
    clearRetry();
    automaticRef.current = automatic;
    stoppedRef.current = false;
    leftLiveRef.current = false;
    proofRef.current = null;
    setError(null);
    setEndDetail(null);
    setStepUpRequired(false);
    setStepUpCancelled(false);
    setSignedOut(false);
    // a stall recovery ends here: from now on the page is simply connecting.
    setStall({ recovery: 'none' });
    setState('connecting');
    setAttempt((n) => n + 1);
  }, [clearRetry, setStall]);

  /**
   * the operator's reconnect. it may come from a live session whose picture
   * kept freezing, which is let go of first without a DELETE: that would spend
   * this tab's continuity, and the new session would ask for the second factor
   * again. it is a fresh start, so the stall cap is too.
   */
  const reconnect = useCallback(() => {
    stallReconnectsRef.current = [];
    silentSinceRef.current = null;
    noPathReplacedRef.current = false;
    abandonRef.current();
    startNext();
  }, [startNext]);

  /**
   * why the machine ended `sid`, when its record says it did: the agent posts
   * a refusal to start or the streamer's exit reason as `session_ended`, and
   * this is the page's only view of it — a host that never dialled in, or
   * died before it answered, said nothing on the wire. null when the record
   * is live, gone or unreadable: all of those are the ladder's to retry.
   * `refused` when the api will not show it to this user for a reason their own
   * access going causes (`REVOKED_REFUSALS`).
   */
  const recordedEnd = useCallback(
    async (sid: string | null): Promise<RecordedEnd | 'refused' | null> => {
      if (sid === null) return null;
      const reading = new AbortController();
      const timer = setTimeout(() => reading.abort(), RECORD_READ_MS);
      try {
        const res = await fetch(
          `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions/${encodeURIComponent(sid)}`,
          { signal: reading.signal },
        );
        if (res.status === 403 || res.status === 404) {
          const problem = (await res.json().catch(() => ({}))) as { code?: unknown };
          return typeof problem.code === 'string' && REVOKED_REFUSALS.has(problem.code) ? 'refused' : null;
        }
        if (!res.ok) return null;
        const body = (await res.json()) as {
          data?: { state?: unknown; endReason?: unknown; endedFor?: unknown; endDetail?: unknown };
        };
        const data = body.data;
        return data?.state === 'ended' && typeof data.endReason === 'string'
          ? {
              reason: data.endReason,
              endedFor: typeof data.endedFor === 'string' ? data.endedFor : null,
              detail: typeof data.endDetail === 'string' ? data.endDetail : null,
            }
          : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    [siteId, machineId],
  );

  /** a retry that is due: the record's word first, then the next session or the stop it says. */
  const retryNow = useCallback(() => {
    retryTimerRef.current = null;
    const gen = retryGenRef.current;
    void recordedEnd(lastSidRef.current).then((ended) => {
      // the operator reconnected or ended while the record was being read
      if (gen !== retryGenRef.current) return;
      // the countdown stands through the read: with none, the page reads as
      // over, and owlette swoop left for its picker before the retry began.
      setRetryAt(null);
      if (stoppedRef.current) return;
      const recorded = ended === null || ended === 'refused' ? null : ended;
      const reason = recorded?.reason ?? null;
      const previous = lastMachineFailureRef.current;
      lastMachineFailureRef.current = reason;
      // a kick of this user stops a page that missed its bye, already between sessions
      const kicked = kickedMe(ended, uidRef.current);
      const why = leftTheSite(ended)
        ? LEFT_SITE
        : kicked
          ? KICKED
          : reason !== null && machineFailureStops(reason, previous, recorded?.detail)
            ? machineFailureCopy(reason, recorded?.detail)
            : null;
      if (reason === null || why === null) {
        startNext(true);
        return;
      }
      if (kicked) lastSidRef.current = null;
      stoppedRef.current = true;
      setRestarting(false);
      setStall({ recovery: 'none' });
      setRefusal(reason);
      // only the machine's own end carries a detail: a kick or a removal is written without one
      setEndDetail(recorded?.detail ?? null);
      setError(why);
      setState('error');
    });
  }, [recordedEnd, startNext, setStall]);

  /** the retry `leftLiveRef` is good for: at once, and as connecting rather than as a session that ended. */
  const retryOnReturn = useCallback(() => {
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
    leftLiveRef.current = false;
    setRetryAt(null);
    setError(null);
    setState('connecting');
    retryNow();
  }, [retryNow]);

  /**
   * the end of a session that was not a decision — a lost path, a host that
   * went away, a room that closed — is the start of the next one, after a
   * delay that grows with each attempt. an operator who ended it, an admin
   * who killed it, an api that refused it, and a machine that said why it
   * cannot show a picture are decisions, and stop here. the machine's word
   * is read when the retry is due, not at the end: its agent posts it after
   * the streamer is gone, and the delay is what lets it land.
   */
  const scheduleReconnect = useCallback(() => {
    if (stoppedRef.current || retryTimerRef.current !== null) return;
    retryAttemptRef.current += 1;
    if (leftLiveRef.current && document.visibilityState === 'visible') {
      retryOnReturn();
      return;
    }
    const delay = backoffDelayMs(retryAttemptRef.current, RETRY_LADDER);
    setNow(Date.now());
    setRetryAt(Date.now() + delay);
    retryTimerRef.current = setTimeout(retryNow, delay);
  }, [retryNow, retryOnReturn]);

  // back on screen with the next session still waiting its rung.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (leftLiveRef.current && retryTimerRef.current !== null) retryOnReturn();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [retryOnReturn]);

  const end = useCallback(() => {
    clearRetry();
    // a deliberate end: the next session from this tab asks again.
    writeContinuity(siteId, machineId, null);
    endRef.current('closed');
    // between two sessions there is no run to say so, and `retryOnReturn` reads as connecting.
    setState((now) => (now === 'connecting' ? 'ended' : now));
  }, [clearRetry, siteId, machineId]);

  // owlette swoop fires this before it closes a swoop window, so the session ends with its DELETE.
  useEffect(() => {
    if (!isViewerApp()) return;
    window.addEventListener('owlette:close', end);
    return () => window.removeEventListener('owlette:close', end);
  }, [end]);

  // a machine still gone after this long is not restarting, and an offline one
  // is retried forever without ever reaching the silent limit that would say so.
  useEffect(() => {
    if (!restarting) return;
    const timer = setTimeout(() => setRestarting(false), HOST_SILENT_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [restarting]);

  // the countdown the page shows, once a second.
  useEffect(() => {
    if (retryAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  // a session that held for a while starts the next ladder from the bottom.
  useEffect(() => {
    if (state !== 'connected') return;
    const timer = setTimeout(() => {
      retryAttemptRef.current = 0;
    }, RETRY_RESET_MS);
    return () => clearTimeout(timer);
  }, [state]);

  useEffect(() => clearRetry, [clearRetry]);

  useEffect(() => {
    const automatic = automaticRef.current;
    automaticRef.current = false;
    if (!siteId || !machineId) return;
    if (stoppedRef.current) return;

    let disposed = false;
    // the step-up answer this run rides on: the dialog stays open, waiting on
    // its create, and no other run may settle it.
    const runAnswer = answerRef.current;
    const answersDialog = () => runAnswer !== null && answerRef.current === runAnswer;
    let signaling: SwoopSignaling | null = null;
    let peer: SwoopPeer | null = null;
    let receiver: SwoopReceiver | null = null;
    let presenter: SwoopPresenter | null = null;
    let statsTimer: ReturnType<typeof setInterval> | null = null;
    let reattachTimer: ReturnType<typeof setTimeout> | null = null;
    let recordWatch: ReturnType<typeof setTimeout>[] = [];
    let grant: SessionGrant | null = null;
    let leaseExpiresAt = 0;
    // the create route already minted one, good for 60 s. spend it on the first
    // dial rather than asking the lease route for a second.
    let pendingJwt: string | null = null;
    // the lease this run's peer presents first: the one the grant carried, or,
    // from a server that sends none, one asked for while the dial runs. the
    // host sends nothing until one verifies, and asked for only once
    // `swoop-control` opened, the route's round trip (about a second) stood in
    // front of the first picture. it binds this run's fingerprint, so no other
    // peer connection ever sees it, and it is taken once, used or not.
    let prefetchedLease: { fp: string; at: number; token: Promise<string | null> } | null = null;
    // this run ends on an unanswered offer; any other end starts `HOST_SILENT_LIMIT_MS` again.
    let silentEnd = false;
    // a kill's bye, or a restart's, is read off the record before the run ends
    // on it, and until then only the operator's own end may end it: a run that
    // left first would say how it ended, fullscreen and owlette swoop's window
    // with it, before it knew.
    let settling = false;

    const detachers: SwoopDetach[] = [];
    // the overlay's per-stage numbers come off one frame, resampled on the
    // stats timer; holding the newest here is cheaper than a second subscriber.
    let latestFrame: FrameObservation | null = null;
    const frameHandlers = new Set<(observation: FrameObservation) => void>();
    const channelHandlers = new Map<SwoopChannel, Set<(data: unknown) => void>>();
    const signalHandlers = new Set<(message: SignalingMessage) => void>();

    const sendOnChannel = (label: SwoopChannel, data: string): boolean => {
      const channel = peer?.channel(label);
      if (!channel || channel.readyState !== 'open') return false;
      channel.send(data);
      return true;
    };

    const teardown = (reason: string) => {
      if (disposed) return;
      disposed = true;
      if (statsTimer !== null) clearInterval(statsTimer);
      if (reattachTimer !== null) clearTimeout(reattachTimer);
      for (const timer of recordWatch) clearTimeout(timer);
      setSession(null);
      for (const detach of detachers.reverse()) {
        try {
          detach();
        } catch {
          // one feature failing to unwind must not stop the rest unwinding.
        }
      }
      presenter?.detach();
      receiver?.stop();
      peer?.close();
      signaling?.close(1000, reason);
      // only a deliberate end takes this viewer's seat out on the server. a
      // DELETE fans out into kills that can land on the next session, and
      // spends this tab's continuity, so a path that may come back sends
      // none, and nor does a run settling a bye: the machine ended it.
      if (grant && !settling && (reason === 'closed' || reason === 'unmounted')) {
        // best effort: this viewer's seat goes server-side, and the last one out
        // ends the record and stops the streamer over two independent paths, so
        // a lost beacon costs the user nothing. `viewerReason` is why this page
        // ended it — a caller cannot claim a host-recorded `endReason`, but the
        // audit trail needs the page's own.
        void fetch(
          `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions/${encodeURIComponent(grant.sid)}`,
          {
            method: 'DELETE',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endReason: 'closed', viewerReason: reason, viewerId: grant.viewerId }),
          },
        ).catch(() => undefined);
      }
      // a path that may come back says why instead, which writes one log line
      // and nothing more. the machine sees only its viewer's peer close, so
      // this is the one record of what ended it (tec-a4d, 2026-12-20: six
      // drops, none of them named).
      if (grant && isTransientEnd(reason)) {
        void fetch(
          `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions/${encodeURIComponent(grant.sid)}/end-report`,
          {
            method: 'POST',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              viewerId: grant.viewerId,
              reason,
              hidden: document.visibilityState === 'hidden',
            }),
          },
        ).catch(() => undefined);
      }
    };

    // the one way out of a run. it is torn down first, so none of its timers
    // or sockets outlive the end; then a path that may come back walks the
    // ladder, and a decision stops it along with any retry already due.
    const leave = (reason: string, next: 'ended' | 'error', message?: string) => {
      if (disposed || (settling && reason !== 'closed')) return;
      teardown(reason);
      if (!silentEnd) silentSinceRef.current = null;
      if (message !== undefined) setError(message);
      setState(next);
      // only the stall's own end leaves its notice up, for the reconnect it waits on.
      if (reason !== 'picture_stalled') setStall({ recovery: 'none' });
      if (isTransientEnd(reason)) {
        scheduleReconnect();
      } else {
        stoppedRef.current = true;
        setRestarting(false);
        clearRetry();
      }
    };

    // `transient` is the difference between a path that may come back and a
    // decision: the first schedules the next session, the second waits for
    // the operator.
    const fail = (message: string, transient: boolean) =>
      leave(transient ? 'start_failed' : 'refused', 'error', message);

    // the machine is no longer in the site: nothing will come back to reconnect to.
    const stopForMachineLeft = () => {
      if (!disposed) setRefusal('machine_removed');
      fail(LEFT_SITE, false);
    };

    /**
     * a bye that needs the record to say what it was: the run waits on the read
     * (`settling`) and goes on unless it ended meanwhile, and a record that says
     * the machine left the site stops it whatever the bye said.
     */
    const settleBye = (sid: string, then: (ended: RecordedEnd | 'refused' | null) => void) => {
      settling = true;
      void recordedEnd(sid).then((ended) => {
        // the operator ended, reconnected or left while it was read
        if (disposed) return;
        settling = false;
        if (leftTheSite(ended)) stopForMachineLeft();
        else then(ended);
      });
    };

    const finish = (reason: string, message?: string) => leave(reason, 'ended', message);
    endRef.current = finish;
    abandonRef.current = () => teardown('restart');

    // one ask of the lease route: what its answer means is the caller's to say.
    const askLease = async (fp: string): Promise<Response> => {
      if (!grant) throw new Error('swoop: no session to renew');
      return fetch(
        `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions/${encodeURIComponent(grant.sid)}/lease`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ viewerId: grant.viewerId, fp }),
        },
      );
    };

    const renewLease = async (fp: string): Promise<SwoopLease> => {
      const res = await askLease(fp);
      if (!res.ok) {
        const problem = (await res.json().catch(() => ({}))) as { code?: unknown };
        // the stage names a plan refusal and the way to upgrade; every other
        // withdrawal ends on the api's own sentence.
        if (isPlanRefusal(res.status, typeof problem.code === 'string' ? problem.code : null) && !disposed) {
          setRefusal('plan_required');
        }
        throw leaseFailure(res.status, problem);
      }
      const body = (await res.json()) as { data: SwoopLease };
      leaseExpiresAt = body.data.expiresAt;
      return body.data;
    };

    /**
     * one viewer jwt, for whoever asks next. the signaling socket mints one per
     * dial and the peer one for the lease it presents on `swoop-control`, when
     * the one asked for at the grant is gone (see `firstLease`); both come
     * through here, so a refusal is acted on in one place.
     */
    const mintViewerToken = async (fp: string): Promise<string> => {
      const spent = pendingJwt;
      if (spent) {
        pendingJwt = null;
        return spent;
      }
      try {
        return (await renewLease(fp)).viewerJwt;
      } catch (err) {
        // a withdrawal ends the session here rather than a lease later; any
        // other failure is the signalling ladder's to wait out.
        if (err instanceof SwoopLeaseRefused) finish('lease_refused', err.message);
        throw err;
      }
    };

    // asked for once per run, as soon as its peer connection exists. a failure
    // decides nothing here: `firstLease` asks again, and acts on that answer.
    // the ask shares a per-minute budget with the create, so a run the ladder
    // started on its own asks for no lease until `swoop-control` opens: on a
    // bad network a fast ladder must not spend the budget its own creates need.
    const prefetchLease = (fp: string) => {
      prefetchedLease = {
        fp,
        at: Date.now(),
        token: askLease(fp)
          .then(async (res) => {
            if (!res.ok) return null;
            const body = (await res.json()) as { data: SwoopLease };
            leaseExpiresAt = body.data.expiresAt;
            return body.data.viewerJwt;
          })
          .catch(() => null),
      };
    };

    /** the token the peer presents when `swoop-control` opens: the prefetched one while it is fresh. */
    const firstLease = async (fp: string): Promise<string> => {
      const prefetched = prefetchedLease;
      prefetchedLease = null;
      if (prefetched?.fp === fp) {
        const token = await prefetched.token;
        if (token !== null && Date.now() - prefetched.at < PREFETCHED_LEASE_MS) return token;
      }
      return mintViewerToken(fp);
    };

    // one ask: the api answers a control ask from someone who may only watch
    // with a watch session, so nothing here steps down.
    const createSession = async (fp: string): Promise<SessionGrant | null> => {
      const clientCaps = await probeClientCaps();
      // a proof only ever belongs to the run the ceremony asked for; the first
      // attempt cannot have one.
      const proof = attempt > 0 ? proofRef.current : null;
      proofRef.current = null;
      const answering = answersDialog();
      // no proof in hand: the last control session's continuity stands in,
      // and the server decides whether it still counts.
      const continuity = proof || !control ? null : readContinuity(siteId, machineId);

      let res: Response;
      try {
        res = await fetch(
          `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // the proof crosses exactly as the ceremony produced it.
            body: JSON.stringify({
              control,
              fp,
              clientCaps,
              ...(proof ? { mfaProof: proof } : {}),
              ...(continuity ? { continuity } : {}),
            }),
          },
        );
      } catch (err) {
        if (!answering) throw err;
        settleAnswer("that didn't go through. check your connection and try again.");
        return null;
      }
      if (!res.ok) {
        // one read of the body: every branch below wants both the code and the
        // sentence.
        const problem = (await res.json().catch(() => ({}))) as {
          code?: string;
          detail?: string;
          error?: string;
          errors?: Record<string, unknown>;
        };
        const code = typeof problem.code === 'string' ? problem.code : null;
        if (answering) {
          // a refused answer is said in the dialog, which stays open for another
          const refused = stepUpRefusal(res.status, problem);
          if (refused !== null) {
            settleAnswer(refused);
            return null;
          }
          // any other refusal is the stage's to say, so the dialog steps aside
          if (!disposed) setStepUpRequired(false);
          settleAnswer();
        }
        // a machine id the api refuses outright (a hostname with a dot, seeded
        // before the agent trimmed them) is fixed by pairing again, not by
        // the api's sentence about its format.
        const badMachineId = res.status === 400 && problem.errors !== undefined && 'machineId' in problem.errors;
        const detail = badMachineId
          ? "this machine's id is not one swoop can use. leave the site from its tray, then pair it again."
          : problem.detail || problem.error || 'this swoop session could not be started.';
        if (revokedRef.current && code !== null && REVOKED_REFUSALS.has(code)) {
          if (!disposed) setRefusal('revoked');
          fail(ACCESS_REMOVED, false);
          return null;
        }
        // a machine that left the site from its own tray, or a stale link, is
        // answered for here; one removed from the dashboard says so on its record.
        if (res.status === 404 && code === 'machine_not_found') {
          stopForMachineLeft();
          return null;
        }
        if (res.status === 401 && code === 'step_up_required') {
          if (!disposed) {
            setStepUpRequired(true);
            setState('authorizing');
          }
          return null;
        }
        // only the api's own answer is final: a policy or plan refusal, a
        // request it could not read, a site or machine that is not there. a
        // lapsed login, a machine briefly offline, an edge in front of the app
        // or a bad moment may all come back, and the ladder waits them out.
        const final = isWithdrawal(res.status, code) || res.status === 400 || res.status === 404;
        if (final && !disposed) setRefusal(code);
        // the operator has something to do, which a restart notice would hide.
        if (res.status === 401 && !disposed) {
          setRestarting(false);
          setSignedOut(true);
        }
        fail(res.status === 401 ? 'sign in again to resume.' : detail, !final);
        return null;
      }
      const body = (await res.json()) as { data: SessionGrant };
      if (answering) {
        if (!disposed) setStepUpRequired(false);
        settleAnswer();
      }
      revokedRef.current = false;
      // a fresh token per session; a watch grant carries none and clears it.
      writeContinuity(siteId, machineId, body.data.continuity ?? null);
      return body.data;
    };

    const run = async () => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const stage = stageRef.current;
      if (!video || !canvas || !stage) return;

      setState('authorizing');
      setError(null);
      setRefusal(null);
      setEndDetail(null);

      const identity = await createSwoopIdentity();
      if (disposed) return;

      // before the create is sent, so a first lease in the grant is never judged younger than it is
      const askedAt = Date.now();
      grant = await createSession(identity.fingerprint);
      if (!grant || disposed) return;
      lastSidRef.current = grant.sid;

      pendingJwt = grant.viewerJwt;
      leaseExpiresAt = grant.expiresAt;
      if (grant.leaseJwt) {
        prefetchedLease = { fp: identity.fingerprint, at: askedAt, token: Promise.resolve(grant.leaseJwt) };
      }

      const viewerKey = base64UrlDecode(grant.k);
      if (!viewerKey) {
        fail('the session key the server sent could not be read.', false);
        return;
      }

      setState('connecting');
      setNoPath(null);

      const { sid, viewerId } = grant;
      // the picture's own watchdog: the transport can be alive while it is dead.
      const detector = createStallDetector();
      // the picture's first play, not the peer's: until then nothing should move.
      let connected = false;

      // the machine left this session without a picture: the next one is asked
      // for on the ladder, until `HOST_SILENT_LIMIT_MS` of nothing but this.
      const unanswered = (message: string) => {
        silentEnd = true;
        silentSinceRef.current ??= Date.now();
        if (Date.now() - silentSinceRef.current >= HOST_SILENT_LIMIT_MS) {
          fail(HOST_SILENT_FINAL, false);
        } else {
          fail(message, true);
        }
      };
      const readRecord = () => {
        void recordedEnd(sid).then((ended) => {
          // a bye being settled reads the record itself, and says what it was
          if (disposed || connected || settling || ended === null || ended === 'refused') return;
          const reason = ended.reason;
          if (!MACHINE_ENDS.has(reason)) return;
          setEndDetail(ended.detail);
          const copy = machineFailureCopy(reason, ended.detail);
          if (copy !== null && machineFailureStops(reason, lastMachineFailureRef.current, ended.detail)) {
            // final, as it is when a retry falls due on it: said now, with no countdown first
            lastMachineFailureRef.current = reason;
            setRefusal(reason);
            fail(copy, false);
          } else {
            unanswered(copy ?? MACHINE_DID_NOT_START);
          }
        });
      };
      recordWatch = RECORD_WATCH_AT_MS.map((at) => setTimeout(readRecord, at));
      // the receiver's counters where suspicion began; the declaration reads them again.
      let suspectStats: Promise<InboundVideoStats | null> | null = null;
      let stallEpisode = false;
      // past the cap: the session is up, the picture is not, and the operator decides.
      // what had been shown by then, to tell a picture that came back by.
      let frozen: ReturnType<typeof presentedMark> | null = null;
      // the element has counted a frame of this stream at least once.
      let counted = false;
      let rvfcWarned = false;
      // the video track is on the receiver, so its first picture is awaited.
      let trackAttached = false;
      // when the first picture's wait began, and when the machine was first heard sending; see `FIRST_PICTURE_MS`.
      let waitStart: { at: number; hostFrames: number } | null = null;
      let heard: { at: number; hostFrames: number } | null = null;

      receiver = new SwoopReceiver({
        video,
        onFrame: (observation) => {
          latestFrame = observation;
          presenter?.observe(observation);
          for (const handler of frameHandlers) {
            try {
              handler(observation);
            } catch (err) {
              // one subscriber failing must not starve the rest of the frame,
              // and must not fail unseen either.
              console.error('[swoop] a frame subscriber threw', err);
            }
          }
        },
        onPresent: (metadata) => presenter?.present(metadata),
      });
      presenter = createPresenter(video, { canvas, smooth: smoothActive });

      const signalingOptions = {
        roomUrl: grant.signalUrl,
        mintToken: () => mintViewerToken(identity.fingerprint),
        onMessage: (message: SignalingMessage) => {
          void peer?.handleSignal(message);
          for (const handler of signalHandlers) handler(message);
        },
        onStatus: (signal: SwoopSignalStatus) => {
          if (disposed) return;
          setStats((prev) => ({ ...prev, signal }));
          // an answer can only come back over an open socket, so the peer's
          // wait for one runs only while it is.
          peer?.signalOpen(signal === 'open');
        },
        onFatal: () => {
          fail('this machine runs a swoop version this page cannot talk to.', false);
        },
      };

      try {
        signaling = createSwoopSignaling(signalingOptions);
      } catch {
        // the room url is the deployment's own configuration, not anything the
        // operator typed, so a url the constructor refuses is a server fault
        // they cannot retry their way out of — say so, and never echo the url
        // or the protocol back at them.
        fail('swoop is misconfigured on this deployment: the signaling address is not a secure websocket address. an administrator has to fix it.', false);
        return;
      }

      const relayOnly = avoidsDirect(siteId, machineId);
      peer = createSwoopPeer({
        identity,
        sid: grant.sid,
        viewerId: grant.viewerId,
        viewerKey,
        iceServers: grant.iceServers,
        codec: readCodecChoice(siteId, machineId),
        relayOnly,
        send: (message) => signaling?.send(message),
        refreshToken: () => signaling?.refresh() ?? Promise.resolve(),
        leaseToken: () => firstLease(identity.fingerprint),
        noPathMs: noPathReplacedRef.current ? undefined : FIRST_NO_PATH_MS,
        onNoPath: (value) => {
          if (disposed) return;
          if (value !== null) setAvoidsDirect(siteId, machineId, false);
          if (value === null || noPathReplacedRef.current) {
            setNoPath(value);
            return;
          }
          noPathReplacedRef.current = true;
          // nobody has seen a picture yet, so there is no end to count down from
          leftLiveRef.current = true;
          finish('peer_failed');
        },
        onTrack: (stream, rtpReceiver) => {
          // two tracks arrive now, and only one of them is a picture: audio is
          // its own m-line and `lib/swoop/audio.ts` takes it off the connection
          // itself. handed to the receiver it would point the `<video>` at a
          // stream with no frames in it.
          if (rtpReceiver.track.kind !== 'video') return;
          detector.reset();
          trackAttached = true;
          // `attachTrack` reads exactly these two fields off the track event,
          // and the peer has already split them apart for us.
          receiver?.attachTrack({
            streams: [stream],
            receiver: rtpReceiver,
          } as unknown as RTCTrackEvent);
          void receiver?.start().then(() => {
            if (disposed) return;
            connected = true;
            for (const timer of recordWatch) clearTimeout(timer);
            silentSinceRef.current = null;
            noPathReplacedRef.current = false;
            setRestarting(false);
            setState('connected');
            // a picture clears the machine's record: the next failure is a first one
            lastMachineFailureRef.current = null;
            // a picture from it is a session the machine let in, so a record
            // naming it as this browser's own is stale
            clearThisMachine(siteId, machineId);
          });
        },
        onChannelOpen: (label, channel) => {
          if (label === 'swoop-meta') channel.binaryType = 'arraybuffer';
          channel.onmessage = (event) => {
            if (label === 'swoop-meta') receiver?.handleMeta(event.data);
            const handlers = channelHandlers.get(label);
            if (handlers) for (const handler of handlers) handler(event.data);
          };
        },
        onError: (code) => {
          if (code === 'host_mac_mismatch' || code === 'host_fingerprint_missing') {
            fail('this machine could not prove it is the one you asked for; the session was refused.', false);
          } else if (code === 'playout_delay_not_negotiated') {
            fail('this machine did not agree the low-latency terms swoop requires.', false);
          } else if (code === 'host_silent') {
            unanswered('this machine did not answer.');
          } else {
            fail('the connection to this machine failed.', true);
          }
        },
        onClosed: (reason) => {
          if (disposed) return;
          if (reason === 'kill') {
            // an admin's kill or a stop from the machine itself: decisions,
            // which a retry would undo. a revocation is not one of them for
            // anybody, nor is a kick of someone else (`killedFor`): either
            // ends the session for everyone in it, and they come back on the
            // ladder, where the api decides what each may do now. a removed
            // member is refused, which says so, and someone whose control was
            // taken comes back watching. a kick of this user is final, on the
            // record's word: their access is intact, so the api would let
            // them straight back in, and only their own reconnect does.
            // another tab or device opening the machine joins this session
            // rather than replacing it. a 4.0.x service stop or update byes
            // its viewers this way too; later agents say `restart`, below.
            settleBye(sid, (ended) => {
              if (kickedMe(ended, uidRef.current)) {
                // their rejoin starts from no session, so one that fails on the way
                // goes on the ladder rather than reading this kick again
                lastSidRef.current = null;
                writeContinuity(siteId, machineId, null);
                if (!disposed) setRefusal('kicked');
                fail(KICKED, false);
                return;
              }
              const whom = killedFor(ended, uidRef.current);
              if (whom === 'nobody') {
                // a decision: the next session from this tab asks again.
                writeContinuity(siteId, machineId, null);
                finish('kill', 'this session was ended from elsewhere.');
                return;
              }
              // the one it was for has nothing left to carry over, and the
              // api's word on the way back is theirs to read as the revocation.
              if (whom === 'me') {
                revokedRef.current = true;
                writeContinuity(siteId, machineId, null);
              }
              finish('host_gone');
            });
            return;
          }
          if (reason === 'same_machine') {
            // the machine saw this browser reach it at one of its own
            // addresses. a decision, and the dashboard greys it out from now on.
            markThisMachine(siteId, machineId);
            finish('same_machine', "you're on this machine. swoop opens other computers, not the one you're using.");
            return;
          }
          if (reason === 'restart') {
            // a service stopping to come back, and one stopping as its machine
            // leaves the site, both bye this way: the record says which, before
            // the page says the machine is restarting.
            settleBye(sid, () => {
              setRestarting(true);
              finish('host_gone');
            });
            return;
          }
          // a host that let this viewer go, or a streamer that exited on its
          // own: no decision, so the next session finds it back.
          finish('host_gone');
        },
      });

      if (!automatic && !grant.leaseJwt) prefetchLease(identity.fingerprint);
      await signaling.connect();
      if (disposed) return;
      await peer.start();
      if (disposed) return;

      const firstDisplay = firstDisplayRef.current;
      if (firstDisplay !== undefined) firstDisplayRef.current = null;

      const live: SwoopSession = {
        siteId,
        machineId,
        sid: grant.sid,
        viewerId: grant.viewerId,
        ctl: grant.ctl,
        fingerprint: identity.fingerprint,
        video,
        stage,
        // the element's own rect: useSwoopView lays the video out as the picture's box,
        // and the rect includes the local zoom's transform. before the first frame
        // that box is the whole area, which is all anyone knows then.
        contentRect: () => video.getBoundingClientRect(),
        peer,
        presenter,
        inboundStats: async () => (await receiver?.inboundStats()) ?? null,
        send: sendOnChannel,
        clipSocket: async () => (await signaling?.clipSocket()) ?? null,
        onSignal: (handler) => {
          signalHandlers.add(handler);
          const hello = signaling?.identity;
          if (hello) handler(hello);
          return () => {
            signalHandlers.delete(handler);
          };
        },
        onChannelMessage: (label, handler) => {
          const handlers = channelHandlers.get(label) ?? new Set<(data: unknown) => void>();
          handlers.add(handler);
          channelHandlers.set(label, handlers);
          return () => {
            handlers.delete(handler);
          };
        },
        onFrame: (handler) => {
          frameHandlers.add(handler);
          return () => {
            frameHandlers.delete(handler);
          };
        },
        renewLease: () => renewLease(identity.fingerprint),
        leaseExpiresAt: () => leaseExpiresAt,
        end: finish,
        restart: () => {
          // torn down on a reason that sends no DELETE first: a DELETE spends
          // this tab's continuity, and the next session would ask for the
          // second factor again.
          teardown('restart');
          startNext();
        },
        firstDisplay,
        isActive: () => activeRef.current,
        onActive: (listener) => {
          const listeners = activeListenersRef.current;
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };

      for (const feature of SWOOP_FEATURES) detachers.push(feature.attach(live));
      setSession(live);

      // whether a picture could reach the screen: its link up, the browser tab and the session tab in front.
      const visibleLink = (): boolean =>
        peer?.linkUp() === true && document.visibilityState === 'visible' && activeRef.current;
      // whether anything could be seen at all: a picture up, and a picture could reach the screen.
      const watchable = (): boolean => connected && visibleLink();

      // what the element can show: playing a frame in a box on screen. 2 is
      // HAVE_CURRENT_DATA, a frame in hand.
      const elementPlaying = (): boolean => !video.paused && video.readyState >= 2;

      // the watchdog judges only a picture that should be moving and can be seen.
      const pictureGate = (): boolean => {
        if (!watchable() || !elementPlaying()) return false;
        const box = video.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      };

      const playbackQuality = (): VideoPlaybackQuality | null =>
        typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;

      const elementShown = (quality = playbackQuality()): number =>
        quality ? quality.totalVideoFrames - quality.droppedVideoFrames : 0;
      // under smooth scaling's canvas the video sits at opacity 0, where chromium
      // counts its every frame dropped, so the canvas's draws count as shown (stall.ts)
      const drawnFrames = (): number => presenter?.drawnFrames ?? 0;

      // anything that changes what the watchdog compares against starts its judgement again.
      const rebaseline = () => detector.reset();
      document.addEventListener('visibilitychange', rebaseline);
      document.addEventListener('fullscreenchange', rebaseline);
      video.addEventListener('resize', rebaseline);
      peer.connection.addEventListener('iceconnectionstatechange', rebaseline);
      detachers.push(() => {
        document.removeEventListener('visibilitychange', rebaseline);
        document.removeEventListener('fullscreenchange', rebaseline);
        video.removeEventListener('resize', rebaseline);
        peer?.connection.removeEventListener('iceconnectionstatechange', rebaseline);
      });

      const reportStall = (report: SwoopStallReport) => {
        // best effort: a lost report costs a log line, never the recovery.
        void fetch(
          `/api/sites/${encodeURIComponent(siteId)}/machines/${encodeURIComponent(machineId)}/swoop/sessions/${encodeURIComponent(sid)}/stall`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(report),
          },
        ).catch(() => undefined);
      };

      // the automatic reconnects inside the window, oldest first.
      const recentReconnects = (at: number): number[] =>
        stallReconnectsRef.current.filter((when) => at - when < STALL_RECOVERY_WINDOW_MS);

      // a new session, and so a new decoder: the transient end the reconnect
      // ladder answers. past the cap the operator's reconnect is the way on:
      // a frozen picture's session stays up, and one with no picture fails.
      const replacePicture = () => {
        const at = Date.now();
        const recent = recentReconnects(at);
        if (recent.length >= STALL_RECOVERY_CAP) {
          stallReconnectsRef.current = recent;
          if (!connected) {
            fail(NO_FIRST_PICTURE, false);
            return;
          }
          frozen = presentedMark();
          setStall({ recovery: 'frozen' });
          return;
        }
        stallReconnectsRef.current = [...recent, at];
        setStall({ recovery: 'reconnecting' });
        finish('picture_stalled');
      };

      // what has been shown so far, to tell later frames by.
      const presentedMark = () => ({
        element: elementShown(),
        drawn: drawnFrames(),
        rvfc: receiver?.diagnostics().rvfcCallbacks ?? 0,
      });

      // whether the reloaded element has shown a frame since `mark`, itself or
      // through the canvas. the element's counters restart with the reload, so
      // a lower count is all new; the canvas's carry on.
      const recoveredSince = (mark: ReturnType<typeof presentedMark>): boolean => {
        if (!elementPlaying()) return false;
        const element = elementShown();
        const fresh = (element < mark.element ? element : element - mark.element) + drawnFrames() - mark.drawn;
        return fresh > 0 || (receiver?.diagnostics().rvfcCallbacks ?? 0) > mark.rvfc;
      };

      // one look, a grace after the reload. nothing could have shown with the
      // tab hidden or the link down, so that waits a whole grace more; a paused
      // element or one with no frame is a reload that failed, and escalates.
      const checkReattach = (mark: ReturnType<typeof presentedMark>) => {
        reattachTimer = setTimeout(() => {
          reattachTimer = null;
          if (disposed) return;
          if (!watchable()) {
            checkReattach(presentedMark());
            return;
          }
          if (!recoveredSince(mark)) {
            replacePicture();
            return;
          }
          stallEpisode = false;
          setStall({ recovery: 'none' });
        }, REATTACH_GRACE_MS);
      };

      // a renderer that stopped painting decoded frames may only need the
      // element reloaded; a new session if that shows nothing either.
      const reattachPicture = () => {
        setStall({ recovery: 'reattaching' });
        const mark = presentedMark();
        detector.reset();
        void receiver?.reattach().catch(() => undefined);
        checkReattach(mark);
      };

      // a session tab is judged only in front, so a change either way starts the
      // judgment again. a browser may stop decoding a video it is not showing,
      // so one brought to front whose picture has not moved a grace later,
      // while the machine kept sending, is reloaded once, quietly: a tab switch
      // is no stall to report, and spends nothing of the cap. a picture still
      // dead after it is the watchdog's.
      let frontCheck: ReturnType<typeof setTimeout> | null = null;
      const offActive = live.onActive((nowActive) => {
        rebaseline();
        if (frontCheck !== null) clearTimeout(frontCheck);
        frontCheck = null;
        if (!nowActive || !connected) return;
        const mark = presentedMark();
        const sent = receiver?.diagnostics().metaRecords ?? 0;
        frontCheck = setTimeout(() => {
          frontCheck = null;
          if (disposed || stallEpisode || frozen || !watchable() || recoveredSince(mark)) return;
          // nothing sent since is capture paused (a uac prompt, a display
          // switch): the frame on screen is all there is, and a reload blanks it
          if ((receiver?.diagnostics().metaRecords ?? 0) <= sent) return;
          detector.reset();
          void receiver?.reattach().catch(() => undefined);
        }, REATTACH_GRACE_MS);
      });
      detachers.push(() => {
        offActive();
        if (frontCheck !== null) clearTimeout(frontCheck);
      });

      // a session the page comes back to answers within `RETURN_ANSWER_MS`, or is replaced.
      let returnCheck: ReturnType<typeof setTimeout> | null = null;
      const onVisibility = () => {
        if (returnCheck !== null) clearTimeout(returnCheck);
        returnCheck = null;
        if (document.visibilityState !== 'visible') {
          if (connected) leftLiveRef.current = true;
          return;
        }
        if (!leftLiveRef.current) return;
        const backAt = performance.now();
        returnCheck = setTimeout(() => {
          returnCheck = null;
          if (swoopFeedback(live)?.silentSince(backAt)) finish('peer_failed');
          else leftLiveRef.current = false;
        }, RETURN_ANSWER_MS);
      };
      document.addEventListener('visibilitychange', onVisibility);
      detachers.push(() => {
        document.removeEventListener('visibilitychange', onVisibility);
        if (returnCheck !== null) clearTimeout(returnCheck);
      });

      const declareStall = async (
        evidence: NonNullable<StallTick['evidence']>,
        diagnostics: SwoopReceiverDiagnostics,
      ) => {
        if (stallEpisode) return;
        stallEpisode = true;
        const firstPicture = !connected;
        const [before, after] = await Promise.all([suspectStats, receiver?.inboundStats() ?? null]);
        suspectStats = null;
        if (disposed) return;
        // the first picture showed while the counters were read: there is nothing to recover
        if (firstPicture && connected) {
          stallEpisode = false;
          return;
        }

        const kind = classifyStall(before, after);
        // chrome has no software fallback for h.265, so a dead hevc decoder
        // stays dead in this tab: whichever session comes next, automatic or
        // the operator's, offers h.264 alone.
        const hevc = after?.codecMimeType?.toLowerCase() === 'video/h265' || diagnostics.codec === 'hevc';
        if (kind === 'decode' && hevc) writeCodecChoice(siteId, machineId, 'h264');
        // the link was up and no whole frame came through it: the next session
        // goes the other way round.
        if (kind === 'nothing') setAvoidsDirect(siteId, machineId, !relayOnly);

        // before the first picture there is no playing element to reload, and a
        // reload would abort the play the first picture waits on
        const action: StallAction =
          kind === 'render' && !firstPicture
            ? 'reattach'
            : recentReconnects(Date.now()).length < STALL_RECOVERY_CAP
              ? 'reconnect'
              : 'none';
        reportStall({
          viewerId,
          kind,
          action,
          codec: diagnostics.codec,
          stalledMs: Math.round(evidence.windowMs),
          hostFrames: evidence.hostFrames,
          before,
          after,
        });
        setStats((prev) => ({ ...prev, stall: { ...prev.stall, episodes: prev.stall.episodes + 1, kind } }));

        if (action === 'reattach') reattachPicture();
        else replacePicture();
      };

      const watchPicture = (diagnostics: SwoopReceiverDiagnostics) => {
        const quality = playbackQuality();
        // a reload restarts the element's counters, so this is sticky.
        if (quality && quality.totalVideoFrames > 0) counted = true;
        const tick = detector.tick({
          hostFrames: diagnostics.metaRecords,
          totalFrames: quality?.totalVideoFrames ?? 0,
          shownFrames: elementShown(quality) + drawnFrames(),
          rvfcCallbacks: diagnostics.requestVideoFrameCallback ? diagnostics.rvfcCallbacks : null,
          // nothing to judge by without the element's own counters, and a
          // browser that has never counted a frame of this stream may not count
          // them at all: armed on that, it would call every session frozen.
          gated: quality !== null && counted && pictureGate(),
        });
        if (tick.rvfcSilent) {
          if (!rvfcWarned) console.warn('[swoop] rvfc chain silent; re-armed');
          rvfcWarned = true;
          receiver?.rearmFrameCallback();
        }
        // a frozen picture that came back on its own: the alert goes, and the
        // next freeze is judged afresh. a watchdog that started again since
        // (`rebaseline`) has forgotten the freeze and never says `cleared`.
        if (frozen && (tick.change === 'cleared' || (tick.phase === 'ok' && recoveredSince(frozen)))) {
          frozen = null;
          stallEpisode = false;
          setStall({ recovery: 'none' });
        }
        // `getStats()` is read only around a stall, never on every tick.
        if (tick.change === 'suspect') {
          suspectStats = receiver?.inboundStats() ?? null;
        } else if (tick.change === 'cleared') {
          suspectStats = null;
        } else if (tick.change === 'stalled' && tick.evidence) {
          void declareStall(tick.evidence, diagnostics);
        }
      };

      /**
       * the first picture's watchdog: the link can be up and the machine
       * sending while the element never plays. it judges only while the track
       * is on the receiver, the link is up and the tab is in front, where a
       * picture could show, and starts again when that comes back.
       */
      const watchFirstPicture = (diagnostics: SwoopReceiverDiagnostics) => {
        if (!trackAttached || !visibleLink()) {
          waitStart = null;
          heard = null;
          return;
        }
        const at = performance.now();
        const hostFrames = diagnostics.metaRecords;
        const began = waitStart === null;
        waitStart ??= { at, hostFrames };
        const sending = heard === null && hostFrames > 0;
        if (sending) heard = { at, hostFrames };
        // the receiver's counters where the clock that judges it started
        if (began || sending) suspectStats = receiver?.inboundStats() ?? null;
        const from = heard ?? waitStart;
        if (at - from.at < (heard ? FIRST_PICTURE_MS : FIRST_PICTURE_SILENT_MS)) return;
        void declareStall({ windowMs: at - from.at, hostFrames: hostFrames - from.hostFrames }, diagnostics);
      };

      statsTimer = setInterval(() => {
        if (disposed) return;
        const diagnostics = receiver?.diagnostics() ?? null;
        if (diagnostics) {
          if (connected) watchPicture(diagnostics);
          else watchFirstPicture(diagnostics);
        }
        setStats((prev) => ({
          ...prev,
          presenter: presenter?.stats() ?? prev.presenter,
          receiver: diagnostics ?? prev.receiver,
          frame: latestFrame,
          feedback: swoopFeedback(live)?.diagnostics() ?? null,
          leaseExpiresAt,
          // only a session with a picture has a link to lose.
          linkUp: !connected || (peer?.linkUp() ?? true),
        }));
      }, STATS_INTERVAL_MS);
    };

    void run().catch((err: unknown) => {
      // a dialog still waiting on this run says so itself, and stays open
      if (answersDialog()) {
        settleAnswer("that didn't go through. try again.");
        return;
      }
      fail(err instanceof Error ? err.message : 'this swoop session could not be started.', true);
    });

    return () => teardown('unmounted');
  }, [siteId, machineId, control, attempt, recordedEnd, scheduleReconnect, clearRetry, startNext, setStall, settleAnswer]);

  const stepUp = useMemo<SwoopStepUpControls>(
    () => ({ required: stepUpRequired, factors: mfaFactors, submitProof, cancel, cancelled: stepUpCancelled }),
    [stepUpRequired, mfaFactors, submitProof, cancel, stepUpCancelled],
  );

  return { state, error, refusal, endDetail, stats, session, videoRef, canvasRef, stageRef, stepUp, end, reconnect, retryIn, noPath, restarting, signedOut };
}
