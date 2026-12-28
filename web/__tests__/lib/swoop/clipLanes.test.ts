import { createClipLanes, type ClipLanes, type LaneResult } from '@/lib/swoop/clipLanes';
import { CLIPBOARD_MAX_CHUNK_BYTES } from '@/lib/swoop/protocol';

/** one lane as the browser shows it: a connection and the one channel on it. */
class FakeLane {
  iceGatheringState = 'complete';
  connectionState = 'new';
  localDescription: { sdp: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;
  readonly remote: unknown[] = [];
  readonly frames: Uint8Array[] = [];
  readonly channel = {
    binaryType: 'blob',
    readyState: 'connecting',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    send: (frame: Uint8Array) => {
      this.frames.push(frame);
      this.channel.bufferedAmount += frame.length;
    },
  };

  constructor(readonly name: string) {}

  createDataChannel(label: string, init: RTCDataChannelInit) {
    expect([label, init.ordered]).toEqual(['swoop-clip', false]);
    return this.channel;
  }
  async createOffer() {
    return { type: 'offer', sdp: this.name };
  }
  async setLocalDescription(description: { sdp: string }) {
    this.localDescription = description;
  }
  async setRemoteDescription(description: unknown) {
    this.remote.push(description);
  }
  close() {
    this.closed = true;
    this.channel.readyState = 'closed';
  }

  open() {
    this.channel.readyState = 'open';
    this.channel.onopen?.();
  }
  /** the network took what was buffered. */
  drain() {
    this.channel.bufferedAmount = 0;
    this.channel.onbufferedamountlow?.();
  }
}

const words = (frame: Uint8Array): number[] => {
  const view = new DataView(frame.buffer, frame.byteOffset);
  return [0, 4, 8, 12].map((at) => view.getUint32(at, true));
};
const chunkOf = (frame: Uint8Array): number => words(frame)[1];

/** the machine has this frame, and says so on the lane it came by. */
function acknowledge(lane: FakeLane, frame: Uint8Array): void {
  lane.channel.onmessage?.({ data: frame.slice(0, 8).buffer });
}

const picture = (chunks: number, tail = 5): Uint8Array =>
  Uint8Array.from({ length: (chunks - 1) * CLIPBOARD_MAX_CHUNK_BYTES + tail }, (_, at) => (at * 31) % 251);

let made: FakeLane[];
let offers: [number, string][];
let lanes: ClipLanes;
let shares: number[];

beforeEach(() => {
  jest.useFakeTimers();
  made = [];
  offers = [];
  shares = [];
  lanes = createClipLanes({
    connect: () => {
      const lane = new FakeLane(`offer ${made.length}`);
      made.push(lane);
      return lane as unknown as RTCPeerConnection;
    },
    offer: (lane, sdp) => offers.push([lane, sdp]),
  });
});

afterEach(() => {
  lanes.close();
  jest.useRealTimers();
});

/** `send`, and where its result lands. */
function send(bytes: Uint8Array, seq = 1): { result: LaneResult | null } {
  const outcome: { result: LaneResult | null } = { result: null };
  void lanes.send({ seq, fmt: 'png', bytes }, (share) => shares.push(share)).then((result) => {
    outcome.result = result;
  });
  return outcome;
}

const settle = (): Promise<void> => jest.advanceTimersByTimeAsync(0);

describe('clip lanes', () => {
  it('opens sixteen at the first clip, offers each, and gives each its own answer', async () => {
    send(picture(40));
    await settle();
    expect(made).toHaveLength(16);
    expect(offers.map(([, sdp]) => sdp)).toEqual(made.map((lane) => lane.name));
    expect(new Set(offers.map(([lane]) => lane)).size).toBe(16);

    lanes.answered(offers[3][0], 'the answer');
    lanes.answered(999, 'somebody else');
    expect(made.map((lane) => lane.remote)).toEqual(
      made.map((_, at) => (at === 3 ? [{ type: 'answer', sdp: 'the answer' }] : [])),
    );
  });

  it('splits a clip over the lanes that are open, each chunk once, and is done when the machine says so', async () => {
    const bytes = picture(9);
    const outcome = send(bytes);
    await settle();
    const [a, b] = made;
    a.open();
    b.open();
    // a lane keeps little waiting, so a slow one holds few chunks
    expect([a.frames.length, b.frames.length]).toEqual([2, 2]);
    for (let turn = 0; turn < 5; turn += 1) {
      a.drain();
      b.drain();
    }

    const frames = [...a.frames, ...b.frames];
    expect(frames.map(chunkOf).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const whole = new Uint8Array(bytes.length);
    for (const frame of frames) {
      const [seq, chunk, total, fmt] = words(frame);
      expect([seq, total, fmt]).toEqual([1, bytes.length, 1]);
      whole.set(frame.subarray(16), chunk * CLIPBOARD_MAX_CHUNK_BYTES);
    }
    expect(whole).toEqual(bytes);

    for (const lane of [a, b]) for (const frame of lane.frames) acknowledge(lane, frame);
    expect(shares.at(-1)).toBe(1);
    await settle();
    expect(outcome.result).toBeNull();
    lanes.done(1, true);
    await settle();
    expect(outcome.result).toBe('sent');
  });

  it('sends a chunk again on a free lane when nothing acknowledged it for a second', async () => {
    send(picture(3));
    await settle();
    const [slow, quick] = made;
    slow.open();
    quick.open();
    const stuck = slow.frames.map(chunkOf);
    acknowledge(quick, quick.frames[0]);
    quick.drain();
    expect(quick.frames).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1_250);
    expect(quick.frames.slice(1).map(chunkOf).sort()).toEqual(stuck);
    // once each, until they have been out as long again
    quick.drain();
    expect(quick.frames).toHaveLength(3);
  });

  it('has no lanes to give on a path where none opens', async () => {
    const outcome = send(picture(4));
    await jest.advanceTimersByTimeAsync(4_750);
    expect(outcome.result).toBeNull();
    await jest.advanceTimersByTimeAsync(500);
    expect(outcome.result).toBe('unreachable');
    expect(made.every((lane) => lane.closed)).toBe(true);
  });

  it('gives a clip up when the machine goes quiet, and opens new lanes for the next', async () => {
    const outcome = send(picture(4));
    await settle();
    made[0].open();
    await jest.advanceTimersByTimeAsync(14_500);
    expect(outcome.result).toBeNull();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(outcome.result).toBe('failed');

    send(picture(4), 2);
    expect(made).toHaveLength(32);
    expect(made.slice(0, 16).every((lane) => lane.closed)).toBe(true);
  });

  it('fails a clip the machine would not take', async () => {
    const outcome = send(picture(1));
    await settle();
    made[0].open();
    lanes.done(1, false);
    await settle();
    expect(outcome.result).toBe('failed');
  });

  it('uses the lanes it has for the next clip, and replaces only the ones that failed', async () => {
    send(picture(1));
    await settle();
    for (const lane of made) lane.open();
    lanes.done(1, true);
    await settle();
    made[5].connectionState = 'failed';
    made[5].onconnectionstatechange?.();

    const before = made[0].frames.length;
    made[0].drain();
    send(picture(1), 2);
    expect(made[0].frames).toHaveLength(before + 1);
    expect(made).toHaveLength(17);
  });
});
