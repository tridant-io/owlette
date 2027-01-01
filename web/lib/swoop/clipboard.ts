/**
 * browser half of clipboard sync.
 *
 * clipboard traffic rides `swoop-control`, not a channel of its own: the
 * transport caps buffering at 128 KiB across all channels, so five channels is
 * one pacing budget. a large clip goes through the signaling room instead, both
 * ways (`clipRoom.ts`), where both take it, and here when that fails. only a viewer
 * whose verified jwt carries `ctl` may push to the host, and the host is what
 * enforces that — `session.ctl` here only stops a watcher generating denials
 * nobody can act on.
 *
 * six things about this file are not obvious:
 *
 * 1. **the clip comes from the `paste` event the real keystroke fires.** a
 *    capture-phase keydown on the window takes ctrl+v away from `input.ts`,
 *    which calls `preventDefault()` on every key it forwards, but leaves its
 *    default alone. that default is the browser's own paste, and it fires
 *    `paste` on the stage with the clipboard in hand and no permission to ask
 *    for. `navigator.clipboard.read()` does ask, its prompt is easy to miss and
 *    unseen in fullscreen, and a refusal is final: the build that read the
 *    clipboard itself never carried a paste to the host (owner, 2026-09-28).
 *    the keystroke is re-dispatched to the stage once the clip has gone. the
 *    host must have the clip before it has the ctrl+v, or it pastes what was
 *    there before.
 * 2. **every key is held while a paste is in flight, not just the v.** a keyup
 *    that overtook its keydown would leave the host holding a key down, and a
 *    large image takes seconds to send.
 * 3. **a browser that fires no `paste` still gets its keystroke through**,
 *    `PASTE_WAIT_MS` later and without a clip. the event is the keystroke's own
 *    default action, dispatched straight after it, so the wait is only ever
 *    served in full when it is not coming.
 * 4. **a transfer is paced by the channel's own buffer.** an image may be 15
 *    MiB, about 20 once encoded, and sent at once it would overrun chrome's
 *    16 MiB send buffer and hold the lease and keyframe requests that share
 *    `swoop-control` behind it. so chunks wait while more than 1 MiB is queued,
 *    and the held paste keystroke waits until the whole clip has left.
 * 5. **a clip that did not get there takes its keystroke with it.** the host
 *    still holds whatever it had before, and a ctrl+v would paste that without
 *    a word. the bar says the paste failed instead.
 * 6. **a copy is made in one session tab and pasted in another.** webkit, so
 *    the app on a mac, takes a clipboard write from a click or a key press and
 *    at no other time, so every copy waits here for one. which copy waits is
 *    therefore the page's, not a session's: a click in any tab hands it over,
 *    and a paste in another tab takes it from here, over the older one the
 *    browser would paste.
 */

import {
  createClipRoom,
  fromBase64,
  receiveClip,
  toBase64,
  type ClipArrival,
  type ClipRoom,
} from '@/lib/swoop/clipRoom';
import type { SwoopDetach, SwoopSession } from '@/lib/swoop/features';
import {
  CLIPBOARD_MAX_CHUNK_BYTES,
  CLIPBOARD_MAX_IMAGE_BYTES,
  CLIPBOARD_MAX_TEXT_BYTES,
  decodeControlMessage,
  encodeControlMessage,
  type ControlMessage,
  type SignalingMessage,
} from '@/lib/swoop/protocol';

/** how long a paste keystroke waits for the browser's `paste` before going without a clip. */
const PASTE_WAIT_MS = 300;

/** how much of a transfer may sit in the channel's buffer before the next chunk waits. */
const SEND_HIGH_WATER_BYTES = 1024 * 1024;
/** where it goes on: the buffer drained this far. */
const SEND_LOW_WATER_BYTES = 256 * 1024;
/**
 * a buffer that does not drain in this long belongs to a path too slow or too
 * dead to carry the rest, and the transfer is given up.
 */
const DRAIN_TIMEOUT_MS = 30_000;

/** a clip over this goes through the room; one under it is quicker sent than announced. */
const ROOM_FROM_BYTES = 64 * 1024;

/** how long a paste may take before the bar says it is on its way. */
const SLOW_PASTE_MS = 500;

