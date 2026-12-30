/**
 * @jest-environment jsdom
 *
 * how a swoop session ends, seen from the page: which ends start the next
 * session on the ladder, which stop for good, and which tell the server.
 * everything below the hook is faked; the fakes keep the callbacks the hook
 * wires, so each test ends a session the way the real part would. the frozen
 * picture's tests drive the receiver's and the element's counters by hand.
 */

import { useEffect } from 'react';
// node's own, which the fake clock leaves alone: jsdom has no setImmediate to fake
import { setImmediate as realSetImmediate } from 'timers';
import { act, render, screen } from '@testing-library/react';
import { SwoopToolbar } from '@/components/swoop/SwoopToolbar';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { SwoopSession } from '@/lib/swoop/features';
import type { SwoopPeerOptions } from '@/lib/swoop/peer';
import type { FirstDisplay } from '@/lib/swoop/pickerDisplays';
import type { SignalHello, SignalingMessage } from '@/lib/swoop/protocol';
import type { SwoopSignalingOptions } from '@/lib/swoop/signaling';
import { writeCodecChoice } from '@/lib/swoop/codecStore';

const wired: {
  peer: SwoopPeerOptions | null;
  signaling: SwoopSignalingOptions | null;
  session: SwoopSession | null;
  /** what the hook told the peer about the signalling socket, in order. */
  signalOpen: boolean[];
  /** what the faked peer answers about the path under its channels. */
  linkUp: boolean;
  /** what the faked feedback loop answers when asked whether the host went silent; null while the session has no loop. */
  silent: boolean | null;
} = { peer: null, signaling: null, session: null, signalOpen: [], linkUp: true, silent: null };

/**
 * what the faked receiver reports: the host's records, rvfc, and `getStats()`
 * answers in turn; the element's own state; the frame and present callbacks
 * the hook handed the receiver; and the faked presenter: what it was made
 * with, the presents it was handed, and the frames smooth scaling's canvas drew.
 */
const picture = {
  metaRecords: 0,
  rvfcCallbacks: 0,
  codec: null as string | null,
  stats: [] as Record<string, unknown>[],
  reattach: jest.fn(async () => undefined),
  element: { paused: false, readyState: 4 },
  onFrame: null as ((observation: unknown) => void) | null,
  onPresent: null as ((metadata: VideoFrameCallbackMetadata) => void) | null,
  presenter: null as { video: unknown; options: unknown } | null,
  presents: [] as unknown[][],
  drawnFrames: 0,
  /** the element's first play waits for `firstPlay`: no picture shows until a test settles it. */
  startHangs: false,
  firstPlay: null as (() => void) | null,
  /** while set, a `getStats()` read waits on it. */
  statsHeld: null as Promise<void> | null,
};

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mfaFactors: { totp: true, passkeys: 0 }, user: { uid: 'user-me' } }),
}));

jest.mock('@/lib/swoop/clientCaps', () => ({
  probeClientCaps: async () => ({ codecs: ['h264'], hardware: [], playoutDelay: true, webCodecsHevc: false }),
}));

const HELLO = { type: 'hello', role: 'viewer', id: 'viewer-1', clips: true } as SignalHello;

/** the fingerprints the next certificates carry, one per run; `sha-256 AA:BB` once it is empty. */
const identities = { fingerprints: [] as string[] };

jest.mock('@/lib/swoop/peer', () => ({
  createSwoopIdentity: async () => ({ certificate: {}, fingerprint: identities.fingerprints.shift() ?? 'sha-256 AA:BB' }),
  createSwoopPeer: (options: SwoopPeerOptions) => {
    wired.peer = options;
    return {
      start: async () => undefined,
      close: () => undefined,
      handleSignal: async () => undefined,
      channel: () => null,
      signalOpen: (open: boolean) => wired.signalOpen.push(open),
      linkUp: () => wired.linkUp,
      connection: { addEventListener: () => undefined, removeEventListener: () => undefined },
    };
  },
}));

jest.mock('@/lib/swoop/signaling', () => ({
  createSwoopSignaling: (options: SwoopSignalingOptions) => {
    wired.signaling = options;
    return {
      identity: HELLO,
      connect: async () => undefined,
      close: () => undefined,
      send: () => undefined,
      refresh: async () => undefined,
    };
  },
}));

jest.mock('@/lib/swoop/video/receiver', () => ({
  SwoopReceiver: class {
    constructor(options: {
      onFrame?: (observation: unknown) => void;
      onPresent?: (metadata: VideoFrameCallbackMetadata) => void;
    }) {
      picture.onFrame = options.onFrame ?? null;
      picture.onPresent = options.onPresent ?? null;
    }
    attachTrack() {}
    start() {
      if (!picture.startHangs) return Promise.resolve();
      return new Promise<void>((resolve) => {
        picture.firstPlay = resolve;
      });
    }
    stop() {}
    handleMeta() {}
    diagnostics() {
      return {
        metaRecords: picture.metaRecords,
        rvfcCallbacks: picture.rvfcCallbacks,
        requestVideoFrameCallback: true,
        codec: picture.codec,
      };
    }
    async inboundStats() {
      if (picture.statsHeld) await picture.statsHeld;
      return picture.stats.shift() ?? null;
    }
    reattach() {
      return picture.reattach();
    }
    rearmFrameCallback() {}
  },
}));

jest.mock('@/lib/swoop/video/presenter', () => ({
  createPresenter: (video: unknown, options: unknown) => {
    picture.presenter = { video, options };
    return {
      detach: () => undefined,
      observe: () => undefined,
      present: (...args: unknown[]) => picture.presents.push(args),
      invalidate: () => undefined,
      get drawnFrames() {
        return picture.drawnFrames;
      },
      stats: () => ({}),
    };
  },
}));

jest.mock('@/lib/swoop/features', () => ({
  SWOOP_FEATURES: [
    {
      name: 'probe',
      attach: (session: SwoopSession) => {
        wired.session = session;
        return () => undefined;
      },
    },
  ],
  swoopFeedback: () =>
    wired.silent === null ? null : { diagnostics: () => null, silentSince: () => wired.silent },
}));

import { useSwoopSession, type UseSwoopSession } from '@/hooks/useSwoopSession';
import { smoothActive } from '@/hooks/useSwoopView';
import { avoidsDirect } from '@/lib/swoop/routeStore';
import { STEP_UP_WINDOW_OPEN } from '@/lib/swoop/stepUp';

const SITE = 'site-1';
const MACHINE = 'machine-1';
const SESSIONS = `/api/sites/${SITE}/machines/${MACHINE}/swoop/sessions`;

const GRANT = {
  sid: 'sid-1',
  viewerId: 'viewer-1',
  ctl: true,
  viewerJwt: 'header.payload.signature',
  k: 'aC3vYYwlNHnvNFH-5IiZXUay4W1QnqLmMtmod6Hy-LU',
  iceServers: [],
  signalUrl: 'wss://signal.example/v1/room/site-1/machine-1',
  expiresAt: 0,
};

interface Reply {
  status: number;
  body?: unknown;
}

/** the create's answer. */
let mint: Reply;
let lease: Reply;
/** the session record, read when a retry is due. */
let record: Reply;

/** while set, a lease ask waits on it. */
let leaseHeld: Promise<void> | null = null;
/** while set, a read of the session record waits on it. */
let recordHeld: Promise<void> | null = null;

const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (leaseHeld && url.endsWith('/lease')) await leaseHeld;
  if (recordHeld && url === `${SESSIONS}/${GRANT.sid}` && !init?.method) await recordHeld;
  const reply =
    init?.method === 'DELETE'
      ? { status: 200 }
      : url.endsWith('/lease')
        ? lease
        : url === `${SESSIONS}/${GRANT.sid}`
          ? record
          : mint;
  return { ok: reply.status < 400, status: reply.status, json: async () => reply.body ?? {} } as Response;
});

const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
const mints = () => fetchMock.mock.calls.filter(([url]) => url === SESSIONS);
const recordReads = () => fetchMock.mock.calls.filter(([url, init]) => url === `${SESSIONS}/${GRANT.sid}` && !init?.method);
/** what the page said about each end it reconnects from. */
const endReports = () =>
  fetchMock.mock.calls
    .filter(([url]) => url === `${SESSIONS}/${GRANT.sid}/end-report`)
    .map(([, init]) => ({ method: init?.method, keepalive: init?.keepalive, body: JSON.parse(String(init?.body)) as unknown }));

/** the record as the GET answers it once the session ended, for `endReason` and, on a revocation, `endedFor`. */
function ended(endReason: string, endedFor?: string): Reply {
  return { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason, ...(endedFor ? { endedFor } : {}) } } };
}

let swoop: UseSwoopSession;

function Page({ onCommit }: { onCommit: (session: UseSwoopSession) => void }) {
  const session = useSwoopSession(SITE, MACHINE);
  const { stageRef, videoRef, canvasRef } = session;
  useEffect(() => onCommit(session));
  return (
    <div ref={stageRef}>
      <video ref={videoRef} />
      <canvas ref={canvasRef} />
    </div>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

/** one turn of node's event loop: every promise already started settles in it. */
const settle = () => new Promise<void>((resolve) => realSetImmediate(resolve));

/**
 * move the fake clock on by `ms`, firing the timers due on the way in order and
 * letting the promises they started settle after each instant one falls due,
 * much as `jest.advanceTimersByTimeAsync` does. that one waits out a real
 * `setTimeout(0)` after every timer, since jsdom gives the fake clock no
 * setImmediate, and windows rounds each wait up to its timer tick, 15.6 ms by
 * default: ten fake minutes of this hook's one-second timers outran jest's 5 s
 * timeout, and the timed-out test ran on into the ones after it. a timer of our
 * own marks the end of the span, so the clock never steps past it.
 */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    let reached = false;
    setTimeout(() => {
      reached = true;
    }, ms);
    await settle();
    while (!reached) {
      jest.advanceTimersToNextTimer();
      await settle();
    }
  });
  await flush();
}

/** mount the page and let the run get as far as a live session. */
async function open() {
  const view = render(
    <Page
      onCommit={(session) => {
        swoop = session;
      }}
    />,
  );
  await flush();
  return view;
}

