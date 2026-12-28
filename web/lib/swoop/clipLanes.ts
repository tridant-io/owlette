/**
 * lanes: extra direct connections that carry one large clip to the machine
 * (PROTOCOL.md §5).
 *
 * a connection's data channels share one congestion window, which halves at
 * every lost packet and grows back by about a packet a round trip. over an
 * ocean that is next to nothing: at 215 ms and 1% loss a 4 MB screenshot took
 * 95 s on `swoop-control`, with the pointer five seconds behind for all of it.
 * sixteen windows lose their halves one at a time, so the same picture takes
 * about 4 s, and the pointer's own connection never notices.
 *
 * they open at the first large clip and stay for the session, since opening
 * takes a few round trips. every free lane takes the next chunk, so a slow one
 * holds nothing up; the machine acknowledges each chunk on the lane it came by,
 * and one out for too long goes again on whichever lane is free. the machine
 * says `clip-done` on `swoop-control` once the clip is on its way to its
 * clipboard, which is when the keystroke that pastes it may follow.
 *
 * a lane is direct or it is not at all: with only a relay to go by none opens,
 * and the caller sends the clip the way it always did.
 */

import { CLIPBOARD_MAX_CHUNK_BYTES, SWOOP_SUBPROTOCOL } from '@/lib/swoop/protocol';

const LANES = 16;

/** how much may wait in one lane's buffer: enough to keep it busy, little enough that a slow lane holds few chunks. */
const LANE_BUFFER_BYTES = 32 * 1024;
const LANE_LOW_WATER_BYTES = 16 * 1024;

/** how long an offer waits for the browser's own public address, which nothing trickles after it. */
const GATHER_MS = 500;
/** with no lane open by then, this path has none to give. */
const OPEN_MS = 5_000;
/** a chunk out this long without an acknowledgement goes again on a free lane. */
const REPEAT_MS = 1_000;
/** no chunk acknowledged for this long, and the clip is given up. */
const STALL_MS = 15_000;
const TICK_MS = 250;

/** the chunk frame's header: `seq`, `chunk`, `totalBytes`, format, each a little-endian u32. */
const HEADER_BYTES = 16;
const FORMAT_CODE = { text: 0, png: 1 } as const;

export interface LaneClip {
  readonly seq: number;
  readonly fmt: keyof typeof FORMAT_CODE;
  readonly bytes: Uint8Array;
}

/** `unreachable`: no lane opened, and none will on this path. `failed`: some did, and the clip still never arrived. */
export type LaneResult = 'sent' | 'unreachable' | 'failed';

export interface ClipLanes {
  /** one clip at a time; `onProgress` is told the share of it the machine has. */
  send(clip: LaneClip, onProgress: (share: number) => void): Promise<LaneResult>;
  /** the machine's `lane-answer`. */
  answered(lane: number, sdp: string): void;
  /** the machine's `clip-done`. */
  done(seq: number, ok: boolean): void;
  close(): void;
}

export interface ClipLanesOptions {
  /** a new connection, configured to reach the machine and nothing on it yet. */
  connect: () => RTCPeerConnection;
  offer: (lane: number, sdp: string) => void;
}

interface Lane {
  readonly id: number;
  readonly pc: RTCPeerConnection;
  readonly channel: RTCDataChannel;
}

interface Transfer {
  readonly clip: LaneClip;
  readonly chunks: number;
  /** the first chunk that has not been sent at all. */
  next: number;
  /** when each chunk last went out, or null once the machine has it. */
  readonly sentAt: (number | null)[];
  left: number;
  /** when a lane was first open for it, and null until then. */
  openedAt: number | null;
  /** when the machine last acknowledged a chunk. */
  heardAt: number;
  readonly onProgress: (share: number) => void;
  readonly settle: (result: LaneResult) => void;
}

function frameOf({ seq, fmt, bytes }: LaneClip, chunk: number): Uint8Array<ArrayBuffer> {
  const at = chunk * CLIPBOARD_MAX_CHUNK_BYTES;
  const body = bytes.subarray(at, at + CLIPBOARD_MAX_CHUNK_BYTES);
  const frame = new Uint8Array(HEADER_BYTES + body.length);
  const header = new DataView(frame.buffer);
  [seq, chunk, bytes.length, FORMAT_CODE[fmt]].forEach((word, index) => header.setUint32(index * 4, word, true));
  frame.set(body, HEADER_BYTES);
  return frame;
}