/** a copy that starts to come this soon after its tab went behind was made while it was in front. */
const JUST_LEFT_MS = 5000;
/** nothing more of a copy has come in this long: no paste waits for it. */
const COPY_STALL_MS = 10_000;
const COPY_TICK_MS = 50;

const TOO_BIG = 'that is too big to paste: 15 MB for an image and 256 KB for text is the most.';
const NOT_ARRIVED = 'the paste did not reach the machine, so nothing was pasted. try again.';

type ClipFormat = 'text' | 'png';

interface ClipPayload {
  readonly fmt: ClipFormat;
  readonly bytes: Uint8Array;
}

/** a host→viewer transfer being reassembled. */
interface Inbound {
  seq: number;
  fmt: ClipFormat;
  chunks: number;
  next: number;
  totalBytes: number;
  parts: Uint8Array[];
  size: number;
}

const capFor = (fmt: ClipFormat): number =>
  fmt === 'text' ? CLIPBOARD_MAX_TEXT_BYTES : CLIPBOARD_MAX_IMAGE_BYTES;

/** ctrl+v, cmd+v and the shift+insert the host's own users still type. */
function isPasteKey(event: KeyboardEvent): boolean {
  if (event.code === 'KeyV') return (event.ctrlKey || event.metaKey) && !event.altKey;
  return event.code === 'Insert' && event.shiftKey;
}

/** a paste the bar has something to say about: one still on its way, or the last one, if it failed. */
export type SwoopPaste = { readonly percent: number } | { readonly failed: string };

export interface SwoopClipboardStore {
  subscribe(listener: () => void): () => void;
  /** whether the machine reads its own clipboard: true until `hello-host` says otherwise. */
  get(): boolean;
  /** whether the browser refused the machine's newest copy, which now waits for a gesture. */
  held(): boolean;
  paste(): SwoopPaste | null;
}

const stores = new WeakMap<SwoopSession, SwoopClipboardStore>();

/** a copy made on a machine: its `clip` is null until all of it is here. */
interface MachineCopy {
  readonly from: SwoopSession;
  clip: ClipPayload | null;
  /** when the last of it came. */
  heardAt: number;
}

const stalled = (copy: MachineCopy): boolean => performance.now() - copy.heardAt > COPY_STALL_MS;

/** the newest machine copy on its way here. */
let crossing: MachineCopy | null = null;
/** the newest one here that the browser has not accepted yet. */
let pending: { readonly from: SwoopSession; readonly clip: ClipPayload } | null = null;
/** whether the browser refused that one, which now waits for a gesture. */
let refused = false;
const listeners = new Set<() => void>();
const changed = (): void => {
  for (const listener of listeners) listener();
};

/** the live clipboard store, or null before attach. */
export const swoopClipboard = (session: SwoopSession | null): SwoopClipboardStore | null =>
  session ? (stores.get(session) ?? null) : null;