beforeEach(() => {
  jest.useFakeTimers();
  mint = { status: 201, body: { data: GRANT } };
  lease = { status: 200, body: { data: { viewerJwt: 'renewed.jwt', expiresAt: Date.now() + 300_000 } } };
  record = { status: 404 };
  identities.fingerprints = [];
  leaseHeld = null;
  recordHeld = null;
  wired.peer = null;
  wired.signaling = null;
  wired.session = null;
  wired.signalOpen = [];
  wired.linkUp = true;
  wired.silent = null;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => jest.useRealTimers());

it('a feature hears the room: its last hello at once, then what comes off the socket', async () => {
  await open();
  const heard: SignalingMessage[] = [];
  const off = wired.session!.onSignal((message) => heard.push(message));
  const chunk: SignalingMessage = { type: 'clip', seq: 1, chunk: 0, data: 'sealed' };
  wired.signaling!.onMessage!(chunk);
  off();
  wired.signaling!.onMessage!(chunk);
  expect(heard).toEqual([HELLO, chunk]);
});

describe('useSwoopSession — how a session ends', () => {
  it.each([
    ['the feedback watchdog', () => wired.session!.end('peer_failed'), 'peer_failed'],
    ['a host that let this viewer go', () => wired.peer!.onClosed!('timeout'), 'host_gone'],
  ])('%s ends it without a DELETE, says why, and the next session starts on the ladder', async (_what, endIt, reason) => {
    await open();
    expect(wired.session).not.toBeNull();

    act(() => endIt());
    expect(swoop.state).toBe('ended');
    expect(swoop.retryIn).not.toBeNull();
    expect(endReports()).toEqual([
      { method: 'POST', keepalive: true, body: { viewerId: GRANT.viewerId, reason, hidden: false } },
    ]);

    await advance(30_000);
    expect(mints()).toHaveLength(2);
    expect(deletes()).toHaveLength(0);
    expect(endReports()).toHaveLength(1);
  });

  it('says when the page was not on screen as it ended', async () => {
    await open();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      act(() => wired.session!.end('peer_failed'));
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }

    expect(endReports().map(({ body }) => body)).toEqual([{ viewerId: GRANT.viewerId, reason: 'peer_failed', hidden: true }]);
  });

  /**
   * the read takes a round trip, 0.65 to 0.9 s on dev. a page that read as
   * over meanwhile was taken at its word: owlette swoop went back to its
   * picker 800 ms in, and the session the retry then asked for was never
   * dialled (tec-a4d, 2026-12-20, six drops in an afternoon).
   */
  it('still counts down while the record is read when a retry falls due', async () => {
    await open();
    act(() => wired.session!.end('peer_failed'));

    let answer = () => {};
    recordHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await advance(2_000);
    expect(recordReads()).toHaveLength(1);
    expect(mints()).toHaveLength(1);
    expect(swoop.state).toBe('ended');
    expect(swoop.retryIn).toBe(0);

    answer();
    await flush();
    expect(mints()).toHaveLength(2);
    expect(swoop.state).toBe('connecting');
    expect(swoop.retryIn).toBeNull();
  });

  /**
   * a machine that cannot show a picture says so on its session record (the
   * agent posts its refusal or the streamer's exit reason). the page reads it
   * when the retry is due and stops there, instead of asking every few
   * seconds until the machine's spawn ceiling refuses it too.
   */
  it("a machine that refused to start is final, with the machine's reason", async () => {
    await open();
    act(() => wired.peer!.onClosed!('timeout'));
    expect(swoop.state).toBe('ended');
    expect(swoop.retryIn).not.toBeNull();

    record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'spawn_rate_ceiling' } } };
    await advance(30_000);

    expect(recordReads()).toHaveLength(1);
    expect(mints()).toHaveLength(1);
    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('spawn_rate_ceiling');
    expect(swoop.error).toMatch(/too many swoop starts/);
    expect(swoop.retryIn).toBeNull();
    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  it('a streamer that died at start gets one more try, and the second death is final', async () => {
    await open();
    record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'no_capture_source' } } };

    act(() => wired.peer!.onClosed!('timeout'));
    await advance(30_000);
    // a display that was asleep may have woken: the second session is asked for
    expect(mints()).toHaveLength(2);
    expect(swoop.state).toBe('connecting');

    act(() => wired.peer!.onClosed!('timeout'));
    await advance(30_000);
    expect(mints()).toHaveLength(2);
    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('no_capture_source');
    expect(swoop.error).toMatch(/can't capture its screen/);
    expect(swoop.retryIn).toBeNull();
  });

  it("carries the machine's own words with its failure, and drops them for the next attempt", async () => {
    const detail = 'nvenc: another encode session holds the encoder (0x887A0001)';
    await open();
    record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'no_encoder', endDetail: detail } } };

    act(() => wired.peer!.onClosed!('timeout'));
    await advance(30_000);
    expect(mints()).toHaveLength(2);
    expect(swoop.endDetail).toBeNull();

    act(() => wired.peer!.onClosed!('timeout'));
    await advance(30_000);
    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('no_encoder');
    expect(swoop.endDetail).toBe(detail);

    act(() => swoop.reconnect());
    expect(swoop.endDetail).toBeNull();
  });

  it("a machine id the api refuses says to pair again, and the ladder stops", async () => {
    mint = {
      status: 400,
      body: { detail: 'invalid machineId format', errors: { machineId: ['must be 1-128 chars'] } },
    };
    await open();
    expect(swoop.state).toBe('error');
    expect(swoop.error).toMatch(/pair it again/);
    expect(swoop.retryIn).toBeNull();
  });

  it('a record ended for a reason the ladder can retry does not stop it', async () => {
    await open();
    act(() => wired.peer!.onClosed!('timeout'));

    record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'host_exit' } } };
    await advance(30_000);

    expect(recordReads()).toHaveLength(1);
    expect(mints()).toHaveLength(2);
  });

  it('a kill is final, and the silence it leaves behind does not bring it back', async () => {
    await open();
    const killed = wired.session!;
    record = ended('killed');

    act(() => wired.peer!.onClosed!('kill'));
    await flush();
    expect(swoop.state).toBe('ended');
    expect(swoop.error).toBe('this session was ended from elsewhere.');
    expect(swoop.retryIn).toBeNull();

    // the killed run's feedback watchdog noticing the channel it lost.
    act(() => killed.end('peer_failed'));
    await advance(60_000);
    expect(mints()).toHaveLength(1);
    expect(deletes()).toHaveLength(0);
  });

  it.each([
    ['a record that cannot be read', { status: 503 }],
    ['a refusal that is not the api’s own', { status: 403 }],
    ['no record at all', { status: 404, body: { code: 'session_not_found' } }],
    ['a refusal a revocation does not cause', { status: 403, body: { code: 'swoop_disabled' } }],
    ['a revocation that names nobody', ended('revoked')],
    ['a record the machine has not ended yet', { status: 200, body: { data: { sid: GRANT.sid, state: 'live' } } }],
  ])('a kill with %s is final, as it always was', async (_what, reply) => {
    await open();
    record = reply;

    act(() => wired.peer!.onClosed!('kill'));
    await flush();
    expect(swoop.state).toBe('ended');
    expect(swoop.error).toBe('this session was ended from elsewhere.');
    expect(swoop.retryIn).toBeNull();
    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  /**
   * one streamer serves everyone on the machine and has no way to drop one
   * viewer, so removing a member, or taking control from them, ends the session
   * for all of them. the record names whom it was for: everyone else starts the
   * next session on the ladder, as after any end that was not a decision.
   */
  it('someone else’s revocation ends it for this viewer too, which comes back on its own', async () => {
    await open();
    record = ended('revoked', 'user-other');

    act(() => wired.peer!.onClosed!('kill'));
    await flush();
    expect(recordReads()).toHaveLength(1);
    // never disconnected on the way, which would give fullscreen back
    expect(swoop.state).toBe('ended');
    expect(swoop.error).toBeNull();
    expect(swoop.retryIn).not.toBeNull();

    await advance(30_000);
    expect(mints()).toHaveLength(2);
    expect(swoop.state).toBe('connecting');
    expect(deletes()).toHaveLength(0);
  });

  /**
   * the one a revocation was for comes back on the same ladder, and the api
   * decides what they may do now: a removed member's ask is refused, which is
   * what says their access went; someone whose control was taken watches.
   */
  describe('a revocation of this user', () => {
    /** the asks this page made, control or watch, in order. */
    const asks = () => mints().map(([, init]) => (JSON.parse(String(init?.body)) as { control?: unknown }).control);

    it.each([
      ['the record names this user', ended('revoked', 'user-me')],
      // a removed member may no longer read the record at all
      ['the record is no longer this user’s to read', { status: 404, body: { code: 'not_found' } }],
    ])('rejoins on the ladder like everyone else, where %s, and the api refusing the ask says their access went', async (_what, reply) => {
      await open();
      record = reply;

      act(() => wired.peer!.onClosed!('kill'));
      await flush();
      expect(swoop.state).toBe('ended');
      expect(swoop.error).toBeNull();
      expect(swoop.retryIn).not.toBeNull();

      mint = { status: 404, body: { code: 'not_found', detail: 'site not found or no access' } };
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      expect(swoop.state).toBe('error');
      expect(swoop.refusal).toBe('revoked');
      expect(swoop.error).toBe('your access to this machine was removed.');
      expect(swoop.retryIn).toBeNull();
      await advance(60_000);
      expect(mints()).toHaveLength(2);
    });

    it('comes back watching after a demotion, with no notice', async () => {
      await open();
      record = ended('revoked', 'user-me');
      act(() => wired.peer!.onClosed!('kill'));
      await flush();

      // the api answers their control ask with the watch they still hold
      mint = { status: 201, body: { data: { ...GRANT, sid: 'sid-2', ctl: false } } };
      await advance(30_000);
      expect(asks()).toEqual([true, true]);
      expect(swoop.state).toBe('connecting');
      expect(swoop.error).toBeNull();
      expect(swoop.refusal).toBeNull();
      expect(swoop.retryIn).toBeNull();
    });

    it('is refused at the watch ask where members may not watch, which says their access went', async () => {
      await open();
      record = ended('revoked', 'user-me');
      act(() => wired.peer!.onClosed!('kill'));
      await flush();

      mint = { status: 403, body: { code: 'members_may_not_watch', detail: 'this site does not let members watch.' } };
      await advance(30_000);
      expect(asks()).toEqual([true, true]);
      expect(swoop.state).toBe('error');
      expect(swoop.error).toBe('your access to this machine was removed.');
    });

    it('is the only refusal that says so: one with no revocation behind it says what the api said', async () => {
      mint = { status: 404, body: { code: 'not_found', detail: 'site not found or no access' } };
      await open();
      expect(swoop.state).toBe('error');
      expect(swoop.error).toBe('site not found or no access');
    });
  });

  /**
   * a kick ends the session for everyone in it, as a revocation does, but the
   * one it was for keeps their access: the api would let them straight back
   * in, so their page stops on the record's word, and only they rejoin it.
   */
  describe('a kick', () => {
    it('stops the page of the one it was for, with no ladder, until they reconnect', async () => {
      await open();
      record = ended('kicked', 'user-me');

      act(() => wired.peer!.onClosed!('kill'));
      await flush();
      expect(swoop.state).toBe('error');
      expect(swoop.refusal).toBe('kicked');
      expect(swoop.error).toBe('a site admin took you out of this session.');
      expect(swoop.retryIn).toBeNull();
      await advance(60_000);
      expect(mints()).toHaveLength(1);

      // the session is over already: ending it again tells the server nothing
      act(() => swoop.end());
      expect(deletes()).toHaveLength(0);
      // a kick is not a ban: the deliberate rejoin
      act(() => swoop.reconnect());
      await flush();
      expect(mints()).toHaveLength(2);
      expect(swoop.state).toBe('connecting');
    });

    it('brings everyone else back on the ladder, as a revocation of someone else does', async () => {
      await open();
      record = ended('kicked', 'user-other');

      act(() => wired.peer!.onClosed!('kill'));
      await flush();
      expect(swoop.state).toBe('ended');
      expect(swoop.error).toBeNull();
      expect(swoop.retryIn).not.toBeNull();

      await advance(30_000);
      expect(mints()).toHaveLength(2);
      expect(swoop.state).toBe('connecting');
      expect(deletes()).toHaveLength(0);
    });

    it('stops a page that missed the bye, between sessions, on the record read when its retry is due', async () => {
      await open();
      act(() => wired.peer!.onClosed!('timeout'));
      expect(swoop.state).toBe('ended');
      expect(swoop.retryIn).not.toBeNull();

      record = ended('kicked', 'user-me');
      await advance(30_000);
      expect(recordReads()).toHaveLength(1);
      expect(mints()).toHaveLength(1);
      expect(swoop.state).toBe('error');
      expect(swoop.refusal).toBe('kicked');
      expect(swoop.error).toBe('a site admin took you out of this session.');
      expect(swoop.retryIn).toBeNull();
      await advance(60_000);
      expect(mints()).toHaveLength(1);
    });

    it.each([
      [
        'its bye',
        async () => {
          act(() => wired.peer!.onClosed!('kill'));
          await flush();
        },
      ],
      [
        'the record its retry read',
        async () => {
          act(() => wired.peer!.onClosed!('timeout'));
          await advance(30_000);
        },
      ],
    ])('retries a rejoin that fails on the way, after a kick told by %s, and never reads the kick again', async (_how, kickThem) => {
      await open();
      record = ended('kicked', 'user-me');
      await kickThem();
      expect(swoop.refusal).toBe('kicked');

      mint = { status: 409, body: { code: 'machine_offline', detail: 'this machine is offline; swoop cannot reach it until it reconnects.' } };
      act(() => swoop.reconnect());
      await flush();
      expect(swoop.state).toBe('error');
      expect(swoop.retryIn).not.toBeNull();

      mint = { status: 201, body: { data: GRANT } };
      await advance(30_000);
      expect(mints()).toHaveLength(3);
      expect(swoop.state).toBe('connecting');
      expect(swoop.refusal).toBeNull();
      expect(swoop.error).toBeNull();
    });
  });

  describe('while a kill’s record is read', () => {
    /** the next record read waits for `answer`. */
    function holdRecord(): (reply: Reply) => void {
      let answer: (reply: Reply) => void = () => {};
      fetchMock.mockImplementationOnce(
        async () =>
          new Promise<Response>((resolve) => {
            answer = (reply) =>
              resolve({ ok: reply.status < 400, status: reply.status, json: async () => reply.body ?? {} } as Response);
          }),
      );
      return (reply) => answer(reply);
    }

    it('the session has not ended yet: nothing disconnects before the record says how', async () => {
      await open();
      act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
      await flush();
      const answer = holdRecord();

      act(() => wired.peer!.onClosed!('kill'));
      await flush();
      expect(swoop.state).toBe('connected');

      answer(ended('revoked', 'user-other'));
      await flush();
      expect(swoop.state).toBe('ended');
      expect(swoop.retryIn).not.toBeNull();
    });

    it('what the killed run notices meanwhile ends nothing', async () => {
      await open();
      const killed = wired.session!;
      const answer = holdRecord();

      act(() => wired.peer!.onClosed!('kill'));
      act(() => killed.end('peer_failed'));
      await flush();
      expect(swoop.retryIn).toBeNull();

      answer(ended('killed'));
      await flush();
      expect(swoop.error).toBe('this session was ended from elsewhere.');
      await advance(60_000);
      expect(mints()).toHaveLength(1);
    });

    it('gives up on a read that hangs, and ends as a kill always did', async () => {
      await open();
      fetchMock.mockImplementationOnce(
        async (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      );

      act(() => wired.peer!.onClosed!('kill'));
      await advance(5_000);
      expect(swoop.state).toBe('ended');
      expect(swoop.error).toBe('this session was ended from elsewhere.');
    });

    it('the operator can still end it', async () => {
      await open();
      const answer = holdRecord();

      act(() => wired.peer!.onClosed!('kill'));
      act(() => swoop.end());
      expect(swoop.state).toBe('ended');
      // a kill already ended it: there is nothing left to leave
      expect(deletes()).toHaveLength(0);

      answer(ended('revoked', 'user-other'));
      await flush();
      await advance(60_000);
      expect(mints()).toHaveLength(1);
      expect(swoop.retryIn).toBeNull();
    });
  });

  it('the operator reconnecting while a kill’s record is read keeps the session it started', async () => {
    await open();
    let answer: (reply: Reply) => void = () => {};
    fetchMock.mockImplementationOnce(
      async () =>
        new Promise<Response>((resolve) => {
          answer = (reply) =>
            resolve({ ok: reply.status < 400, status: reply.status, json: async () => reply.body ?? {} } as Response);
        }),
    );

    act(() => wired.peer!.onClosed!('kill'));
    await flush();
    act(() => swoop.reconnect());
    await flush();
    expect(mints()).toHaveLength(2);

    answer(ended('revoked', 'user-me'));
    await flush();
    expect(swoop.state).toBe('connecting');
    expect(swoop.error).toBeNull();
  });

  it('the operator’s end sends exactly one DELETE, saying closed', async () => {
    const view = await open();

    act(() => swoop.end());
    expect(swoop.state).toBe('ended');
    expect(swoop.retryIn).toBeNull();
    view.unmount();
    await advance(60_000);

    expect(deletes()).toHaveLength(1);
    const [url, init] = deletes()[0];
    expect(url).toBe(`${SESSIONS}/${GRANT.sid}`);
    // its own seat, named: other viewers of the session stay in it.
    expect(JSON.parse(String(init?.body))).toEqual({
      endReason: 'closed',
      viewerReason: 'closed',
      viewerId: GRANT.viewerId,
    });
    expect(mints()).toHaveLength(1);
    // a decision is not reported as an end to come back from.
    expect(endReports()).toHaveLength(0);
  });

  it.each([
    [
      'a machine that is offline',
      { status: 409, body: { code: 'machine_offline', detail: 'this machine is offline; swoop cannot reach it until it reconnects.' } },
      'this machine is offline; swoop cannot reach it until it reconnects.',
    ],
    ['a lapsed login', { status: 401, body: { code: 'unauthorized', detail: 'Unauthorized: Session expired' } }, 'sign in again to resume.'],
    ['an edge in front of the app', { status: 403 }, 'this swoop session could not be started.'],
  ])('%s on the mint is retried on the ladder', async (_what, refusal, error) => {
    mint = refusal;
    await open();
    expect(swoop.state).toBe('error');
    expect(swoop.error).toBe(error);
    expect(swoop.retryIn).not.toBeNull();

    mint = { status: 201, body: { data: GRANT } };
    await advance(30_000);
    expect(mints()).toHaveLength(2);
    expect(wired.session).not.toBeNull();
  });

  it('a policy refusal on the mint is final', async () => {
    mint = { status: 403, body: { code: 'swoop_disabled', detail: 'swoop is not enabled for this site.' } };
    await open();
    expect(swoop.state).toBe('error');
    expect(swoop.error).toBe('swoop is not enabled for this site.');
    expect(swoop.retryIn).toBeNull();

    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  // the wrapper's 404 for a machine outside the person's scope carries no code:
  // final on its own sentence, and never read as the machine leaving the site.
  it('a machine out of scope on the mint is final, and does not say it left the site', async () => {
    mint = { status: 404, body: { detail: 'machine not found or no access' } };
    await open();
    expect(swoop.state).toBe('error');
    expect(swoop.error).toBe('machine not found or no access');
    expect(swoop.refusal).toBeNull();
    expect(swoop.retryIn).toBeNull();

    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  it('a plan refusal on the mint is final, and names the plan', async () => {
    mint = {
      status: 402,
      body: { code: 'plan_required', detail: "this site's plan doesn't include swoop. upgrade to continue.", upgradeUrl: '/settings/plan' },
    };
    await open();
    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('plan_required');
    expect(swoop.retryIn).toBeNull();

    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  describe('one ask', () => {
    /** what each session POST asked for. */
    const asks = () => mints().map(([, init]) => (JSON.parse(String(init?.body)) as { control: boolean }).control);

    it('someone who may only watch asks once, and takes the watch session the api answers with', async () => {
      mint = { status: 201, body: { data: { ...GRANT, ctl: false } } };
      await open();
      expect(asks()).toEqual([true]);
      expect(swoop.state).toBe('connecting');
      expect(swoop.refusal).toBeNull();
    });

    it('a person with no swoop is refused on that ask, and the viewer stops there', async () => {
      mint = { status: 403, body: { code: 'capability_missing', detail: 'capability not granted' } };
      await open();
      expect(asks()).toEqual([true]);
      expect(swoop.state).toBe('error');
      expect(swoop.refusal).toBe('capability_missing');
      expect(swoop.retryIn).toBeNull();

      await advance(60_000);
      expect(mints()).toHaveLength(1);
    });

    it('an ask refused with no code is retried on the ladder, as the same ask', async () => {
      mint = { status: 403, body: { detail: 'capability not granted' } };
      await open();
      expect(asks()).toEqual([true]);
      expect(swoop.state).toBe('error');
      expect(swoop.refusal).toBeNull();
      expect(swoop.retryIn).not.toBeNull();

      mint = { status: 201, body: { data: GRANT } };
      await advance(30_000);
      expect(asks()).toEqual([true, true]);
      expect(wired.session).not.toBeNull();
    });
  });

  it('a plan refusal on a renewal ends the session for good, and names the plan', async () => {
    await open();
    const mintToken = wired.signaling!.mintToken;
    await act(async () => {
      await mintToken();
    });

    lease = { status: 402, body: { code: 'plan_required', detail: "this site's plan doesn't include swoop. upgrade to continue." } };
    await act(async () => {
      await expect(mintToken()).rejects.toThrow("this site's plan doesn't include swoop. upgrade to continue.");
    });
    expect(swoop.state).toBe('ended');
    expect(swoop.refusal).toBe('plan_required');
    expect(swoop.retryIn).toBeNull();

    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  it('a withdrawal met while re-minting ends the session with its reason', async () => {
    await open();
    const mintToken = wired.signaling!.mintToken;
    // the first dial spends the jwt the create route already minted.
    await act(async () => {
      await mintToken();
    });

    lease = { status: 403, body: { code: 'machine_excluded', detail: 'swoop is excluded on this machine.' } };
    await act(async () => {
      await expect(mintToken()).rejects.toThrow('swoop is excluded on this machine.');
    });
    expect(swoop.state).toBe('ended');
    expect(swoop.error).toBe('swoop is excluded on this machine.');
    expect(swoop.retryIn).toBeNull();
    expect(deletes()).toHaveLength(0);
  });

  /**
   * the host sends nothing until the lease on `swoop-control` verifies, so the
   * page asks for it while the dial runs rather than once the channel opens.
   * `leaseToken` is what the peer calls when `swoop-control` opens.
   */
  describe('the first lease, asked for at the grant', () => {
    const leaseAsks = () =>
      fetchMock.mock.calls
        .filter(([url]) => url.endsWith('/lease'))
        .map(([, init]) => JSON.parse(String(init?.body)) as { viewerId: string; fp: string });
    const leaseReply = (viewerJwt: string): Reply => ({
      status: 200,
      body: { data: { viewerJwt, expiresAt: Date.now() + 300_000 } },
    });
    /** the signalling dial, which spends the token the create route minted, as it does before any channel opens. */
    const dial = async () => {
      await act(async () => {
        await wired.signaling!.mintToken();
      });
    };
    const present = async () => {
      let token: string | undefined;
      await act(async () => {
        token = await wired.peer!.leaseToken!();
      });
      return token;
    };

    it('is asked for with the grant, bound to this run’s fingerprint, and leaves the dial its own token', async () => {
      await open();
      expect(leaseAsks()).toEqual([{ viewerId: GRANT.viewerId, fp: 'sha-256 AA:BB' }]);
      let dialled: string | undefined;
      await act(async () => {
        dialled = await wired.signaling!.mintToken();
      });
      expect(dialled).toBe(GRANT.viewerJwt);
      expect(leaseAsks()).toHaveLength(1);
    });

    it('is the token presented when swoop-control opens, with no second ask', async () => {
      lease = leaseReply('prefetched.jwt');
      await open();
      await dial();
      lease = leaseReply('late.jwt');
      expect(await present()).toBe('prefetched.jwt');
      expect(leaseAsks()).toHaveLength(1);
    });

    it('is waited for when swoop-control opens before it is answered', async () => {
      let answer!: () => void;
      leaseHeld = new Promise<void>((resolve) => (answer = resolve));
      lease = leaseReply('prefetched.jwt');
      await open();
      await dial();
      let token: string | undefined;
      const presented = act(async () => {
        token = await wired.peer!.leaseToken!();
      });
      answer();
      await presented;
      expect(token).toBe('prefetched.jwt');
      expect(leaseAsks()).toHaveLength(1);
    });

    it('is asked for again when it is 45 s old by the time swoop-control opens', async () => {
      lease = leaseReply('prefetched.jwt');
      await open();
      await dial();
      jest.setSystemTime(Date.now() + 46_000);
      lease = leaseReply('fresh.jwt');
      expect(await present()).toBe('fresh.jwt');
      expect(leaseAsks()).toHaveLength(2);
    });

    it('is asked for once per peer connection, each for its own fingerprint, and never presented to another', async () => {
      identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02'];
      lease = leaseReply('first.jwt');
      await open();
      const firstPeer = wired.peer!;

      lease = leaseReply('second.jwt');
      act(() => swoop.reconnect());
      await flush();
      expect(mints()).toHaveLength(2);
      expect(wired.peer).not.toBe(firstPeer);
      await dial();

      expect(leaseAsks().map((ask) => ask.fp)).toEqual(['sha-256 01:01', 'sha-256 02:02']);
      expect(await present()).toBe('second.jwt');
      expect(leaseAsks()).toHaveLength(2);
    });

    /**
     * the ask shares the create's per-minute budget, so a run the ladder
     * started on its own leaves it to the create and asks when the channel
     * opens, as it did before the ask moved to the grant.
     */
    describe('on a run the reconnect ladder started', () => {
      /** the first run's path drops, and the ladder's next run gets as far as its grant. */
      const ladderRun = async () => {
        await open();
        const firstPeer = wired.peer!;
        act(() => firstPeer.onClosed!('timeout'));
        await advance(30_000);
        expect(mints()).toHaveLength(2);
        expect(wired.peer).not.toBe(firstPeer);
      };

      it('is not asked for at the grant', async () => {
        identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02'];
        await ladderRun();
        await dial();
        expect(leaseAsks().map((ask) => ask.fp)).toEqual(['sha-256 01:01']);
      });

      it('is asked for when swoop-control opens, for that run’s fingerprint', async () => {
        identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02'];
        await ladderRun();
        await dial();
        lease = leaseReply('on-open.jwt');
        expect(await present()).toBe('on-open.jwt');
        expect(leaseAsks().map((ask) => ask.fp)).toEqual(['sha-256 01:01', 'sha-256 02:02']);
      });

      it('is asked for at the grant again on the operator’s reconnect after it', async () => {
        identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02', 'sha-256 03:03'];
        await ladderRun();
        act(() => swoop.reconnect());
        await flush();
        expect(mints()).toHaveLength(3);
        expect(leaseAsks().map((ask) => ask.fp)).toEqual(['sha-256 01:01', 'sha-256 03:03']);
      });
    });

    it('is asked for at the grant on the quality menu’s restart', async () => {
      identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02'];
      await open();
      act(() => wired.session!.restart());
      await flush();
      expect(mints()).toHaveLength(2);
      expect(leaseAsks().map((ask) => ask.fp)).toEqual(['sha-256 01:01', 'sha-256 02:02']);
    });

    it('that failed falls back to asking when swoop-control opens, and says nothing until then', async () => {
      lease = { status: 503, body: { detail: 'unavailable' } };
      await open();
      await dial();
      expect(swoop.state).toBe('connecting');
      expect(swoop.error).toBeNull();

      lease = leaseReply('fresh.jwt');
      expect(await present()).toBe('fresh.jwt');
      expect(leaseAsks()).toHaveLength(2);
    });

    it('that was refused ends the session only when swoop-control opens, on the same refusal as before', async () => {
      lease = { status: 403, body: { code: 'machine_excluded', detail: 'swoop is excluded on this machine.' } };
      await open();
      await dial();
      expect(swoop.state).toBe('connecting');
      expect(swoop.refusal).toBeNull();

      await act(async () => {
        await expect(wired.peer!.leaseToken!()).rejects.toThrow('swoop is excluded on this machine.');
      });
      expect(leaseAsks()).toHaveLength(2);
      expect(swoop.state).toBe('ended');
      expect(swoop.error).toBe('swoop is excluded on this machine.');
      expect(swoop.retryIn).toBeNull();
    });

    it('refused on the plan names the plan only when swoop-control opens', async () => {
      lease = { status: 402, body: { code: 'plan_required', detail: "this site's plan doesn't include swoop. upgrade to continue." } };
      await open();
      await dial();
      expect(swoop.refusal).toBeNull();

      await act(async () => {
        await expect(wired.peer!.leaseToken!()).rejects.toThrow("this site's plan doesn't include swoop. upgrade to continue.");
      });
      expect(swoop.state).toBe('ended');
      expect(swoop.refusal).toBe('plan_required');
      expect(swoop.retryIn).toBeNull();
    });

    /**
     * a server that mints the first lease beside the connect token: the page
     * asks the lease route for nothing before the first renewal. a grant with
     * none, an older server's, takes the path above.
     */
    describe('carried in the grant', () => {
      beforeEach(() => {
        mint = { status: 201, body: { data: { ...GRANT, leaseJwt: 'granted.jwt' } } };
      });

      it('is the token presented when swoop-control opens, and the lease route is never asked', async () => {
        await open();
        await dial();
        expect(await present()).toBe('granted.jwt');
        expect(leaseAsks()).toEqual([]);
      });

      it('leaves the dial the connect token', async () => {
        await open();
        let dialled: string | undefined;
        await act(async () => {
          dialled = await wired.signaling!.mintToken();
        });
        expect(dialled).toBe(GRANT.viewerJwt);
      });

      it('is presented once: a second ask goes to the lease route', async () => {
        await open();
        await dial();
        expect(await present()).toBe('granted.jwt');
        lease = leaseReply('renewed-on-reopen.jwt');
        expect(await present()).toBe('renewed-on-reopen.jwt');
        expect(leaseAsks()).toHaveLength(1);
      });

      it('is used on a run the reconnect ladder started too', async () => {
        identities.fingerprints = ['sha-256 01:01', 'sha-256 02:02'];
        await open();
        const firstPeer = wired.peer!;
        act(() => firstPeer.onClosed!('timeout'));
        await advance(30_000);
        expect(mints()).toHaveLength(2);
        expect(wired.peer).not.toBe(firstPeer);
        await dial();
        expect(await present()).toBe('granted.jwt');
        expect(leaseAsks()).toEqual([]);
      });

      it('is set aside for the lease route when it is 45 s old by the time swoop-control opens', async () => {
        await open();
        await dial();
        jest.setSystemTime(Date.now() + 46_000);
        lease = leaseReply('fresh.jwt');
        expect(await present()).toBe('fresh.jwt');
        expect(leaseAsks()).toHaveLength(1);
      });
    });
  });

  describe('a machine that never answers', () => {
    // the faked peer never times out on its own: each `silent()` is a run whose
    // offer went unanswered. the ladder's next run starts within 30 s, and the
    // clock then moves on without firing every timer a live session holds.
    const silent = () => act(() => wired.peer!.onError!('host_silent'));

    async function laterBy(ms: number) {
      await advance(30_000);
      jest.setSystemTime(Date.now() + ms);
    }

    async function picture() {
      act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
      await flush();
    }

    it('stops retrying after ten minutes without a picture, and says what to check', async () => {
      // bryant place's m5 max: every streamer failed before it answered, and the
      // tab asked again about every 45 s for two hours (2026-10-12)
      await open();
      silent();
      await laterBy(10 * 60_000);
      expect(mints()).toHaveLength(2);
      silent();

      expect(swoop.state).toBe('error');
      expect(swoop.error).toMatch(/has not answered for ten minutes/);
      expect(swoop.retryIn).toBeNull();
      await advance(10 * 60_000);
      expect(mints()).toHaveLength(2);
    });

    it('a picture in between starts the ten minutes again', async () => {
      await open();
      silent();
      await laterBy(9 * 60_000);
      await picture();
      expect(swoop.state).toBe('connected');

      silent();
      await laterBy(9 * 60_000);
      silent();
      expect(swoop.error).toBe('this machine did not answer.');
      expect(swoop.retryIn).not.toBeNull();
    });

    it('any other end in between starts the ten minutes again', async () => {
      // a reboot: the machine goes offline for longer than the limit, and its
      // first offer once it is back must not stop the viewer on the spot
      await open();
      silent();
      mint = { status: 409, body: { code: 'machine_offline', detail: 'this machine is offline; swoop cannot reach it until it reconnects.' } };
      await laterBy(11 * 60_000);
      expect(swoop.error).toBe('this machine is offline; swoop cannot reach it until it reconnects.');

      mint = { status: 201, body: { data: GRANT } };
      await advance(30_000);
      silent();
      expect(swoop.error).toBe('this machine did not answer.');
      expect(swoop.retryIn).not.toBeNull();
    });

    it('a reconnect after it stopped tries again', async () => {
      await open();
      silent();
      await laterBy(10 * 60_000);
      silent();
      expect(swoop.retryIn).toBeNull();
      const tries = mints().length;

      act(() => swoop.reconnect());
      await flush();
      expect(mints()).toHaveLength(tries + 1);
      act(() => wired.peer!.onError!('host_silent'));
      expect(swoop.retryIn).not.toBeNull();
    });
  });

  /**
   * a machine that will not start a session says so on its record and nothing
   * on the wire: its agent refused the spawn, or its streamer died before it
   * answered. the record is read while the offer waits, so the page leaves on
   * the machine's word and not twenty seconds on at the peer's answer timer.
   * tec-b4a, 2026-11-29: a display mode change ended the streamer, the agent
   * refused the next start for its crash backoff, and the page sat on that
   * session until "this machine did not answer", 31 s to the next picture.
   */
  describe('a machine that ended the session before it answered', () => {
    it('is left as soon as its record says so, and the next session is asked for on the ladder', async () => {
      await open();
      expect(swoop.state).toBe('connecting');

      // the agent's refusal lands on the record a second after the create
      record = ended('host_exit');
      await advance(3_000);
      expect(swoop.state).toBe('error');
      expect(swoop.error).toBe('this machine could not start the session.');
      expect(swoop.retryIn).not.toBeNull();
      expect(mints()).toHaveLength(1);

      await advance(30_000);
      expect(mints().length).toBeGreaterThan(1);
    });

    // an exit the page has no sentence for is where the machine's own words matter most
    it("carries the machine's own words while the next session waits on the ladder", async () => {
      const detail = 'error: d3d11 device lost (0x887A0005)';
      await open();
      record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'host_exit', endDetail: detail } } };
      await advance(3_000);
      expect(swoop.error).toBe('this machine could not start the session.');
      expect(swoop.endDetail).toBe(detail);
      expect(swoop.retryIn).not.toBeNull();
    });

    it("a refusal that is final stops there, with the machine's reason and no countdown", async () => {
      await open();
      record = ended('spawn_rate_ceiling');
      await advance(3_000);
      expect(swoop.state).toBe('error');
      expect(swoop.error).toMatch(/too many swoop starts/);
      expect(swoop.refusal).toBe('spawn_rate_ceiling');
      expect(swoop.retryIn).toBeNull();

      await advance(60_000);
      expect(mints()).toHaveLength(1);
    });

    it.each([
      ['connecting', 'capture: no attached output to duplicate', /no active display/],
      ['retry pending', 'capture: no attached output to duplicate', /no active display/],
      [
        'connecting',
        String.raw`capture: could not duplicate \\.\DISPLAY2: no attached output named \\.\DISPLAY2 (0x887A0002); display \\.\DISPLAY2 1920x1080`,
        /selected display/,
      ],
      [
        'retry pending',
        String.raw`capture: capture of \\.\DISPLAY1 failed: no attached output named \\.\DISPLAY1 (0x887A0002)`,
        /selected display/,
      ],
    ] as const)('stops on the first confirmed missing display (%s, %s)', async (phase, endDetail, message) => {
      await open();
      if (phase === 'retry pending') {
        // Capture can fail well after the initial record checks have finished.
        await advance(43_000);
        act(() => wired.peer!.onClosed!('timeout'));
      }
      record = { status: 200, body: { data: { sid: GRANT.sid, state: 'ended', endReason: 'no_capture_source', endDetail } } };
      await advance(phase === 'connecting' ? 3_000 : 30_000);
      expect(swoop.state).toBe('error');
      expect(swoop.error).toMatch(message);
      expect(swoop.refusal).toBe('no_capture_source');
      expect(swoop.endDetail).toBe(endDetail);
      expect(swoop.retryIn).toBeNull();
      await advance(60_000);
      expect(mints()).toHaveLength(1);
    });

    it('a streamer that died at start is retried with its reason, and final the second time in a row', async () => {
      await open();
      record = ended('no_capture_source');
      await advance(3_000);
      expect(swoop.error).toMatch(/can't capture its screen/);
      expect(swoop.retryIn).not.toBeNull();

      // the next session's streamer dies the same way
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      await advance(3_000);
      expect(swoop.refusal).toBe('no_capture_source');
      expect(swoop.retryIn).toBeNull();
      await advance(60_000);
      expect(mints()).toHaveLength(2);
    });

    it('reads the record three times while a picture is awaited, and no more', async () => {
      await open();
      await advance(60_000);
      expect(recordReads()).toHaveLength(3);
      expect(swoop.state).toBe('connecting');
    });

    it('leaves a restart bye that is being settled to say what it was', async () => {
      await open();
      // a service stop is recorded as host_exit, and its bye is read off the record first
      let answer: (reply: Response) => void = () => undefined;
      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
      act(() => wired.peer!.onClosed!('restart'));
      record = ended('host_exit');
      await advance(3_000);
      expect(swoop.state).toBe('connecting');

      await act(async () => answer({ ok: true, status: 200, json: async () => record.body } as Response));
      await flush();
      expect(swoop.restarting).toBe(true);
      expect(swoop.error).toBeNull();
    });

    it('leaves an end that was somebody’s decision to its bye', async () => {
      await open();
      record = ended('killed');
      await advance(10_000);
      expect(swoop.state).toBe('connecting');
      expect(mints()).toHaveLength(1);
    });

    it('stops reading once the picture is up', async () => {
      await open();
      act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
      await flush();
      expect(swoop.state).toBe('connected');
      const reads = recordReads().length;

      record = ended('host_exit');
      await advance(10_000);
      expect(recordReads()).toHaveLength(reads);
      expect(swoop.state).toBe('connected');
    });

    it('counts toward the ten minutes a machine may go without a picture', async () => {
      await open();
      record = ended('host_exit');
      await advance(3_000);
      expect(swoop.retryIn).not.toBeNull();

      // the next session is refused the same way, ten minutes after the first
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      jest.setSystemTime(Date.now() + 10 * 60_000);
      await advance(3_000);
      expect(swoop.error).toMatch(/has not answered for ten minutes/);
      expect(swoop.retryIn).toBeNull();
    });
  });

  it('tells the peer when an answer can come back over signalling', async () => {
    await open();

    act(() => wired.signaling!.onStatus!('reconnecting'));
    act(() => wired.signaling!.onStatus!('open'));
    expect(wired.signalOpen).toEqual([false, true]);
  });

  /**
   * tec-b4a rebooting, 2026-10-31: the last frame stayed up under "poor
   * connection" for minutes. a path that is gone is not a slow one.
   */
  it('a machine that went away with the picture up reads as lost, not as a poor connection', async () => {
    await open();
    act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
    await flush();
    expect(swoop.state).toBe('connected');

    wired.linkUp = false;
    act(() => wired.signaling!.onStatus!('reconnecting'));
    await advance(5 * 60_000);

    render(
      <TooltipProvider>
        <SwoopToolbar
          session={null}
          machineId={MACHINE}
          state={swoop.state}
          error={swoop.error}
          stats={swoop.stats}
          retryIn={swoop.retryIn}
          onEnd={() => {}}
          onReconnect={() => {}}
          statsOpen={false}
          onToggleStats={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('session-badge')).toHaveTextContent('connection lost');
  });

  it('a machine that said it is restarting keeps saying so until its picture is back', async () => {
    await open();
    act(() => wired.peer!.onClosed!('restart'));
    await flush();
    expect(swoop.state).toBe('ended');
    expect(swoop.restarting).toBe(true);
    expect(swoop.retryIn).not.toBeNull();

    // the next session finds nobody home while it boots.
    await advance(30_000);
    expect(mints()).toHaveLength(2);
    act(() => wired.peer!.onError!('host_silent'));
    expect(swoop.restarting).toBe(true);
    expect(swoop.retryIn).not.toBeNull();

    await advance(30_000);
    act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
    await flush();
    expect(swoop.state).toBe('connected');
    expect(swoop.restarting).toBe(false);
  });

  it('an offline machine stops reading as restarting after ten minutes, and the api says what it is', async () => {
    await open();
    act(() => wired.peer!.onClosed!('restart'));
    // the ten minutes run from the record saying it is a restart
    await flush();
    mint = { status: 409, body: { detail: 'this machine is offline', code: 'machine_offline' } };

    await advance(9 * 60_000);
    expect(swoop.restarting).toBe(true);
    await advance(60_000);
    expect(swoop.restarting).toBe(false);
    expect(swoop.error).toBe('this machine is offline');
    expect(swoop.retryIn).not.toBeNull();
  });

  it('a lapsed login during a restart asks to sign in, instead of waiting on the machine', async () => {
    await open();
    act(() => wired.peer!.onClosed!('restart'));
    mint = { status: 401, body: {} };
    await advance(30_000);

    expect(swoop.restarting).toBe(false);
    expect(swoop.error).toBe('sign in again to resume.');
  });

  /**
   * a machine removed from the site ends its sessions as `machine_removed`, and
   * its agent byes its viewers `restart` as it unpairs, as for any service stop.
   * the record says which, so the page says the machine left instead of waiting
   * on it to come back.
   */
  it('a machine that left the site says so at its restart, and stops', async () => {
    await open();
    record = ended('machine_removed');

    act(() => wired.peer!.onClosed!('restart'));
    await flush();
    expect(swoop.restarting).toBe(false);
    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('machine_removed');
    expect(swoop.error).toBe('this machine has left the site.');
    expect(swoop.retryIn).toBeNull();
    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  it('a retry whose record says the machine left the site stops there, and says so', async () => {
    await open();
    act(() => wired.peer!.onClosed!('timeout'));
    record = ended('machine_removed');

    await advance(30_000);
    expect(mints()).toHaveLength(1);
    expect(swoop.state).toBe('error');
    expect(swoop.error).toBe('this machine has left the site.');
    expect(swoop.retryIn).toBeNull();
  });

  // the backstop for a leave the server never saw: the tray's own, or a stale link
  it('a mint the api answers machine_not_found says the machine left the site, and stops', async () => {
    mint = { status: 404, body: { code: 'machine_not_found', detail: 'machine not found' } };
    await open();

    expect(swoop.state).toBe('error');
    expect(swoop.refusal).toBe('machine_removed');
    expect(swoop.error).toBe('this machine has left the site.');
    expect(swoop.retryIn).toBeNull();
    await advance(60_000);
    expect(mints()).toHaveLength(1);
  });

  it('a picture that is still coming has no link to lose', async () => {
    wired.linkUp = false;
    await open();
    await advance(2_000);
    act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
    await flush();

    expect(swoop.state).toBe('connected');
    expect(swoop.stats.linkUp).toBe(true);
  });

  it('a machine that never came back from a restart stops saying it is restarting', async () => {
    await open();
    act(() => wired.peer!.onClosed!('restart'));
    await advance(30_000);
    act(() => wired.peer!.onError!('host_silent'));
    await advance(30_000);
    jest.setSystemTime(Date.now() + 10 * 60_000);
    act(() => wired.peer!.onError!('host_silent'));

    expect(swoop.state).toBe('error');
    expect(swoop.error).toMatch(/has not answered for ten minutes/);
    expect(swoop.restarting).toBe(false);
  });

  describe('owlette swoop closing the window', () => {
    let ua: jest.SpyInstance;
    const close = () =>
      act(() => {
        window.dispatchEvent(new Event('owlette:close'));
      });

    beforeEach(() => {
      ua = jest.spyOn(navigator, 'userAgent', 'get');
    });
    afterEach(() => ua.mockRestore());

    it('ends the session in the app, with one DELETE saying closed', async () => {
      ua.mockReturnValue('Mozilla/5.0 owlette-swoop-viewer/0.0.0');
      const view = await open();

      close();
      expect(swoop.state).toBe('ended');
      expect(swoop.retryIn).toBeNull();
      view.unmount();
      await advance(60_000);

      expect(deletes()).toHaveLength(1);
      expect(JSON.parse(String(deletes()[0][1]?.body))).toEqual({
        endReason: 'closed',
        viewerReason: 'closed',
        viewerId: GRANT.viewerId,
      });
    });

    it('does nothing in a browser', async () => {
      ua.mockReturnValue('Mozilla/5.0 Chrome/140.0');
      await open();

      close();
      expect(swoop.state).not.toBe('ended');
      await advance(60_000);

      expect(deletes()).toHaveLength(0);
    });
  });
});

describe('useSwoopSession — control across a reload of the tab', () => {
  const mintBody = (index: number) => JSON.parse(String(mints()[index][1]?.body)) as { continuity?: string };

  beforeEach(() => {
    sessionStorage.clear();
    mint = { status: 201, body: { data: { ...GRANT, continuity: 'continuity-1' } } };
  });

  it('a page loaded again in the same tab presents the last control session’s continuity', async () => {
    await open();
    expect(mintBody(0).continuity).toBeUndefined();

    // a reload runs no unmount: the next page simply mounts in the same tab.
    await open();
    expect(mintBody(1).continuity).toBe('continuity-1');
  });

  it('the operator’s end forgets it, so the next page asks again', async () => {
    await open();
    act(() => swoop.end());

    await open();
    expect(mintBody(1).continuity).toBeUndefined();
  });

  it('a kill forgets it', async () => {
    await open();
    record = ended('killed');
    act(() => wired.peer!.onClosed!('kill'));
    await flush();

    await open();
    expect(mintBody(1).continuity).toBeUndefined();
  });

  it('this user’s own revocation forgets it', async () => {
    await open();
    record = ended('revoked', 'user-me');
    act(() => wired.peer!.onClosed!('kill'));
    await flush();

    await advance(30_000);
    expect(mintBody(1).continuity).toBeUndefined();
  });

  it('someone else’s revocation keeps it, so this viewer comes back in control', async () => {
    await open();
    record = ended('revoked', 'user-other');
    act(() => wired.peer!.onClosed!('kill'));
    await flush();

    await advance(30_000);
    expect(mintBody(1).continuity).toBe('continuity-1');
  });

  it('a kick of this user forgets it, so their rejoin asks again', async () => {
    await open();
    record = ended('kicked', 'user-me');
    act(() => wired.peer!.onClosed!('kill'));
    await flush();

    act(() => swoop.reconnect());
    await flush();
    expect(mintBody(1).continuity).toBeUndefined();
  });

  it('a kick of someone else keeps it', async () => {
    await open();
    record = ended('kicked', 'user-other');
    act(() => wired.peer!.onClosed!('kill'));
    await flush();

    await advance(30_000);
    expect(mintBody(1).continuity).toBe('continuity-1');
  });
});

describe('useSwoopSession — the step-up answer', () => {
  const mintBody = (index: number) => JSON.parse(String(mints()[index][1]?.body)) as { mfaProof?: unknown };

  beforeEach(() => {
    sessionStorage.clear();
    mint = { status: 401, body: { code: 'step_up_required', detail: 'confirm your identity to take control.' } };
  });

  /** answer the dialog; the answer settles once the create it rides on has answered. */
  async function answer(proof: Parameters<UseSwoopSession['stepUp']['submitProof']>[0]) {
    let settled!: Promise<void>;
    act(() => {
      settled = swoop.stepUp.submitProof(proof);
    });
    // handled here, since it may reject before the test's own expectation attaches
    settled.catch(() => undefined);
    await flush();
    return settled;
  }

  it('a proof rides on exactly one retry of the create', async () => {
    await open();
    expect(swoop.stepUp.required).toBe(true);

    mint = { status: 201, body: { data: GRANT } };
    await expect(answer({ code: '123456' })).resolves.toBeUndefined();

    expect(mints()).toHaveLength(2);
    expect(mintBody(1).mfaProof).toEqual({ code: '123456' });
    expect(swoop.stepUp.required).toBe(false);
    expect(wired.session).not.toBeNull();
  });

  it('the run a proof rides on asks for its first lease at the grant', async () => {
    await open();
    mint = { status: 201, body: { data: GRANT } };
    await answer({ code: '123456' });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/lease'))).toHaveLength(1);
  });

  it('a window opened in the browser retries the create once, with no proof in it', async () => {
    await open();
    expect(swoop.stepUp.required).toBe(true);

    mint = { status: 201, body: { data: GRANT } };
    await expect(answer(STEP_UP_WINDOW_OPEN)).resolves.toBeUndefined();

    expect(mints()).toHaveLength(2);
    expect(mintBody(1)).not.toHaveProperty('mfaProof');
    expect(swoop.stepUp.required).toBe(false);
    expect(wired.session).not.toBeNull();
  });

  it('a refused proof rejects with what to say and keeps the step-up open, with no failure and no retry', async () => {
    await open();

    mint = { status: 400, body: { error: 'invalid verification code', code: 'invalid_mfa_proof' } };
    await expect(answer({ code: '123456' })).rejects.toThrow("that code didn't work. try again.");

    expect(swoop.stepUp.required).toBe(true);
    expect(swoop.state).toBe('authorizing');
    expect(swoop.error).toBeNull();
    expect(swoop.refusal).toBeNull();
    await advance(60_000);
    expect(mints()).toHaveLength(2);

    mint = { status: 201, body: { data: GRANT } };
    await expect(answer({ code: '654321' })).resolves.toBeUndefined();
    expect(mintBody(2).mfaProof).toEqual({ code: '654321' });
    expect(swoop.stepUp.required).toBe(false);
  });

  it("a refusal that is not the ceremony's closes the step-up and is the stage's to say", async () => {
    await open();

    mint = { status: 403, body: { code: 'swoop_disabled', detail: 'swoop is not enabled for this site.' } };
    await expect(answer({ code: '123456' })).resolves.toBeUndefined();

    expect(swoop.stepUp.required).toBe(false);
    expect(swoop.refusal).toBe('swoop_disabled');
    expect(swoop.error).toBe('swoop is not enabled for this site.');
  });

  it('cancelling a check that hangs closes the step-up and lets its run go', async () => {
    await open();

    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => undefined));
    let settled!: Promise<void>;
    act(() => {
      settled = swoop.stepUp.submitProof({ code: '123456' });
    });
    await flush();
    expect(swoop.stepUp.required).toBe(true);

    act(() => swoop.stepUp.cancel());
    await flush();

    await expect(settled).resolves.toBeUndefined();
    expect(swoop.stepUp.required).toBe(false);
    expect(swoop.stepUp.cancelled).toBe(true);
    expect(swoop.state).toBe('ended');
    expect(mints()).toHaveLength(2);
  });

  it('cancelling ends the ask, and a reconnect asks again', async () => {
    await open();

    act(() => swoop.stepUp.cancel());
    expect(swoop.state).toBe('ended');
    expect(swoop.stepUp.cancelled).toBe(true);

    act(() => swoop.reconnect());
    await flush();
    expect(swoop.stepUp.cancelled).toBe(false);
    expect(swoop.stepUp.required).toBe(true);
    expect(mints()).toHaveLength(2);
  });
});

describe('useSwoopSession — a picture that froze', () => {
  const STALL = `${SESSIONS}/${GRANT.sid}/stall`;
  const reports = () =>
    fetchMock.mock.calls
      .filter(([url]) => url === STALL)
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  const mintBody = (index: number) => JSON.parse(String(mints()[index][1]?.body)) as { continuity?: string };

  /** the element's own counters, which the watchdog reads as what was shown. */
  const quality = { totalVideoFrames: 0, droppedVideoFrames: 0 };
  /** a picture that had been showing before it froze. */
  const SHOWN = 100;
  const video = HTMLVideoElement.prototype as unknown as Record<string, unknown>;

  beforeEach(() => {
    sessionStorage.clear();
    Object.assign(picture, { metaRecords: 0, rvfcCallbacks: 0, codec: 'hevc', stats: [], drawnFrames: 0, startHangs: false, statsHeld: null });
    Object.assign(picture.element, { paused: false, readyState: 4 });
    picture.reattach.mockReset();
    picture.reattach.mockImplementation(async () => undefined);
    Object.assign(quality, { totalVideoFrames: SHOWN, droppedVideoFrames: 0 });
    // a playing element with a frame in hand and a box on screen, until a test
    // says otherwise; jsdom has none of it.
    Object.defineProperty(video, 'paused', { configurable: true, get: () => picture.element.paused });
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => picture.element.readyState });
    video.getVideoPlaybackQuality = () => ({ ...quality });
    video.getBoundingClientRect = () => ({ x: 0, y: 0, width: 1280, height: 720 });
  });

  afterEach(() => {
    for (const key of ['paused', 'readyState', 'getVideoPlaybackQuality', 'getBoundingClientRect']) delete video[key];
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  const setVisibility = (state: DocumentVisibilityState) =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });

  /** the picture shows every frame the host sends, one stats tick a second. */
  async function show(seconds: number) {
    for (let i = 0; i < seconds; i += 1) {
      picture.metaRecords += 60;
      quality.totalVideoFrames += 60;
      picture.rvfcCallbacks += 60;
      await advance(1000);
    }
  }

  /** a dead picture the reconnect ladder replaces: the stall, then the new session. */
  async function reconnectedOnce() {
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reconnecting');
    await advance(30_000);
    await connect();
  }

  const RENDER_STATS = [
    { framesReceived: 100, framesDecoded: 100 },
    { framesReceived: 280, framesDecoded: 280 },
  ];
  const HEVC_DECODE_STATS = [
    { framesReceived: 100, framesDecoded: 100, codecMimeType: 'video/H265' },
    { framesReceived: 280, framesDecoded: 100, codecMimeType: 'video/H265' },
  ];

  /** a reattach that leaves the element reloaded but dead: paused, no frame, counters at zero. */
  const reattachBreaksTheElement = () =>
    picture.reattach.mockImplementation(async () => {
      Object.assign(picture.element, { paused: true, readyState: 1 });
      quality.totalVideoFrames = 0;
    });

  /** the picture's first play: the peer hands the receiver its track. */
  async function connect() {
    act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
    await flush();
  }

  /** the host keeps sending and nothing is shown, one stats tick a second. */
  async function freeze(seconds: number) {
    for (let i = 0; i < seconds; i += 1) {
      picture.metaRecords += 60;
      await advance(1000);
    }
  }

  it('ends a dead hevc decoder with picture_stalled, reports it, and the next session offers h.264 alone', async () => {
    mint = { status: 201, body: { data: { ...GRANT, continuity: 'continuity-1' } } };
    picture.stats = [
      { framesReceived: 100, framesDecoded: 100, codecMimeType: 'video/H265' },
      { framesReceived: 280, framesDecoded: 100, codecMimeType: 'video/H265' },
    ];
    await open();
    await connect();
    expect(wired.peer!.codec).toBe('auto');

    await freeze(5);
    expect(swoop.state).toBe('ended');
    expect(swoop.retryIn).not.toBeNull();
    expect(swoop.stats.stall).toEqual({ recovery: 'reconnecting', episodes: 1, kind: 'decode' });
    expect(reports()).toEqual([
      {
        viewerId: GRANT.viewerId,
        kind: 'decode',
        action: 'reconnect',
        codec: 'hevc',
        stalledMs: 3000,
        hostFrames: 180,
        before: { framesReceived: 100, framesDecoded: 100, codecMimeType: 'video/H265' },
        after: { framesReceived: 280, framesDecoded: 100, codecMimeType: 'video/H265' },
      },
    ]);

    await advance(30_000);
    expect(mints()).toHaveLength(2);
    // a transient end: the record stays, so the continuity it names still counts.
    expect(deletes()).toHaveLength(0);
    expect(mintBody(1).continuity).toBe('continuity-1');
    expect(wired.peer!.codec).toBe('h264');
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  it('stays unarmed in a browser that never counts a frame of the stream', async () => {
    quality.totalVideoFrames = 0;
    await open();
    await connect();
    await freeze(30);
    expect(swoop.state).toBe('connected');
    expect(reports()).toHaveLength(0);
  });

  it('never fires while the picture is shown, however still the desktop', async () => {
    await open();
    await connect();
    for (let i = 0; i < 30; i += 1) {
      picture.metaRecords += 2;
      quality.totalVideoFrames += 2;
      picture.rvfcCallbacks += 2;
      await advance(1000);
    }
    expect(swoop.state).toBe('connected');
    expect(reports()).toHaveLength(0);
  });

  /**
   * smooth scaling's canvas draws every frame the host sends, over a video at
   * opacity 0 that chromium counts every frame of as dropped.
   */
  async function drawOnCanvas(seconds: number) {
    for (let i = 0; i < seconds; i += 1) {
      picture.metaRecords += 60;
      quality.totalVideoFrames += 60;
      quality.droppedVideoFrames += 60;
      picture.rvfcCallbacks += 60;
      picture.drawnFrames += 60;
      await advance(1000);
    }
  }

  it('never fires while smooth scaling’s canvas draws, though the element counts every frame dropped', async () => {
    await open();
    await connect();
    await drawOnCanvas(12);
    expect(swoop.state).toBe('connected');
    expect(swoop.stats.stall).toEqual({ recovery: 'none', episodes: 0, kind: null });
    expect(reports()).toHaveLength(0);
  });

  it('declares a picture whose canvas stops drawing while the host still sends', async () => {
    await open();
    await connect();
    await drawOnCanvas(3);
    for (let i = 0; i < 5; i += 1) {
      picture.metaRecords += 60;
      quality.totalVideoFrames += 60;
      quality.droppedVideoFrames += 60;
      await advance(1000);
    }
    expect(reports()).toHaveLength(1);
    expect(swoop.stats.stall.episodes).toBe(1);
  });

  it('counts a frame the canvas drew after a reattach as the picture back', async () => {
    picture.stats = [...RENDER_STATS];
    picture.reattach.mockImplementation(async () => {
      // the reloaded element counts from zero, and under the canvas shows none of its own
      quality.totalVideoFrames = 0;
      quality.droppedVideoFrames = 0;
    });
    await open();
    await connect();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reattaching');

    picture.drawnFrames += 30;
    await advance(2000);
    expect(swoop.state).toBe('connected');
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  it('does not take the canvas’s earlier draws for a reloaded element’s new frames', async () => {
    picture.stats = [...RENDER_STATS];
    picture.drawnFrames = 100;
    picture.reattach.mockImplementation(async () => {
      quality.totalVideoFrames = 0;
      quality.droppedVideoFrames = 0;
    });
    await open();
    await connect();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reattaching');

    await advance(2000);
    expect(swoop.state).toBe('ended');
    expect(swoop.stats.stall.recovery).toBe('reconnecting');
  });

  it('reattaches a picture that decodes but never paints, and keeps the session once frames show', async () => {
    picture.stats = [
      { framesReceived: 100, framesDecoded: 100 },
      { framesReceived: 280, framesDecoded: 280 },
    ];
    picture.reattach.mockImplementation(async () => {
      quality.totalVideoFrames += 30;
      picture.rvfcCallbacks += 30;
    });
    await open();
    await connect();

    await freeze(5);
    expect(picture.reattach).toHaveBeenCalledTimes(1);
    expect(swoop.stats.stall.recovery).toBe('reattaching');
    expect(reports().map((report) => [report.kind, report.action])).toEqual([['render', 'reattach']]);

    await advance(2000);
    expect(swoop.state).toBe('connected');
    expect(swoop.stats.stall.recovery).toBe('none');
    expect(mints()).toHaveLength(1);
  });

  it('replaces the session when the reattached picture still shows nothing two seconds on', async () => {
    picture.stats = [
      { framesReceived: 100, framesDecoded: 100 },
      { framesReceived: 280, framesDecoded: 280 },
    ];
    await open();
    await connect();

    await freeze(5);
    await advance(2000);
    expect(swoop.state).toBe('ended');
    expect(swoop.stats.stall.recovery).toBe('reconnecting');

    await advance(30_000);
    expect(mints()).toHaveLength(2);
    // only a dead decoder changes the codec.
    expect(wired.peer!.codec).toBe('auto');
  });

  it('escalates a reattach that leaves the element paused with no frame, rather than giving up', async () => {
    picture.stats = [...RENDER_STATS];
    reattachBreaksTheElement();
    await open();
    await connect();

    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reattaching');
    await advance(2000);
    expect(swoop.state).toBe('ended');
    expect(swoop.stats.stall.recovery).toBe('reconnecting');

    await advance(30_000);
    expect(mints()).toHaveLength(2);
  });

  it('waits out a hidden tab during the reattach check, then escalates a picture still dead', async () => {
    picture.stats = [...RENDER_STATS];
    reattachBreaksTheElement();
    await open();
    await connect();

    await freeze(5);
    setVisibility('hidden');
    await advance(4000);
    expect(swoop.state).toBe('connected');
    expect(swoop.stats.stall.recovery).toBe('reattaching');

    setVisibility('visible');
    await advance(2000);
    expect(swoop.state).toBe('ended');
    expect(swoop.stats.stall.recovery).toBe('reconnecting');
  });

  it.each([
    ['the operator’s end', () => swoop.end()],
    ['a kill', () => wired.peer!.onClosed!('kill')],
  ])('%s during the reattach check clears the stall notice', async (_what, endIt) => {
    picture.stats = [...RENDER_STATS];
    await open();
    await connect();

    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reattaching');
    act(() => endIt());
    // a kill ends the run once its record is read
    await flush();
    expect(swoop.state).toBe('ended');
    expect(swoop.stats.stall.recovery).toBe('none');
    await advance(5000);
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  it('a machine that left the site while its picture was being replaced says so, with no stall notice over it', async () => {
    await open();
    await connect();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reconnecting');

    record = ended('machine_removed');
    await advance(30_000);
    expect(swoop.state).toBe('error');
    expect(swoop.error).toBe('this machine has left the site.');
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  it('reconnects on its own twice in ten minutes, then keeps the session up and leaves it to the operator', async () => {
    await open();
    await connect();
    await reconnectedOnce();
    await reconnectedOnce();
    expect(mints()).toHaveLength(3);

    await freeze(5);
    // a session stays up: only the automatic recovery stops.
    expect(swoop.state).toBe('connected');
    expect(swoop.session).not.toBeNull();
    expect(swoop.retryIn).toBeNull();
    expect(swoop.stats.stall).toMatchObject({ recovery: 'frozen', episodes: 3, kind: 'nothing' });
    expect(reports().map((report) => report.action)).toEqual(['reconnect', 'reconnect', 'none']);

    await freeze(60);
    expect(mints()).toHaveLength(3);
    expect(deletes()).toHaveLength(0);

    // the picture coming back on its own takes the alert away.
    await show(2);
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  it('clears the notice when the picture is back after the watchdog started again', async () => {
    await open();
    await connect();
    await reconnectedOnce();
    await reconnectedOnce();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('frozen');

    // the person looks at another app and comes back to a moving picture
    setVisibility('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await advance(2000);
    setVisibility('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await show(5);
    expect(swoop.stats.stall.recovery).toBe('none');
  });

  describe('the route after a picture whose frames stopped arriving', () => {
    it('goes over the relay next, and keeps to it across a reload for ten minutes', async () => {
      await open();
      expect(wired.peer!.relayOnly).toBe(false);
      await connect();
      await reconnectedOnce();
      expect(swoop.stats.stall.kind).toBe('nothing');
      expect(wired.peer!.relayOnly).toBe(true);

      expect(avoidsDirect(SITE, MACHINE)).toBe(true);
      expect(avoidsDirect(SITE, 'machine-2')).toBe(false);
      await advance(10 * 60_000);
      expect(avoidsDirect(SITE, MACHINE)).toBe(false);
    });

    it('goes back to every route when the relay froze too', async () => {
      await open();
      await connect();
      await reconnectedOnce();
      await reconnectedOnce();
      expect(wired.peer!.relayOnly).toBe(false);
    });

    it('goes back to every route when the relay finds no path', async () => {
      await open();
      await connect();
      await reconnectedOnce();
      act(() => wired.peer!.onNoPath!({ relayConfigured: true, hostRelay: false, browserRelay: false }));
      act(() => swoop.reconnect());
      await flush();
      expect(wired.peer!.relayOnly).toBe(false);
    });

    it('is left alone by a picture that arrived and was not decoded', async () => {
      picture.stats = [...HEVC_DECODE_STATS];
      await open();
      await connect();
      await reconnectedOnce();
      expect(swoop.stats.stall.kind).toBe('decode');
      expect(wired.peer!.relayOnly).toBe(false);
    });
  });

  it('does not count a reattach toward the cap', async () => {
    picture.stats = [...RENDER_STATS];
    picture.reattach.mockImplementation(async () => {
      quality.totalVideoFrames += 30;
      picture.rvfcCallbacks += 30;
    });
    await open();
    await connect();
    await freeze(5);
    await advance(2000);
    expect(swoop.stats.stall.recovery).toBe('none');

    // two dead pictures after it still get their two reconnects. the reattach
    // left a settled baseline, so the first is declared three seconds in.
    await freeze(3);
    expect(swoop.stats.stall.recovery).toBe('reconnecting');
    await advance(30_000);
    await connect();
    await reconnectedOnce();
    expect(mints()).toHaveLength(3);
    expect(reports().map((report) => report.action)).toEqual(['reattach', 'reconnect', 'reconnect']);
  });

  it('the operator’s reconnect from a frozen picture replaces the session without a DELETE, and starts the cap again', async () => {
    mint = { status: 201, body: { data: { ...GRANT, continuity: 'continuity-1' } } };
    await open();
    await connect();
    await reconnectedOnce();
    await reconnectedOnce();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('frozen');

    act(() => swoop.reconnect());
    await flush();
    expect(mints()).toHaveLength(4);
    expect(deletes()).toHaveLength(0);
    expect(mintBody(3).continuity).toBe('continuity-1');
    expect(swoop.stats.stall.recovery).toBe('none');

    await connect();
    await freeze(5);
    expect(swoop.stats.stall.recovery).toBe('reconnecting');
  });

  it('a dead hevc decoder met at the cap still moves the tab to h.264 for the reconnect', async () => {
    await open();
    await connect();
    await reconnectedOnce();
    await reconnectedOnce();

    picture.stats = [...HEVC_DECODE_STATS];
    await freeze(5);
    expect(swoop.stats.stall).toMatchObject({ recovery: 'frozen', kind: 'decode' });

    act(() => swoop.reconnect());
    await flush();
    expect(wired.peer!.codec).toBe('h264');
  });

  it('a codec choice restarts the session in place, without a DELETE, and the new offer carries it', async () => {
    mint = { status: 201, body: { data: { ...GRANT, continuity: 'continuity-1' } } };
    await open();
    await connect();

    writeCodecChoice(SITE, MACHINE, 'h264');
    act(() => wired.session!.restart());
    await flush();

    expect(mints()).toHaveLength(2);
    expect(deletes()).toHaveLength(0);
    expect(mintBody(1).continuity).toBe('continuity-1');
    expect(wired.peer!.codec).toBe('h264');
  });

  /**
   * the link up, the track on the receiver, and the element's first play never
   * settling (2026-12-04: six minutes on "connecting" while the machine sent 60
   * fps). the host's frame records say whether it is sending.
   */
  describe('a first picture that never shows', () => {
    beforeEach(() => {
      picture.startHangs = true;
    });

    it('is replaced on the ladder ten seconds after the machine started sending, as a frozen picture is', async () => {
      await open();
      await connect();
      expect(swoop.state).toBe('connecting');

      await freeze(9);
      expect(swoop.state).toBe('connecting');
      expect(reports()).toHaveLength(0);

      await freeze(2);
      expect(swoop.state).toBe('ended');
      expect(swoop.retryIn).not.toBeNull();
      expect(swoop.stats.stall).toEqual({ recovery: 'reconnecting', episodes: 1, kind: 'nothing' });
      expect(reports()).toEqual([
        expect.objectContaining({ kind: 'nothing', action: 'reconnect', stalledMs: 10_000, hostFrames: 600 }),
      ]);

      // the next session shows its picture
      picture.startHangs = false;
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      expect(deletes()).toHaveLength(0);
      await connect();
      expect(swoop.state).toBe('connected');
      expect(swoop.stats.stall.recovery).toBe('none');
    });

    it('waits out a machine that has sent nothing yet, as a sleeping display does, and lets a late picture land', async () => {
      await open();
      await connect();
      await advance(77_000);
      expect(swoop.state).toBe('connecting');
      expect(reports()).toHaveLength(0);

      // its first frame at 77 s, and the picture a second later
      picture.metaRecords = 2;
      await advance(1000);
      act(() => picture.firstPlay!());
      await flush();
      expect(swoop.state).toBe('connected');

      await show(30);
      expect(swoop.state).toBe('connected');
      expect(mints()).toHaveLength(1);
      expect(reports()).toHaveLength(0);
    });

    it('gives a machine first heard late its ten seconds from then', async () => {
      await open();
      await connect();
      await advance(85_000);
      picture.metaRecords = 2;
      await advance(8000);
      expect(swoop.state).toBe('connecting');

      await advance(3000);
      expect(swoop.state).toBe('ended');
      expect(reports()).toEqual([expect.objectContaining({ action: 'reconnect', stalledMs: 10_000, hostFrames: 0 })]);
    });

    it('replaces the session when the machine has sent nothing for ninety seconds', async () => {
      await open();
      await connect();
      await advance(88_000);
      expect(swoop.state).toBe('connecting');

      await advance(3000);
      expect(swoop.state).toBe('ended');
      expect(swoop.stats.stall.recovery).toBe('reconnecting');
      expect(reports()).toEqual([expect.objectContaining({ kind: 'nothing', action: 'reconnect', hostFrames: 0 })]);
    });

    it('fails with the way to try again once the cap is spent, rather than connecting for ever', async () => {
      await open();
      for (let session = 1; session <= 2; session += 1) {
        await connect();
        await freeze(11);
        expect(swoop.stats.stall.recovery).toBe('reconnecting');
        await advance(30_000);
        expect(mints()).toHaveLength(session + 1);
      }

      await connect();
      await freeze(11);
      expect(swoop.state).toBe('error');
      expect(swoop.retryIn).toBeNull();
      expect(swoop.error).toBe('no picture showed from this machine, so swoop stopped trying. reconnect from the bar to try again.');
      expect(swoop.stats.stall.recovery).toBe('none');
      expect(reports().map((report) => report.action)).toEqual(['reconnect', 'reconnect', 'none']);

      await advance(60_000);
      expect(mints()).toHaveLength(3);

      // the operator's reconnect starts the cap again
      act(() => swoop.reconnect());
      await flush();
      expect(mints()).toHaveLength(4);
      expect(swoop.state).toBe('connecting');
    });

    it.each([
      ['the tab is hidden', () => setVisibility('hidden')],
      ['the link is down', () => (wired.linkUp = false)],
    ])('does not judge while %s', async (_what, block) => {
      await open();
      await connect();
      block();
      await freeze(120);
      expect(swoop.state).toBe('connecting');
      expect(reports()).toHaveLength(0);
    });

    it.each([
      ['the tab', () => setVisibility('hidden'), () => setVisibility('visible')],
      ['the link', () => (wired.linkUp = false), () => (wired.linkUp = true)],
    ])('starts its clock again when %s comes back, and fires ten seconds on', async (_what, block, unblock) => {
      await open();
      await connect();
      await freeze(5);
      block();
      await freeze(30);
      unblock();

      await freeze(9);
      expect(swoop.state).toBe('connecting');
      expect(reports()).toHaveLength(0);
      await freeze(2);
      expect(swoop.state).toBe('ended');
      expect(reports()).toEqual([expect.objectContaining({ action: 'reconnect', stalledMs: 10_000 })]);
    });

    it('drops the stall when the picture shows while the counters are read', async () => {
      await open();
      await connect();
      await freeze(1);
      let release!: () => void;
      picture.statsHeld = new Promise<void>((resolve) => {
        release = resolve;
      });
      await freeze(10);
      expect(swoop.state).toBe('connecting');

      act(() => picture.firstPlay!());
      await flush();
      picture.statsHeld = null;
      act(() => release());
      await flush();
      expect(swoop.state).toBe('connected');
      expect(swoop.stats.stall).toEqual({ recovery: 'none', episodes: 0, kind: null });
      expect(reports()).toHaveLength(0);
      expect(mints()).toHaveLength(1);

      // and the picture's own watchdog still judges it afterwards
      await freeze(6);
      expect(reports()).toHaveLength(1);
    });
  });

  /**
   * the machine let the viewer in and no path between them came up. it had not
   * yet looked up the servers its own candidates come from, so that session
   * could never connect, and the page waited on it (tec-mba from a phone on
   * mobile data, 2026-12-30: 40 s of connecting).
   */
  describe('a session with no path to the machine', () => {
    const NO_PATH = { relayConfigured: true, hostRelay: false, browserRelay: null };
    const noPath = (value: typeof NO_PATH | null) => act(() => wired.peer!.onNoPath!(value));

    it('is replaced once, at once, with no notice and no countdown', async () => {
      await open();
      expect(wired.peer!.noPathMs).toBe(10_000);
      noPath(NO_PATH);
      await flush();
      expect(mints()).toHaveLength(2);
      expect(deletes()).toHaveLength(0);
      expect(swoop.state).toBe('connecting');
      expect(swoop.retryIn).toBeNull();
      expect(swoop.noPath).toBeNull();
    });

    it('says so when the second finds none either, and keeps that session trying', async () => {
      await open();
      noPath(NO_PATH);
      await flush();
      // the peer's own, longer wait before it is said
      expect(wired.peer!.noPathMs).toBeUndefined();
      noPath(NO_PATH);
      await flush();
      expect(mints()).toHaveLength(2);
      expect(swoop.noPath).toEqual(NO_PATH);
      noPath(null);
      expect(swoop.noPath).toBeNull();
    });

    it('is replaced again after a picture, or on the operator’s reconnect', async () => {
      await open();
      noPath(NO_PATH);
      await flush();
      act(() => swoop.reconnect());
      await flush();
      expect(mints()).toHaveLength(3);
      expect(wired.peer!.noPathMs).toBe(10_000);
      noPath(NO_PATH);
      await flush();
      expect(mints()).toHaveLength(4);
      await connect();
      expect(swoop.state).toBe('connected');
      act(() => wired.peer!.onError!('peer_failed'));
      await advance(30_000);
      expect(mints()).toHaveLength(5);
      expect(wired.peer!.noPathMs).toBe(10_000);
    });
  });

  /** one of several sessions in a page of session tabs: in front or behind, as the tabs host says. */
  describe('a session tab', () => {
    interface TabProps {
      active?: boolean;
      firstDisplay?: FirstDisplay | null;
    }

    function TabPage({ active, firstDisplay, onCommit }: TabProps & { onCommit: (session: UseSwoopSession) => void }) {
      const session = useSwoopSession(SITE, MACHINE, { active, firstDisplay });
      const { stageRef, videoRef, canvasRef } = session;
      useEffect(() => onCommit(session));
      return (
        <div ref={stageRef}>
          <video ref={videoRef} />
          <canvas ref={canvasRef} />
        </div>
      );
    }

    /** mount a tab and get as far as a live session; `toFront` is the tabs host bringing it to front or sending it behind. */
    async function openTab(props: TabProps = {}) {
      const commit = (session: UseSwoopSession) => {
        swoop = session;
      };
      const view = render(<TabPage {...props} onCommit={commit} />);
      await flush();
      return {
        toFront: async (active: boolean) => {
          view.rerender(<TabPage {...props} active={active} onCommit={commit} />);
          await flush();
        },
      };
    }

    const FOUR_K: FirstDisplay = { width: 3840, height: 2160, primary: false };

    it('is in front by default, and tells its listeners once for each change', async () => {
      const tab = await openTab();
      const session = wired.session!;
      expect(session.isActive()).toBe(true);
      const heard: boolean[] = [];
      session.onActive((active) => heard.push(active));

      await tab.toFront(false);
      await tab.toFront(false);
      expect(session.isActive()).toBe(false);
      await tab.toFront(true);
      expect(session.isActive()).toBe(true);
      expect(heard).toEqual([false, true]);
    });

    it('reports no stall behind another tab, however long its picture is frozen, and stays up', async () => {
      await openTab({ active: false });
      await connect();
      await freeze(30);
      expect(swoop.state).toBe('connected');
      expect(reports()).toHaveLength(0);
      expect(picture.reattach).not.toHaveBeenCalled();
      expect(mints()).toHaveLength(1);
    });

    it('starts the watchdog’s judgment again when it goes behind and comes back', async () => {
      const tab = await openTab();
      await connect();
      await show(3);
      // suspect for two seconds: one more and it would be declared
      await freeze(2);
      await tab.toFront(false);
      await tab.toFront(true);
      await freeze(1);
      expect(reports()).toHaveLength(0);
      expect(swoop.stats.stall.episodes).toBe(0);
    });

    it('waits for its first picture behind another tab without ending, and counts only from coming to front', async () => {
      picture.startHangs = true;
      const tab = await openTab({ active: false });
      await connect();
      await freeze(120);
      expect(swoop.state).toBe('connecting');
      expect(swoop.error).toBeNull();
      expect(reports()).toHaveLength(0);

      await tab.toFront(true);
      await freeze(9);
      expect(swoop.state).toBe('connecting');
      expect(reports()).toHaveLength(0);
      await freeze(2);
      expect(swoop.state).toBe('ended');
      expect(reports()).toEqual([expect.objectContaining({ action: 'reconnect', stalledMs: 10_000 })]);
    });

    it('reloads a picture still frozen a grace after coming to front, once, reporting nothing and spending none of the cap', async () => {
      const tab = await openTab();
      await connect();
      await show(3);
      await tab.toFront(false);
      await freeze(10);

      await tab.toFront(true);
      await freeze(2);
      expect(picture.reattach).toHaveBeenCalledTimes(1);
      expect(reports()).toHaveLength(0);
      expect(swoop.stats.stall.recovery).toBe('none');
      expect(swoop.state).toBe('connected');

      // still dead after it: the watchdog takes over, with both of the cap's reconnects left
      await freeze(6);
      expect(picture.reattach).toHaveBeenCalledTimes(1);
      expect(swoop.stats.stall.recovery).toBe('reconnecting');
      await advance(30_000);
      await connect();
      await reconnectedOnce();
      expect(mints()).toHaveLength(3);
      expect(reports().map((report) => report.action)).toEqual(['reconnect', 'reconnect']);
    });

    it('leaves a still picture alone on coming to front while the machine sends nothing', async () => {
      const tab = await openTab();
      await connect();
      await show(3);
      await tab.toFront(false);
      await tab.toFront(true);
      // capture paused, a uac prompt say: no frame sent, so none to show
      await advance(5_000);
      expect(picture.reattach).not.toHaveBeenCalled();
      expect(reports()).toHaveLength(0);
      expect(swoop.state).toBe('connected');
    });

    it('leaves a picture that moves on coming to front alone', async () => {
      const tab = await openTab();
      await connect();
      await show(3);
      await tab.toFront(false);
      await show(5);
      await tab.toFront(true);
      await show(5);
      expect(picture.reattach).not.toHaveBeenCalled();
      expect(reports()).toHaveLength(0);
    });

    it('hands the display the page asked for to its first session only', async () => {
      await openTab({ firstDisplay: FOUR_K });
      expect(wired.session!.firstDisplay).toEqual(FOUR_K);

      act(() => wired.session!.end('peer_failed'));
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      expect(wired.session!.firstDisplay).toBeNull();
    });

    it('asks for no display of its own when the page gave none, so the address is read as before', async () => {
      await openTab();
      expect(wired.session!.firstDisplay).toBeUndefined();

      act(() => wired.session!.end('peer_failed'));
      await advance(30_000);
      expect(mints()).toHaveLength(2);
      expect(wired.session!.firstDisplay).toBeUndefined();
    });
  });
});

describe('useSwoopSession — frames', () => {
  it('logs a frame subscriber that throws, and still hands the frame to the rest', async () => {
    await open();
    const seen: unknown[] = [];
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    wired.session!.onFrame(() => {
      throw new Error('a feature bug');
    });
    wired.session!.onFrame((frame) => seen.push(frame));

    act(() => picture.onFrame!({ frameId: 1 }));

    expect(seen).toEqual([{ frameId: 1 }]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[swoop]'), expect.any(Error));
    logged.mockRestore();
  });
});

/**
 * a phone freezes the page of an app that is left, and the machine lets a viewer that silent go
 * (android chrome, 2026-12-26: a dead picture for eight seconds after every look at another app,
 * then a countdown, then the new session).
 */
describe('useSwoopSession — coming back from another app', () => {
  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  async function show(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await flush();
  }

  async function openWithPicture() {
    await open();
    wired.silent = false;
    act(() => wired.peer!.onTrack!({} as MediaStream, { track: { kind: 'video' } } as RTCRtpReceiver));
    await flush();
    expect(swoop.state).toBe('connected');
  }

  it('replaces a session the machine no longer answers three seconds after the return, with no countdown', async () => {
    await openWithPicture();
    await show('hidden');
    wired.silent = true;
    await advance(60_000);
    expect(mints()).toHaveLength(1);

    await show('visible');
    await advance(2_900);
    expect(swoop.state).toBe('connected');
    await advance(100);
    expect(endReports().map(({ body }) => body)).toEqual([{ viewerId: GRANT.viewerId, reason: 'peer_failed', hidden: false }]);
    expect(swoop.state).toBe('connecting');
    expect(swoop.retryIn).toBeNull();
    expect(mints()).toHaveLength(2);
  });

  it('keeps a session the machine still answers', async () => {
    await openWithPicture();
    await show('hidden');
    await advance(20_000);
    await show('visible');
    await advance(30_000);
    expect(swoop.state).toBe('connected');
    expect(mints()).toHaveLength(1);
  });

  it('judges nothing before the page is back for three seconds in a row', async () => {
    await openWithPicture();
    wired.silent = true;
    await show('hidden');
    await show('visible');
    await advance(2_000);
    await show('hidden');
    await advance(20_000);
    expect(swoop.state).toBe('connected');
    await show('visible');
    await advance(3_000);
    expect(mints()).toHaveLength(2);
  });

  it('starts the next session at once when the last one ended while the page was away', async () => {
    await openWithPicture();
    await show('hidden');
    act(() => wired.session!.end('lease_expired', 'the connection was lost.'));
    expect(swoop.state).toBe('ended');

    await show('visible');
    expect(swoop.state).toBe('connecting');
    expect(swoop.error).toBeNull();
    expect(swoop.retryIn).toBeNull();
    expect(mints()).toHaveLength(2);
    // the rung it did not wait for starts no third
    await advance(30_000);
    expect(mints()).toHaveLength(2);
  });

  it('skips one rung a return: a machine that fails again is asked on the ladder', async () => {
    await openWithPicture();
    await show('hidden');
    act(() => wired.session!.end('lease_expired'));
    await show('visible');
    expect(mints()).toHaveLength(2);

    act(() => wired.peer!.onError!('host_silent'));
    expect(swoop.state).toBe('error');
    expect(swoop.retryIn).toBeGreaterThan(0);
    await show('hidden');
    await show('visible');
    expect(mints()).toHaveLength(2);
  });

  it('leaves the ladder alone for a page left before it had a picture', async () => {
    await open();
    await show('hidden');
    act(() => wired.peer!.onError!('host_silent'));
    await show('visible');
    expect(swoop.retryIn).toBeGreaterThan(0);
    expect(mints()).toHaveLength(1);
  });

  it("still takes the machine's record at its word before the next session", async () => {
    await openWithPicture();
    await show('hidden');
    act(() => wired.session!.end('lease_expired'));
    record = ended('kicked', 'user-me');
    await show('visible');
    expect(swoop.refusal).toBe('kicked');
    expect(swoop.state).toBe('error');
    expect(mints()).toHaveLength(1);
  });

  it('can be ended while that record is read', async () => {
    await openWithPicture();
    await show('hidden');
    act(() => wired.session!.end('lease_expired'));
    let answer = () => {};
    recordHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await show('visible');
    expect(swoop.state).toBe('connecting');

    act(() => swoop.end());
    expect(swoop.state).toBe('ended');
    answer();
    await advance(30_000);
    expect(swoop.state).toBe('ended');
    expect(mints()).toHaveLength(1);
  });
});

describe('useSwoopSession — smooth scaling’s canvas', () => {
  it('builds the presenter on the video and the canvas, drawn while smooth scaling is active, from every presented frame', async () => {
    await open();
    const canvas = swoop.canvasRef.current;
    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    expect(picture.presenter).toEqual({ video: swoop.videoRef.current, options: { canvas, smooth: smoothActive } });

    const metadata = { presentedFrames: 3 } as VideoFrameCallbackMetadata;
    picture.presents = [];
    picture.onPresent!(metadata);
    expect(picture.presents).toEqual([[metadata]]);
  });
});

describe('useSwoopSession — the picture box', () => {
  it("is the video's own rect, which useSwoopView lays out as the picture", async () => {
    await open();
    const { video } = wired.session!;
    const rect = { x: 10, y: 20, left: 10, top: 20, width: 1280, height: 720, right: 1290, bottom: 740 } as DOMRect;
    video.getBoundingClientRect = () => rect;
    expect(wired.session!.contentRect()).toBe(rect);
  });
});
