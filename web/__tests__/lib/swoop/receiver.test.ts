/**
 * the arm-B receive path. g1 closed on an rtp media track into a `<video>`
 * element, so what is under test here is the metadata stream and the join to
 * the frames the user agent presented — not access-unit reassembly, which
 * belongs to the datachannel path that lost the bake-off.
 */

import { readFileSync } from 'fs';
import path from 'path';

import { SwoopReceiver } from '@/lib/swoop/video/receiver';
import { encodeFrameHeader } from '@/lib/swoop/protocol';
import type { FrameObservation } from '@/lib/swoop/video/receiver';
import type { SwoopFrameHeader } from '@/lib/swoop/protocol';

// ---------------------------------------------------------------------------
// the shared oracle (same vectors the rust protocol core iterates)
// ---------------------------------------------------------------------------

const VECTOR_DIR = path.resolve(__dirname, '../../../../agent/swoop/testdata/protocol');
const readVector = (file: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(VECTOR_DIR, file)));

interface Vector {
  file: string;
  kind: string;
  expected?: Record<string, unknown>;
}
const manifest = JSON.parse(
  readFileSync(path.join(VECTOR_DIR, 'index.json'), 'utf8'),
) as { vectors: Vector[] };
const vector = (file: string): Vector => {
  const found = manifest.vectors.find((v) => v.file === file);
  if (!found) throw new Error(`vector ${file} is not in the manifest`);
  return found;
};

const KEY_VECTOR = 'frame/frame-key-1080p.bin';
const DELTA_VECTOR = 'frame/frame-delta-fragmented.bin';
const GAP_VECTOR = 'frame/frame-dangling-reference.bin';

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

const record = (over: Partial<SwoopFrameHeader>): Uint8Array =>
  encodeFrameHeader({
    kind: 1,
    headerVersion: 1,
    codec: 'hevc',
    irap: false,
    resolutionChanged: false,
    parameterSets: false,
    reservedFlags: 0,
    fragmentIndex: 0,
    fragmentCount: 1,
    frameId: 0,
    rtpTimestamp90k: 0,
    width: 1920,
    height: 1080,
    payloadBytes: 0,
    tCaptureUs: 0,
    tEncodeUs: 0,
    tSendUs: 0,
    ...over,
  });

function fakeVideo() {
  let pending: VideoFrameRequestCallback | null = null;
  const raw = {
    srcObject: null as MediaStream | null,
    play: jest.fn(async () => undefined),
    requestVideoFrameCallback: jest.fn((cb: VideoFrameRequestCallback) => {
      pending = cb;
      return 1;
    }),
  };
  return {
    video: raw as unknown as HTMLVideoElement,
    raw,
    armed: () => pending !== null,
    present(metadata: Partial<VideoFrameCallbackMetadata>) {
      const cb = pending;
      pending = null;
      if (!cb) throw new Error('no frame callback armed');
      cb(1, {
        presentationTime: 10,
        expectedDisplayTime: 26,
        presentedFrames: 1,
        width: 1920,
        height: 1080,
        mediaTime: 0,
        ...metadata,
      } as VideoFrameCallbackMetadata);
    },
  };
}

const fakeStream = () => ({ id: 'swoop' }) as unknown as MediaStream;

function fakeTrackEvent(stream: MediaStream, receiver: { jitterBufferTarget: number | null }) {
  return { streams: [stream], receiver } as unknown as RTCTrackEvent;
}

interface Harness {
  receiver: SwoopReceiver;
  frames: FrameObservation[];
}

async function started(): Promise<Harness & ReturnType<typeof fakeVideo> & {
  stream: MediaStream;
  rtpReceiver: { jitterBufferTarget: number | null };
}> {
  const v = fakeVideo();
  const stream = fakeStream();
  const rtpReceiver = { jitterBufferTarget: null as number | null };
  const frames: FrameObservation[] = [];
  const receiver = new SwoopReceiver({
    video: v.video,
    onFrame: (o) => frames.push(o),
  });
  receiver.attachTrack(fakeTrackEvent(stream, rtpReceiver));
  await receiver.start();
  return {
    ...v,
    receiver,
    frames,
    stream,
    rtpReceiver,
  };
}

