/**
 * a large clip on its way to the machine or from it through the signaling room
 * (PROTOCOL.md section 5), in place of the session's own connection.
 *
 * everything a session sends shares one congestion window, which over an ocean
 * is a trickle: 130 KB/s from europe to portland, so 23 s for a screenshot. the
 * room is a websocket each side already holds open to somewhere near it, so a
 * clip crosses at the speed of an upload and input does not queue behind it.
 *
 * the room must not be able to read a clipboard: the sender makes a key for this
 * one clip and it goes to the other side on `swoop-control`, between peers that
 * have verified each other, and the room sees sealed chunks alone. the receiver
 * says how much it holds after each, and that is the progress: what a websocket
 * has taken off the sender's hands says little about what has arrived.
 */

import type { SwoopSocket } from '@/lib/swoop/signaling';
import {
  MAX_SIGNALING_BYTES,
  type ClipboardMessage,
  type ControlMessage,
  type SignalClip,
} from '@/lib/swoop/protocol';

/** what one frame carries before it is sealed: 60 KiB in base64, under the room's 64 with the frame around it. */
export const ROOM_CHUNK_BYTES = 45 * 1024;

/** how much may wait in the socket: a restart's offer has to get out behind it. */
const HIGH_WATER_BYTES = 8 * MAX_SIGNALING_BYTES;
/** the host has not said it is ready, or has taken nothing more, in this long: the clip goes the other way. */
const STALL_MS = 6000;
const TICK_MS = 20;

const OPEN = 1;

export interface RoomClip {
  seq: number;
  fmt: ClipboardMessage['fmt'];
  bytes: Uint8Array;
}

export interface ClipRoom {
  /** true once the host has set its clipboard to this. one at a time. */
  send(clip: RoomClip, onProgress: (share: number) => void): Promise<boolean>;
  /** the host's `clip-got` and `clip-done`. */
  got(seq: number, bytes: number): void;
  done(seq: number, ok: boolean): void;
  close(): void;
}

export interface ClipRoomOptions {
  /** the session's signaling socket, good for a clip, or null (`SwoopSignaling.clipSocket`). */
  socket: () => Promise<SwoopSocket | null>;
  /** on `swoop-control`. */
  announce: (message: Extract<ControlMessage, { t: 'clip-key' }>) => void;
}

/** §5's `data` is standard base64 with padding, which is what the host decodes. */
export function toBase64(bytes: Uint8Array): string {
  // `String.fromCharCode(...bytes)` on a large chunk overruns the argument limit.
  let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** the key seals one clip, so a chunk's number is a nonce that never seals two different ones. */
function sealedAs(chunk: number): AesGcmParams {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, chunk);
  return { name: 'AES-GCM', iv };
}

/** one chunk as the room carries it. */
export async function sealChunk(key: CryptoKey, chunk: number, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase64(new Uint8Array(await crypto.subtle.encrypt(sealedAs(chunk), key, bytes)));
}

export function createClipRoom({ socket: openSocket, announce }: ClipRoomOptions): ClipRoom {
  /** the clip crossing now: what the host holds of it, null until it is ready for any, and its last word. */
  let current: { seq: number; got: number | null; ok: boolean | null } | null = null;
  let closed = false;

  return {
    async send(clip, onProgress) {
      const state = { seq: clip.seq, got: null as number | null, ok: null as boolean | null };
      current = state;
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      announce({ t: 'clip-key', seq: clip.seq, fmt: clip.fmt, totalBytes: clip.bytes.length, key: toBase64(raw) });
      let socket = await openSocket();
      if (!socket) return false;

      let at = 0;
      let heardAt = performance.now();
      let heard = state.got;
      while (state.ok === null) {
        if (state.got !== heard) {
          heard = state.got;
          heardAt = performance.now();
          onProgress((heard ?? 0) / clip.bytes.length);
        }
        if (closed || performance.now() - heardAt > STALL_MS) return false;
        if (socket.readyState !== OPEN) {
          // the room closes a socket whose token runs out, which a long clip
          // outlives: the next one carries on from what the host holds.
          socket = await openSocket();
          if (!socket) return false;
          at = state.got ?? 0;
        } else if (state.got !== null && at < clip.bytes.length && socket.bufferedAmount < HIGH_WATER_BYTES) {
          const data = await sealChunk(key, at / ROOM_CHUNK_BYTES, clip.bytes.slice(at, at + ROOM_CHUNK_BYTES));
          socket.send(JSON.stringify({ type: 'clip', seq: clip.seq, chunk: at / ROOM_CHUNK_BYTES, data }));
          at += ROOM_CHUNK_BYTES;
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, TICK_MS));
      }
      return state.ok;
    },
    got(seq, bytes) {
      if (current?.seq === seq) current.got = bytes;
    },
    done(seq, ok) {
      if (current?.seq === seq) current.ok = ok;
    },
    close() {
      closed = true;
    },
  };
}

export interface ClipArrival {
  /** a `clip` frame off the room. */
  take(frame: SignalClip): void;
  /** says how much is here, and the host goes on from that. */
  say(): void;
  close(): void;
}

/**
 * a copy the host has announced: `onWhole` once it is all here. it says when it
 * is ready, how much it holds after each chunk, and how it ended.
 */
export function receiveClip(
  { seq, totalBytes, key: raw }: Extract<ControlMessage, { t: 'clip-key' }>,
  tell: (message: Extract<ControlMessage, { t: 'clip-got' | 'clip-done' }>) => void,
  onWhole: (bytes: Uint8Array) => void,
): ClipArrival {
  const whole = new Uint8Array(totalBytes);
  let held = 0;
  let over = false;
  const key = (async () => crypto.subtle.importKey('raw', fromBase64(raw), 'AES-GCM', false, ['decrypt']))();
  /** one chunk at a time, in the order they came. */
  let work: Promise<void> = Promise.resolve();
  const then = (step: () => Promise<void>): void => {
    work = work.then(async () => {
      if (over) return;
      try {
        await step();
      } catch {
        // not sealed with the key, or a browser with no `crypto.subtle`.
        if (over) return;
        over = true;
        tell({ t: 'clip-done', seq, ok: false });
      }
    });
  };
  const say = (): void => {
    if (!over) tell({ t: 'clip-got', seq, bytes: held });
  };
  then(async () => {
    await key;
    say();
  });

  return {
    take(frame) {
      then(async () => {
        // sent again, or sent while this side had no socket: the host goes back
        // for that one once it hears what is held.
        if (frame.seq !== seq || frame.chunk !== held / ROOM_CHUNK_BYTES) return;
        const opened = await crypto.subtle.decrypt(sealedAs(frame.chunk), await key, fromBase64(frame.data));
        if (over) return;
        if (opened.byteLength !== Math.min(ROOM_CHUNK_BYTES, totalBytes - held)) throw new RangeError('clip chunk');
        whole.set(new Uint8Array(opened), held);
        held += opened.byteLength;
        if (held < totalBytes) {
          say();
          return;
        }
        over = true;
        tell({ t: 'clip-done', seq, ok: true });
        onWhole(whole);
      });
    },
    say,
    close() {
      over = true;
    },
  };
}