/** the browser's candidates are in the offer, or it has had long enough to find them. */
const gathered = (pc: RTCPeerConnection): Promise<void> =>
  new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, GATHER_MS);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    };
  });

export function createClipLanes({ connect, offer }: ClipLanesOptions): ClipLanes {
  let lanes: Lane[] = [];
  let lastId = 0;
  let transfer: Transfer | null = null;

  const drop = (lane: Lane): void => {
    lanes = lanes.filter((other) => other !== lane);
    lane.pc.close();
  };
  const dropAll = (): void => lanes.forEach(drop);

  /** the next chunk to send, or null when every one is out and none for too long. */
  const pick = (current: Transfer, now: number): number | null => {
    if (current.next < current.chunks) return current.next++;
    let oldest: number | null = null;
    let since = now - REPEAT_MS;
    current.sentAt.forEach((at, chunk) => {
      if (at === null || at > since) return;
      oldest = chunk;
      since = at;
    });
    return oldest;
  };

  const fill = (lane: Lane): void => {
    if (!transfer || lane.channel.readyState !== 'open') return;
    const now = performance.now();
    if (transfer.openedAt === null) {
      transfer.openedAt = now;
      transfer.heardAt = now;
    }
    while (lane.channel.bufferedAmount < LANE_BUFFER_BYTES) {
      const chunk = pick(transfer, now);
      if (chunk === null) return;
      lane.channel.send(frameOf(transfer.clip, chunk));
      transfer.sentAt[chunk] = now;
    }
  };

  const onAcknowledged = (lane: Lane, data: unknown): void => {
    if (!transfer || !(data instanceof ArrayBuffer) || data.byteLength !== 8) return;
    const ack = new DataView(data);
    const chunk = ack.getUint32(4, true);
    if (ack.getUint32(0, true) !== transfer.clip.seq || chunk >= transfer.next) return;
    transfer.heardAt = performance.now();
    if (transfer.sentAt[chunk] !== null) {
      transfer.sentAt[chunk] = null;
      transfer.left -= 1;
      transfer.onProgress(1 - transfer.left / transfer.chunks);
    }
    fill(lane);
  };

  const open = (): void => {
    const pc = connect();
    const channel = pc.createDataChannel('swoop-clip', { ordered: false, protocol: SWOOP_SUBPROTOCOL });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LANE_LOW_WATER_BYTES;
    lastId += 1;
    const lane: Lane = { id: lastId, pc, channel };
    lanes.push(lane);
    channel.onopen = () => fill(lane);
    channel.onbufferedamountlow = () => fill(lane);
    channel.onmessage = ({ data }) => onAcknowledged(lane, data);
    channel.onclose = () => drop(lane);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') drop(lane);
    };
    void (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const sdp = pc.localDescription?.sdp;
      if (sdp && lanes.includes(lane)) offer(lane.id, sdp);
    })().catch(() => drop(lane));
  };

  const tick = (): void => {
    if (!transfer) return;
    const now = performance.now();
    if (transfer.openedAt === null) {
      if (now - transfer.heardAt >= OPEN_MS) transfer.settle('unreachable');
      return;
    }
    if (now - transfer.heardAt >= STALL_MS) {
      transfer.settle('failed');
      return;
    }
    lanes.forEach(fill);
  };

  return {
    send(clip, onProgress) {
      return new Promise((resolve) => {
        const chunks = Math.ceil(clip.bytes.length / CLIPBOARD_MAX_CHUNK_BYTES);
        const timer = setInterval(tick, TICK_MS);
        transfer = {
          clip,
          chunks,
          next: 0,
          sentAt: new Array<number | null>(chunks).fill(0),
          left: chunks,
          openedAt: null,
          heardAt: performance.now(),
          onProgress,
          settle: (result) => {
            clearInterval(timer);
            transfer = null;
            // whatever they are, they did not carry it: the next clip gets new ones
            if (result !== 'sent') dropAll();
            resolve(result);
          },
        };
        lanes.forEach(fill);
        while (lanes.length < LANES) open();
      });
    },
    answered(id, sdp) {
      const lane = lanes.find((other) => other.id === id);
      lane?.pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => drop(lane));
    },
    done(seq, ok) {
      if (transfer?.clip.seq === seq) transfer.settle(ok ? 'sent' : 'failed');
    },
    close() {
      transfer?.settle('failed');
      dropAll();
    },
  };
}