beforeAll(() => {
  // jsdom has no rvfc; the receiver feature-detects on the prototype.
  (HTMLVideoElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback =
    () => 0;
});

// ---------------------------------------------------------------------------

describe('swoop receiver — track lifecycle', () => {
  it('attaches the stream itself and drops the browser jitter floor to zero', async () => {
    const h = await started();
    expect(h.raw.srcObject).toBe(h.stream);
    expect(h.raw.play).toHaveBeenCalledTimes(1);
    expect(h.rtpReceiver.jitterBufferTarget).toBe(0);
    expect(h.receiver.diagnostics().jitterBufferTargetApplied).toBe(0);
  });

  it('observes with requestVideoFrameCallback and never schedules with rAF', async () => {
    const rAF = jest.spyOn(window, 'requestAnimationFrame');
    const h = await started();
    h.receiver.handleMeta(readVector(KEY_VECTOR));
    h.present({ rtpTimestamp: 123456789 });
    expect(h.raw.requestVideoFrameCallback).toHaveBeenCalledTimes(2); // armed, re-armed
    expect(rAF).not.toHaveBeenCalled();
    rAF.mockRestore();
  });

  it('stops observing and releases the element', async () => {
    const h = await started();
    h.receiver.stop();
    h.receiver.handleMeta(readVector(KEY_VECTOR));
    h.present({ rtpTimestamp: 123456789 });
    expect(h.raw.srcObject).toBeNull();
    expect(h.frames).toHaveLength(0);
    expect(h.armed()).toBe(false);
  });
});

describe('swoop receiver — metadata join', () => {
  it('joins a golden-vector record to the presented frame field for field', async () => {
    const h = await started();
    h.receiver.handleMeta(readVector(KEY_VECTOR));
    h.present({
      rtpTimestamp: 123456789,
      receiveTime: 5,
      processingDuration: 0.004,
      presentationTime: 10,
      expectedDisplayTime: 26,
      presentedFrames: 7,
    });

    const expected = vector(KEY_VECTOR).expected as Record<string, number | boolean | string>;
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toEqual({
      frameId: expected.frameId,
      rtpTimestamp90k: expected.rtpTimestamp90k,
      irap: expected.irap,
      codec: expected.codec,
      width: expected.width,
      height: expected.height,
      tCaptureUs: expected.tCaptureUs,
      tEncodeUs: expected.tEncodeUs,
      tSendUs: expected.tSendUs,
      arrivalMs: 5,
      decodeMs: 4, // the spec reports seconds; everything else here is ms
      presentedMs: 10,
      expectedDisplayMs: 26,
      presentedFrames: 7,
    });
  });

  it('joins in either arrival order — sctp and rtp race', async () => {
    const h = await started();
    h.present({ rtpTimestamp: 123456789 });
    expect(h.frames).toHaveLength(0);
    h.receiver.handleMeta(readVector(KEY_VECTOR));
    expect(h.frames.map((f) => f.frameId)).toEqual([41]);
  });

  it('drops a record that is not binary rather than awaiting it out of order', async () => {
    const h = await started();
    h.receiver.handleMeta('{"t":"meta"}');
    expect(h.receiver.diagnostics().metaDropped).toEqual({ binary_unsupported: 1 });
  });

  it('bounds both sides of the join', async () => {
    const h = await started();
    h.receiver.handleMeta(record({ irap: true, frameId: 0, rtpTimestamp90k: 1 }));
    for (let i = 1; i <= 300; i += 1) {
      h.receiver.handleMeta(record({ frameId: i, rtpTimestamp90k: i + 1 }));
    }
    const d = h.receiver.diagnostics();
    expect(d.metaRecords).toBe(301);
    expect(d.unmatchedHostRecordsDropped).toBe(61);
    expect(h.frames).toHaveLength(0);
  });
});

// tec-a4d, 2026-12-20, on a path losing up to three packets in four. the stamps ride
// `swoop-meta`, unordered and gone after 250 ms, and each one lost was taken for a hole in
// the picture: 1052 of that day's 1094 keyframes were asked for one, and an ask whose
// keyframe's own stamp was lost stopped the join until some other keyframe came.
describe('swoop receiver — stamps lost or late on the way', () => {
  it('joins the frames either side of a lost record', async () => {
    const h = await started();
    h.receiver.handleMeta(readVector(KEY_VECTOR)); // 41
    h.receiver.handleMeta(readVector(DELTA_VECTOR)); // 42
    h.receiver.handleMeta(readVector(GAP_VECTOR)); // 45: the stamps of 43 and 44 never came
    h.receiver.handleMeta(record({ frameId: 46, rtpTimestamp90k: 123465289 }));

    for (const rtpTimestamp of [123456789, 123458289, 123459789, 123461289, 123463789, 123465289]) {
      h.present({ rtpTimestamp });
    }

    expect(h.frames.map((f) => f.frameId)).toEqual([41, 42, 45, 46]);
    expect(h.receiver.diagnostics().metaDropped).toEqual({});
  });

  it('joins a delta whose keyframe stamp never came', async () => {
    const h = await started();
    h.receiver.handleMeta(readVector(DELTA_VECTOR));
    h.present({ rtpTimestamp: 123458289 });
    expect(h.frames.map((f) => f.frameId)).toEqual([42]);
  });

  it('joins a record that carries a new size, keyframe or not', async () => {
    const h = await started();
    h.receiver.handleMeta(record({ irap: true, frameId: 10, rtpTimestamp90k: 100 }));
    h.receiver.handleMeta(
      record({ frameId: 11, rtpTimestamp90k: 200, resolutionChanged: true, width: 1280, height: 720 }),
    );
    h.present({ rtpTimestamp: 100 });
    h.present({ rtpTimestamp: 200 });
    expect(h.frames.map((f) => [f.frameId, f.width, f.height])).toEqual([
      [10, 1920, 1080],
      [11, 1280, 720],
    ]);
  });

  it('passes over a record that comes after a later frame joined, so frames are told in the order shown', async () => {
    const h = await started();
    h.receiver.handleMeta(readVector(KEY_VECTOR)); // 41
    h.present({ rtpTimestamp: 123456789 });
    // 42 is shown before its record is here, then 45 with its record waiting
    h.present({ rtpTimestamp: 123458289 });
    h.receiver.handleMeta(readVector(GAP_VECTOR)); // 45
    h.present({ rtpTimestamp: 123463789 });
    h.receiver.handleMeta(readVector(DELTA_VECTOR)); // 42, late

    expect(h.frames.map((f) => f.frameId)).toEqual([41, 45]);
    expect(h.receiver.diagnostics().unmatchedHostRecordsDropped).toBe(1);
  });

  it('keeps that order where the rtp timestamp wraps', async () => {
    const h = await started();
    h.receiver.handleMeta(record({ irap: true, frameId: 7, rtpTimestamp90k: 0xffffff00 }));
    h.receiver.handleMeta(record({ frameId: 8, rtpTimestamp90k: 0x00000100 }));
    h.present({ rtpTimestamp: 0xffffff00 });
    h.present({ rtpTimestamp: 0x00000100 });
    expect(h.frames.map((f) => f.frameId)).toEqual([7, 8]);
  });
});

describe('swoop receiver — what the stall watchdog reads', () => {
  it('counts every rvfc callback, joined or not, and keeps the last record’s codec', async () => {
    const h = await started();
    h.present({});
    h.present({ rtpTimestamp: 5 });
    h.receiver.handleMeta(record({ irap: true, frameId: 0, rtpTimestamp90k: 1, codec: 'h264' }));

    const d = h.receiver.diagnostics();
    expect(d.rvfcCallbacks).toBe(2);
    expect(d.codec).toBe('h264');
  });

  it('keeps the rvfc chain alive when a frame subscriber throws', async () => {
    const v = fakeVideo();
    const receiver = new SwoopReceiver({
      video: v.video,
      onFrame: () => {
        throw new Error('a subscriber bug');
      },
    });
    receiver.attachTrack(fakeTrackEvent(fakeStream(), { jitterBufferTarget: null }));
    await receiver.start();
    receiver.handleMeta(readVector(KEY_VECTOR));

    expect(() => v.present({ rtpTimestamp: 123456789 })).toThrow('a subscriber bug');
    expect(v.armed()).toBe(true);
    v.present({ rtpTimestamp: 1 });
    expect(receiver.diagnostics().rvfcCallbacks).toBe(2);
  });

  it('hands every rvfc callback to onPresent, joined or not, once each', async () => {
    const v = fakeVideo();
    const presents: VideoFrameCallbackMetadata[] = [];
    const frames: FrameObservation[] = [];
    const receiver = new SwoopReceiver({
      video: v.video,
      onFrame: (o) => frames.push(o),
      onPresent: (metadata) => presents.push(metadata),
    });
    receiver.attachTrack(fakeTrackEvent(fakeStream(), { jitterBufferTarget: null }));
    await receiver.start();
    receiver.handleMeta(readVector(KEY_VECTOR));

    v.present({ rtpTimestamp: 123456789, presentedFrames: 1 });
    v.present({ presentedFrames: 2 });
    v.present({ rtpTimestamp: 7, presentedFrames: 3 });

    expect(presents.map((metadata) => metadata.presentedFrames)).toEqual([1, 2, 3]);
    expect(frames).toHaveLength(1);
    expect(receiver.diagnostics().rvfcCallbacks).toBe(3);
  });

  it('keeps the rvfc chain alive when onPresent throws', async () => {
    const v = fakeVideo();
    let presents = 0;
    const receiver = new SwoopReceiver({
      video: v.video,
      onPresent: () => {
        presents += 1;
        if (presents === 1) throw new Error('a draw bug');
      },
    });
    receiver.attachTrack(fakeTrackEvent(fakeStream(), { jitterBufferTarget: null }));
    await receiver.start();

    expect(() => v.present({})).toThrow('a draw bug');
    expect(v.armed()).toBe(true);
    v.present({});
    expect(presents).toBe(2);
    expect(receiver.diagnostics().rvfcCallbacks).toBe(2);
  });

  it('reattaches the same stream to the same element, plays it and replaces the pending rvfc request', async () => {
    const h = await started();
    const cancel = jest.fn();
    (h.raw as unknown as { cancelVideoFrameCallback: jest.Mock }).cancelVideoFrameCallback = cancel;

    await h.receiver.reattach();

    expect(h.raw.srcObject).toBe(h.stream);
    expect(h.raw.play).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(h.raw.requestVideoFrameCallback).toHaveBeenCalledTimes(2);
    expect(h.armed()).toBe(true);
  });

  it('does not reattach a stopped receiver', async () => {
    const h = await started();
    h.receiver.stop();
    await h.receiver.reattach();
    expect(h.raw.srcObject).toBeNull();
    expect(h.raw.play).toHaveBeenCalledTimes(1);
  });

  it('reads the video receiver’s inbound counters through the allow-list', async () => {
    const v = fakeVideo();
    const getStats = jest.fn(async () =>
      new Map<string, unknown>([
        ['IT01V', { type: 'inbound-rtp', kind: 'video', ssrc: 9, framesReceived: 90, framesDecoded: 80, codecId: 'C1' }],
        ['C1', { type: 'codec', mimeType: 'video/H264' }],
      ]),
    );
    const receiver = new SwoopReceiver({ video: v.video });
    receiver.attachTrack(fakeTrackEvent(fakeStream(), { jitterBufferTarget: null, getStats } as never));
    await receiver.start();

    await expect(receiver.inboundStats()).resolves.toEqual({
      framesReceived: 90,
      framesDecoded: 80,
      codecMimeType: 'video/H264',
    });
  });

  it('has no inbound counters before a track, or when the browser refuses them', async () => {
    const v = fakeVideo();
    const receiver = new SwoopReceiver({ video: v.video });
    await expect(receiver.inboundStats()).resolves.toBeNull();

    receiver.attachTrack(
      fakeTrackEvent(fakeStream(), {
        jitterBufferTarget: null,
        getStats: async () => {
          throw new Error('closed');
        },
      } as never),
    );
    await expect(receiver.inboundStats()).resolves.toBeNull();
  });
});