export function attach(session: SwoopSession): SwoopDetach {
  const stage = session.stage;
  const view = stage.ownerDocument.defaultView;
  if (!view) return () => {};

  // what the host said about its own clipboard, for the toolbar's notice: a
  // mac that may not read its pasteboard never sends its copies here.
  let hostReads = true;
  let paste: SwoopPaste | null = null;
  const store: SwoopClipboardStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => hostReads,
    held: () => refused,
    paste: () => paste,
  };
  const setPaste = (next: SwoopPaste | null): void => {
    paste = next;
    changed();
  };

  let detached = false;
  let seq = 0;
  /** null for a host that takes no clips that way, and from the first one that did not get there. */
  let room: ClipRoom | null = null;
  let inbound: Inbound | null = null;
  /** a large one on its way through the room, and whether the room on the socket carries them. */
  let arriving: ClipArrival | null = null;
  let roomCarries = false;
  /** the host numbers its copies: one below this is here already, or older than one that is. */
  let wanted = 0;
  /** the copy coming now, and null for one that is not wanted here. */
  let mine: MachineCopy | null = null;
  let leftAt = -Infinity;
  /** the last clip to cross, either way: what the host holds already. null when one may or may not have got there. */
  let onHost: ClipPayload | null = null;
  let waiting = false;
  /** a paste keystroke is held for the `paste` its default fires; this ends the wait. */
  let pasteWait: number | null = null;
  let held: KeyboardEvent[] = [];
  /** keys this module re-dispatched, so its own listener lets them past. */
  const replayed = new WeakSet<KeyboardEvent>();

  // ----------------------------------------------------------- viewer → host

  // true once the channel's buffer is down to `level`; false when the channel
  // closed or the buffer would not drain in time.
  const drainedTo = (channel: RTCDataChannel, level: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (channel.bufferedAmount <= level) {
        resolve(true);
        return;
      }
      const settle = (ok: boolean): void => {
        view.clearTimeout(timer);
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
        resolve(ok);
      };
      // an event the browser queued under an earlier threshold can land after
      // this one is set, so the buffer is read rather than the event trusted.
      const onLow = (): void => {
        if (channel.bufferedAmount <= level) settle(true);
      };
      const onClose = (): void => settle(false);
      const timer = view.setTimeout(() => settle(false), DRAIN_TIMEOUT_MS);
      channel.bufferedAmountLowThreshold = level;
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
    });

  /** `clip` on `swoop-control`, in base64 chunks: true once all of it has left this side. */
  const sendOnControl = async (
    payload: ClipPayload,
    id: number,
    onProgress: (share: number) => void,
  ): Promise<boolean> => {
    const channel = session.peer.channel('swoop-control');
    if (!channel) return false;
    const chunks = Math.max(1, Math.ceil(payload.bytes.length / CLIPBOARD_MAX_CHUNK_BYTES));
    for (let chunk = 0; chunk < chunks; chunk += 1) {
      if (detached) return false;
      // paced by the channel's own buffer: a 4k screenshot handed over at once
      // sits whole in it, past chrome's 16 MiB limit, and the lease and keyframe
      // requests that share the channel wait behind it.
      if (channel.bufferedAmount > SEND_HIGH_WATER_BYTES && !(await drainedTo(channel, SEND_LOW_WATER_BYTES))) {
        return false;
      }
      const start = chunk * CLIPBOARD_MAX_CHUNK_BYTES;
      onProgress(Math.max(0, start - channel.bufferedAmount) / payload.bytes.length);
      session.send(
        'swoop-control',
        encodeControlMessage({
          t: 'clip',
          dir: 'to-host',
          fmt: payload.fmt,
          seq: id,
          chunk,
          chunks,
          totalBytes: payload.bytes.length,
          data: toBase64(payload.bytes.subarray(start, start + CLIPBOARD_MAX_CHUNK_BYTES)),
        }),
      );
    }
    // the keystroke that pastes this rides another channel, so the clip leaves
    // this side entirely before the keystroke is let go.
    return drainedTo(channel, 0);
  };

  /** true once the host has the clip, or will by the time a keystroke sent now reaches it. */
  const transfer = async (payload: ClipPayload): Promise<boolean> => {
    if (detached || payload.bytes.length === 0) return false;
    if (payload.bytes.length > capFor(payload.fmt)) {
      setPaste({ failed: TOO_BIG });
      return false;
    }
    seq += 1;
    let percent = 0;
    // up already for one that was waited for
    let slow = paste !== null && 'percent' in paste;
    if (!slow) setPaste(null);
    const timer = view.setTimeout(() => {
      slow = true;
      setPaste({ percent });
    }, SLOW_PASTE_MS);
    const onProgress = (share: number): void => {
      const now = Math.floor(share * 100);
      if (now === percent) return;
      percent = now;
      if (slow) setPaste({ percent });
    };

    let sent = false;
    try {
      if (room && payload.bytes.length > ROOM_FROM_BYTES) {
        // a room that throws, a browser with no `crypto.subtle` say, is one more that did not get it there
        sent = await room.send({ seq, ...payload }, onProgress).catch(() => false);
        if (!sent) room = null;
      }
      sent ||= await sendOnControl(payload, seq, onProgress);
    } finally {
      view.clearTimeout(timer);
      if (!detached) setPaste(sent ? null : { failed: NOT_ARRIVED });
    }
    onHost = sent ? payload : null;
    return sent;
  };

  // one transfer at a time: interleaved, two are two corrupt pastes; queued,
  // the later clipboard still lands last. one that throws must not take every
  // later paste down with it.
  let sending: Promise<boolean> = Promise.resolve(true);
  const sendPayload = (payload: ClipPayload): Promise<boolean> => {
    sending = sending.then(() => transfer(payload)).catch(() => false);
    return sending;
  };

  // a clip the host holds already is not pushed again. a mac whose pasteboard
  // owlette may not read never sends its copies here, so pushing this side's
  // stale clipboard before every paste would paste over the copy just made
  // there; the keystroke alone pastes what the host has.
  const hostHas = ({ fmt, bytes }: ClipPayload): boolean =>
    onHost !== null &&
    onHost.fmt === fmt &&
    onHost.bytes.length === bytes.length &&
    onHost.bytes.every((byte, at) => byte === bytes[at]);

  // the clipboard as the browser hands it to a paste, read inside the event,
  // which is the only place it can be read without asking. an image is
  // preferred, as the host prefers one.
  const payloadFrom = (data: DataTransfer | null): Promise<ClipPayload | null> => {
    if (!data) return Promise.resolve(null);
    const image = Array.from(data.items).find((item) => item.type === 'image/png')?.getAsFile();
    if (image) {
      return image.arrayBuffer().then(
        (buffer): ClipPayload => ({ fmt: 'png', bytes: new Uint8Array(buffer) }),
        () => null,
      );
    }
    const text = data.getData('text/plain');
    return Promise.resolve(text ? { fmt: 'text', bytes: new TextEncoder().encode(text) } : null);
  };

  /** a copy from another machine once it is all here, or null when it is not coming. */
  const arrival = async (copy: MachineCopy): Promise<ClipPayload | null> => {
    const slow = view.setTimeout(() => setPaste({ percent: 0 }), SLOW_PASTE_MS);
    while (copy === crossing && !detached && !stalled(copy)) {
      await new Promise((resolve) => view.setTimeout(resolve, COPY_TICK_MS));
    }
    view.clearTimeout(slow);
    return copy.clip;
  };

  /**
   * gets what a paste here puts down to the host, and is false when it did not
   * get there. a machine's copy the browser has yet to take is newer than what
   * the browser handed over.
   */
  const bring = async (handed: Promise<ClipPayload | null>): Promise<boolean> => {
    let clip: ClipPayload | null;
    if (crossing && !stalled(crossing)) {
      // made on this machine, which has it: the keystroke alone pastes it
      if (crossing.from === session) return true;
      clip = await arrival(crossing);
      if (!clip) {
        if (!detached) setPaste({ failed: NOT_ARRIVED });
        return false;
      }
    } else {
      clip = pending && pending.from !== session ? pending.clip : await handed;
    }
    if (clip && !hostHas(clip)) return sendPayload(clip);
    if (paste) setPaste(null);
    return true;
  };

  // with no clip at the host to paste, only the releases go: the keys typed
  // after a paste were typed for what it would have put there.
  const forwardHeld = (pasted: boolean): void => {
    const queued = pasted ? held : held.filter((event) => event.type === 'keyup');
    held = [];
    if (detached) return;
    for (const event of queued) {
      const replay = new KeyboardEvent(event.type, {
        code: event.code,
        key: event.key,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      replayed.add(replay);
      stage.dispatchEvent(replay);
    }
    // the window lost focus while they waited, and their keyups with it: the
    // blur that released everything then has to release these too.
    if (!stage.ownerDocument.hasFocus()) view.dispatchEvent(new FocusEvent('blur'));
  };

  const onKeyCapture = (event: KeyboardEvent): void => {
    if (detached || replayed.has(event)) return;
    // the host refuses a push from a viewer without `ctl` and reports it, so a
    // watcher does not generate denials the operator cannot act on.
    if (!session.ctl) return;
    if (event.target !== stage && !stage.contains(event.target as Node | null)) return;

    if (waiting) {
      // a paste is in flight: everything queues, so the host sees the same
      // order the user typed.
      event.preventDefault();
      event.stopPropagation();
      held.push(event);
      return;
    }
    if (event.type !== 'keydown' || !isPasteKey(event)) return;

    // kept from `input.ts` but not prevented: its default is the browser's
    // paste, and the `paste` that fires is where the clip comes from.
    event.stopPropagation();
    held.push(event);
    waiting = true;
    pasteWait = view.setTimeout(() => settlePaste(Promise.resolve(null)), PASTE_WAIT_MS);
  };

  // the paste keystroke's wait is over: its clip, if any, goes first and the
  // held keys follow it.
  const settlePaste = (handed: Promise<ClipPayload | null>): void => {
    if (pasteWait === null) return;
    view.clearTimeout(pasteWait);
    pasteWait = null;
    void bring(handed).then((pasted) => {
      waiting = false;
      forwardHeld(pasted);
    });
  };

  const onCopyOrCut = (event: ClipboardEvent): void => {
    // the machine's clipboard is the one that matters on this surface: let the
    // host's own copy come back as a to-viewer clip instead of letting the
    // browser overwrite the local clipboard with the page's empty selection.
    event.preventDefault();
  };

  const onPaste = (event: ClipboardEvent): void => {
    if (detached || !session.ctl) return;
    event.preventDefault();
    const payload = payloadFrom(event.clipboardData);
    if (pasteWait !== null) {
      settlePaste(payload);
      return;
    }
    // a paste with no keystroke held for it, such as the browser's own edit menu.
    void bring(payload);
  };

  // ----------------------------------------------------------- host → viewer

  const applyToClipboard = async (payload: ClipPayload): Promise<'written' | 'refused' | 'unsupported'> => {
    const clipboard = view.navigator?.clipboard;
    if (!clipboard) return 'unsupported';
    try {
      if (payload.fmt === 'text') {
        await clipboard.writeText(new TextDecoder().decode(payload.bytes));
        return 'written';
      }
      if (typeof clipboard.write !== 'function' || typeof ClipboardItem === 'undefined') {
        return 'unsupported';
      }
      const blob = new Blob([payload.bytes as BlobPart], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return 'written';
    } catch {
      return 'refused';
    }
  };

  /**
   * a write is attempted the moment the clip lands and kept for the next user
   * gesture if the browser refuses it: a document that is not focused, and an
   * image write outside a live user activation, are both refusals rather than
   * errors. the newest clipboard supersedes an older one still waiting. a
   * refusal is also what the toolbar says: a write with no activation has
   * chromium ask whether the site may use the clipboard, and a "block" or a
   * closed prompt would otherwise leave the copy waiting with nothing said.
   */
  const applyOrHold = (copy: NonNullable<typeof pending>): void => {
    pending = copy;
    void applyToClipboard(copy.clip).then((result) => {
      // a newer clip took its place, and that one's own attempt decides.
      if (pending !== copy) return;
      if (result !== 'refused') pending = null;
      if (refused === (result === 'refused')) return;
      refused = result === 'refused';
      changed();
    });
  };

  const onActivation = (): void => {
    if (detached || !pending || !session.isActive()) return;
    // called synchronously from the gesture's own handler, which is what keeps
    // the write inside the activation window.
    applyOrHold(pending);
  };

  const heard = (): void => {
    if (mine) mine.heardAt = performance.now();
  };

  /** false for a copy that is not news. a newer one takes the place of one on its way, whichever way that is. */
  const begin = (id: number): boolean => {
    if (id < wanted) return false;
    // one that starts over is the one a paste may be waiting for
    if (!mine || id !== wanted) {
      // a session behind another tab drops what is copied there: held for
      // later, it would land long stale on a tab switch.
      const kept = session.isActive() || performance.now() - leftAt < JUST_LEFT_MS;
      mine = kept ? { from: session, clip: null, heardAt: 0 } : null;
      if (mine) crossing = mine;
    }
    heard();
    wanted = id;
    inbound = null;
    arriving?.close();
    arriving = null;
    return true;
  };

  const received = (clip: ClipPayload): void => {
    wanted += 1;
    onHost = clip;
    const copy = mine;
    mine = null;
    // one made on another machine since is the newer
    if (!copy || copy !== crossing) return;
    copy.clip = clip;
    crossing = null;
    applyOrHold({ from: session, clip });
  };

  const tellHost = (message: ControlMessage): void =>
    void session.send('swoop-control', encodeControlMessage(message));

  const receiveChunk = (data: unknown): void => {
    const decoded = decodeControlMessage(data);
    // a rejection here is ordinary: `swoop-control` carries the control traffic
    // too, and the caps are checked before a chunk is buffered.
    if (!decoded.ok) return;
    if (decoded.value.t === 'hello-host') {
      if (hostReads !== decoded.value.clipboardReads) {
        hostReads = decoded.value.clipboardReads;
        changed();
      }
      if (decoded.value.clipRoom) {
        room ??= createClipRoom({ socket: () => session.clipSocket(), announce: tellHost });
        if (roomCarries) tellHost({ t: 'clip-room' });
      }
      return;
    }
    if (decoded.value.t === 'clip-key') {
      const { seq: id, fmt, totalBytes } = decoded.value;
      if (!begin(id)) return;
      if (totalBytes < 1 || totalBytes > capFor(fmt)) {
        tellHost({ t: 'clip-done', seq: id, ok: false });
        return;
      }
      arriving = receiveClip(decoded.value, tellHost, (bytes) => received({ fmt, bytes }));
      return;
    }
    if (decoded.value.t === 'clip-got') room?.got(decoded.value.seq, decoded.value.bytes);
    if (decoded.value.t === 'clip-done') room?.done(decoded.value.seq, decoded.value.ok);
    if (decoded.value.t !== 'clip') return;
    const clip = decoded.value;
    if (clip.dir !== 'to-viewer') return;

    if (clip.chunk === 0 && begin(clip.seq)) {
      inbound = {
        seq: clip.seq,
        fmt: clip.fmt,
        chunks: clip.chunks,
        next: 0,
        totalBytes: clip.totalBytes,
        parts: [],
        size: 0,
      };
    }
    const transfer = inbound;
    if (
      !transfer ||
      transfer.seq !== clip.seq ||
      transfer.fmt !== clip.fmt ||
      transfer.chunks !== clip.chunks ||
      transfer.totalBytes !== clip.totalBytes ||
      transfer.next !== clip.chunk
    ) {
      inbound = null;
      return;
    }
    // the decoder has refused a chunk that is not base64.
    const bytes = fromBase64(clip.data);
    if (transfer.size + bytes.length > transfer.totalBytes) {
      inbound = null;
      return;
    }
    heard();
    transfer.parts.push(bytes);
    transfer.size += bytes.length;
    transfer.next += 1;
    if (transfer.next < transfer.chunks) return;

    inbound = null;
    if (transfer.size !== transfer.totalBytes) return;
    const whole = new Uint8Array(transfer.size);
    let at = 0;
    for (const part of transfer.parts) {
      whole.set(part, at);
      at += part.length;
    }
    received({ fmt: transfer.fmt, bytes: whole });
  };

  const onSignal = (message: SignalingMessage): void => {
    if (message.type === 'clip') {
      heard();
      arriving?.take(message);
    }
    if (message.type !== 'hello') return;
    roomCarries = message.clips === true;
    // a new socket, and what was on its way to the old one is gone.
    arriving?.say();
  };

  view.addEventListener('keydown', onKeyCapture, true);
  view.addEventListener('keyup', onKeyCapture, true);
  stage.addEventListener('copy', onCopyOrCut);
  stage.addEventListener('cut', onCopyOrCut);
  stage.addEventListener('paste', onPaste);
  // the whole page's, for the click on another tab. not the window's: the paste
  // keystroke stops there, and a write beside it would race the browser's read.
  stage.ownerDocument.addEventListener('pointerdown', onActivation, true);
  stage.ownerDocument.addEventListener('keydown', onActivation, true);
  const offActive = session.onActive((active) => {
    if (!active) leftAt = performance.now();
  });
  const offSignal = session.onSignal(onSignal);
  const offControl = session.onChannelMessage('swoop-control', receiveChunk);
  stores.set(session, store);

  return () => {
    if (detached) return;
    detached = true;
    stores.delete(session);
    offActive();
    offSignal();
    offControl();
    view.removeEventListener('keydown', onKeyCapture, true);
    view.removeEventListener('keyup', onKeyCapture, true);
    stage.removeEventListener('copy', onCopyOrCut);
    stage.removeEventListener('cut', onCopyOrCut);
    stage.removeEventListener('paste', onPaste);
    stage.ownerDocument.removeEventListener('pointerdown', onActivation, true);
    stage.ownerDocument.removeEventListener('keydown', onActivation, true);
    if (pasteWait !== null) view.clearTimeout(pasteWait);
    pasteWait = null;
    held = [];
    room?.close();
    arriving?.close();
    inbound = null;
    if (crossing?.from === session) crossing = null;
  };
}
