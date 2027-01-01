/**
 * @jest-environment jsdom
 */

import { TextDecoder, TextEncoder } from 'node:util';

import { attach, swoopClipboard, type SwoopPaste } from '@/lib/swoop/clipboard';
import { createClipRoom, receiveClip, type RoomClip } from '@/lib/swoop/clipRoom';
import type { SwoopSession } from '@/lib/swoop/features';
import {
  encodeControlMessage,
  type ClipboardMessage,
  type ControlChannelMessage,
  type SignalingMessage,
} from '@/lib/swoop/protocol';

jest.mock('@/lib/swoop/clipRoom', () => ({
  ...jest.requireActual('@/lib/swoop/clipRoom'),
  createClipRoom: jest.fn(),
  receiveClip: jest.fn(),
}));

// jsdom ships neither, and clipboard.ts uses both the way every browser has
// them.
Object.assign(globalThis, { TextEncoder, TextDecoder });

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

/**
 * the `swoop-control` data channel's send buffer, which a transfer paces itself
 * by. it only fills when the harness asks it to buffer.
 */
class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;

  /** empty the buffer to `to`, firing the event the browser fires on the way down. */
  drain(to = 0): void {
    const was = this.bufferedAmount;
    this.bufferedAmount = to;
    if (was > this.bufferedAmountLowThreshold && to <= this.bufferedAmountLowThreshold) {
      this.dispatchEvent(new Event('bufferedamountlow'));
    }
  }
}

interface Harness {
  stage: HTMLElement;
  channel: FakeChannel;
  /** every `swoop-control` payload the feature sent. */
  sent: string[];
  /** what a listener where `input.ts` binds actually saw. */
  forwarded: KeyboardEvent[];
  /** 'clip' and 'key' in the order they happened. */
  order: string[];
  /** one inbound `swoop-control` frame, as the data channel delivers it. */
  deliver(frame: ControlChannelMessage): void;
  /** one message off the signaling socket. */
  signal(message: SignalingMessage): void;
  /** brings its tab to the front, or puts it behind. */
  bring(active: boolean): void;
  detach(): void;
  session: SwoopSession;
}

/** `front`: the session tab in front while its value is true; without it, a session with no tabs. */
function harness(options: { ctl?: boolean; buffering?: boolean; front?: { value: boolean } } = {}): Harness {
  const stage = document.createElement('div');
  stage.tabIndex = 0;
  document.body.appendChild(stage);

  const channel = new FakeChannel();
  const sent: string[] = [];
  const forwarded: KeyboardEvent[] = [];
  const order: string[] = [];
  let handler: ((data: unknown) => void) | null = null;
  let onSignal: ((message: SignalingMessage) => void) | null = null;
  let onActive: ((active: boolean) => void) | null = null;

  // stands in for the input capture: a bubble-phase listener on the stage,
  // which is exactly where `attachInputCapture` binds.
  const record = (event: KeyboardEvent): void => {
    forwarded.push(event);
    order.push('key');
  };
  stage.addEventListener('keydown', record);
  stage.addEventListener('keyup', record);

  const front = options.front;
  const session = {
    ctl: options.ctl ?? true,
    stage,
    isActive: () => front?.value ?? true,
    onActive: (listener: (active: boolean) => void) => {
      onActive = listener;
      return () => {
        onActive = null;
      };
    },
    peer: { channel: (label: string) => (label === 'swoop-control' ? channel : null) },
    send: (label: string, data: string) => {
      if (label === 'swoop-control') {
        sent.push(data);
        order.push('clip');
        if (options.buffering) channel.bufferedAmount += data.length;
      }
      return true;
    },
    onChannelMessage: (_label: string, incoming: (data: unknown) => void) => {
      handler = incoming;
      return () => {
        handler = null;
      };
    },
    onSignal: (incoming: (message: SignalingMessage) => void) => {
      onSignal = incoming;
      return () => {
        onSignal = null;
      };
    },
  } as unknown as SwoopSession;

  const detach = attach(session);
  return {
    stage,
    channel,
    sent,
    forwarded,
    order,
    deliver: (frame) => handler?.(encodeControlMessage(frame)),
    signal: (message) => onSignal?.(message),
    bring: (active) => {
      if (front) front.value = active;
      onActive?.(active);
    },
    detach,
    session,
  };
}

function withClipboard(clipboard: Partial<Clipboard>): void {
  Object.defineProperty(window.navigator, 'clipboard', {
    value: clipboard,
    configurable: true,
    writable: true,
  });
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const key = (code: string, type = 'keydown', init: KeyboardEventInit = {}): KeyboardEvent =>
  new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init });

const pasteKey = (): KeyboardEvent => key('KeyV', 'keydown', { key: 'v', ctrlKey: true });

let copies = 0;
/** what the host sends for a copy made on it. it numbers them. */
const fromHost = (data: string): ClipboardMessage => ({
  t: 'clip',
  dir: 'to-viewer',
  fmt: 'text',
  seq: (copies += 1),
  chunk: 0,
  chunks: 1,
  totalBytes: new TextEncoder().encode(data).length,
  data: btoa(data),
});

const paste = (h: Harness): SwoopPaste | null => swoopClipboard(h.session)!.paste();

const detaches: Harness[] = [];
afterEach(() => {
  while (detaches.length > 0) detaches.pop()?.detach();
  document.body.innerHTML = '';
});

const attached = (options?: { ctl?: boolean; buffering?: boolean }): Harness => {
  const h = harness(options);
  detaches.push(h);
  return h;
};

// ---------------------------------------------------------------------------
// paste interception
// ---------------------------------------------------------------------------

/** a paste event as the browser fires it: for a real ctrl+v, or from its own edit menu. */
function pasteEvent(data: { image?: Uint8Array; text?: string }): Event {
  const items = data.image
    ? [{ type: 'image/png', getAsFile: () => ({ arrayBuffer: () => Promise.resolve(data.image!.buffer) }) }]
    : [];
  return Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
    clipboardData: { items, getData: (type: string) => (type === 'text/plain' ? (data.text ?? '') : '') },
  });
}

/**
 * ctrl+v as a browser handles it: the keydown, and then — its default action,
 * which jsdom does not run — the paste event carrying the clipboard.
 */
function pasteWith(h: Harness, data: { image?: Uint8Array; text?: string }): KeyboardEvent {
  const down = pasteKey();
  h.stage.dispatchEvent(down);
  if (!down.defaultPrevented) h.stage.dispatchEvent(pasteEvent(data));
  return down;
}

describe('paste interception', () => {
  it('leaves ctrl+v to the browser and sends the clip its paste carries before the keystroke', async () => {
    const h = attached();

    const down = pasteWith(h, { text: 'pasted from the browser' });
    expect(down.defaultPrevented).toBe(false);
    await flush();

    expect(h.order).toEqual(['clip', 'key']);
    const clip = JSON.parse(h.sent[0]) as ClipboardMessage;
    expect(clip).toMatchObject({ t: 'clip', dir: 'to-host', fmt: 'text', chunk: 0, chunks: 1 });
    expect(atob(clip.data)).toBe('pasted from the browser');
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('does not push a clip the host just sent, so a copy made on the host is not pasted over', async () => {
    const h = attached();
    h.deliver(fromHost('copied on the host'));
    await flush();

    pasteWith(h, { text: 'copied on the host' });
    await flush();

    expect(h.sent).toHaveLength(0);
    expect(h.order).toEqual(['key']);
  });

  it('does not push the same clip twice, and does push a different one', async () => {
    const h = attached();
    pasteWith(h, { text: 'once' });
    await flush();
    expect(h.sent).toHaveLength(1);

    pasteWith(h, { text: 'once' });
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(h.order).toEqual(['clip', 'key', 'key']);

    pasteWith(h, { text: 'twice' });
    await flush();
    expect(h.sent).toHaveLength(2);
    expect(atob((JSON.parse(h.sent[1]) as ClipboardMessage).data)).toBe('twice');
  });

  it('pushes a clip again once the host has copied something else over it', async () => {
    const h = attached();
    pasteWith(h, { text: 'mine' });
    await flush();
    h.deliver(fromHost('copied on the host'));
    await flush();

    pasteWith(h, { text: 'mine' });
    await flush();
    expect(h.sent).toHaveLength(2);
    expect(h.order).toEqual(['clip', 'key', 'clip', 'key']);
  });

  it('never reads the clipboard itself, so no permission prompt stands in the way', async () => {
    const read = jest.fn(() => Promise.reject(new DOMException('denied', 'NotAllowedError')));
    const readText = jest.fn(() => Promise.reject(new DOMException('denied', 'NotAllowedError')));
    withClipboard({ read, readText });
    const h = attached();

    pasteWith(h, { image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
    await flush();

    expect(read).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    expect(JSON.parse(h.sent[0]) as ClipboardMessage).toMatchObject({ fmt: 'png', totalBytes: 4 });
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('holds every key typed while the paste is in flight, in order', async () => {
    const h = attached({ buffering: true });

    pasteWith(h, { text: 'pasted' });
    h.stage.dispatchEvent(key('KeyV', 'keyup', { key: 'v', ctrlKey: true }));
    h.stage.dispatchEvent(key('KeyA'));
    await flush();
    expect(h.forwarded).toHaveLength(0);

    h.channel.drain();
    await flush();
    expect(h.forwarded.map((event) => `${event.type}:${event.code}`)).toEqual([
      'keydown:KeyV',
      'keyup:KeyV',
      'keydown:KeyA',
    ]);
  });

  it('lets the keystroke go without a clip when the browser fires no paste', async () => {
    jest.useFakeTimers();
    try {
      const h = attached();

      h.stage.dispatchEvent(pasteKey());
      await jest.advanceTimersByTimeAsync(299);
      expect(h.forwarded).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(1);
      expect(h.sent).toHaveLength(0);
      expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);

      // and a paste that turns up after all is an ordinary one, not a second release.
      h.stage.dispatchEvent(pasteEvent({ text: 'late' }));
      await jest.advanceTimersByTimeAsync(0);
      expect(h.sent).toHaveLength(1);
      expect(h.forwarded).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves a watcher alone entirely', async () => {
    const h = attached({ ctl: false });

    const down = pasteWith(h, { text: 'never sent' });
    await flush();

    expect(down.defaultPrevented).toBe(false);
    expect(h.sent).toHaveLength(0);
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('does not intercept an ordinary keystroke', () => {
    const h = attached();

    h.stage.dispatchEvent(key('KeyA'));
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyA']);
    expect(h.sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// host → viewer
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// pacing
// ---------------------------------------------------------------------------

const CHUNK = 16 * 1024;

describe('pacing', () => {
  it('paces a large image by the channel buffer and lets the paste go only once the clip has left', async () => {
    const image = new Uint8Array(3 * 1024 * 1024).fill(7);
    const total = Math.ceil(image.length / CHUNK);
    const h = attached({ buffering: true });

    pasteWith(h, { image });
    await flush();

    // it stopped once more than 1 MiB was waiting, keystroke still held.
    expect(h.sent.length).toBeGreaterThan(0);
    expect(h.sent.length).toBeLessThan(total);
    expect(h.channel.bufferedAmount).toBeGreaterThan(1024 * 1024);
    expect(h.forwarded).toHaveLength(0);

    while (h.sent.length < total) {
      h.channel.drain();
      await flush();
    }
    // every chunk is handed over, but the tail is still in the buffer.
    expect(h.forwarded).toHaveLength(0);

    h.channel.drain();
    await flush();
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
    expect(h.order.at(-1)).toBe('key');
    expect(JSON.parse(h.sent[0]) as ClipboardMessage).toMatchObject({
      fmt: 'png',
      chunk: 0,
      chunks: total,
      totalBytes: image.length,
    });
  });

  it('holds the paste through a low-buffer event that no longer describes the buffer', async () => {
    const h = attached({ buffering: true });

    pasteWith(h, { text: 'queued' });
    await flush();
    expect(h.sent).toHaveLength(1);

    // a crossing the browser queued under an earlier threshold, landing late.
    h.channel.dispatchEvent(new Event('bufferedamountlow'));
    await flush();
    expect(h.forwarded).toHaveLength(0);

    h.channel.drain();
    await flush();
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('gives up on a clip whose channel never drains, and pastes nothing rather than what was there before', async () => {
    jest.useFakeTimers();
    try {
      const h = attached({ buffering: true });

      pasteWith(h, { image: new Uint8Array(3 * 1024 * 1024) });
      h.stage.dispatchEvent(key('KeyV', 'keyup', { key: 'v', ctrlKey: true }));
      h.stage.dispatchEvent(key('ControlLeft', 'keyup', { key: 'Control' }));
      h.stage.dispatchEvent(key('Enter'));
      await jest.advanceTimersByTimeAsync(0);
      const sentBefore = h.sent.length;
      expect(h.forwarded).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(h.sent.length).toBe(sentBefore);
      // the releases still go, or the host holds the ctrl for good
      expect(h.forwarded.map((event) => `${event.code}:${event.type}`)).toEqual([
        'KeyV:keyup',
        'ControlLeft:keyup',
      ]);
      expect(paste(h)).toEqual({ failed: expect.stringMatching(/did not reach the machine/) });
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends one clip at a time, so a later paste lands after the one still going', async () => {
    const image = new Uint8Array(3 * 1024 * 1024);
    const h = attached({ buffering: true });

    h.stage.dispatchEvent(pasteEvent({ image }));
    await flush();
    h.stage.dispatchEvent(pasteEvent({ text: 'pasted after' }));
    await flush();

    while (h.channel.bufferedAmount > 0) {
      h.channel.drain();
      await flush();
    }
    const sequences = h.sent.map((payload) => (JSON.parse(payload) as ClipboardMessage).seq);
    expect(sequences).toEqual([...Array(Math.ceil(image.length / CHUNK)).fill(1), 2]);
    expect(atob((JSON.parse(h.sent.at(-1)!) as ClipboardMessage).data)).toBe('pasted after');
  });
});

describe('what the bar says of a paste', () => {
  it('is how far a slow one is, and nothing of a quick one', async () => {
    jest.useFakeTimers();
    try {
      const h = attached({ buffering: true });
      pasteWith(h, { text: 'quick' });
      await jest.advanceTimersByTimeAsync(400);
      expect(paste(h)).toBeNull();
      h.channel.drain();
      await jest.advanceTimersByTimeAsync(0);

      pasteWith(h, { image: new Uint8Array(3 * 1024 * 1024) });
      await jest.advanceTimersByTimeAsync(600);
      expect(paste(h)).toEqual({ percent: 0 });
      h.channel.drain();
      await jest.advanceTimersByTimeAsync(0);
      expect(paste(h)).toEqual({ percent: expect.any(Number) });
      expect((paste(h) as { percent: number }).percent).toBeGreaterThan(10);

      while (h.channel.bufferedAmount > 0) {
        h.channel.drain();
        await jest.advanceTimersByTimeAsync(0);
      }
      expect(paste(h)).toBeNull();
      expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV', 'KeyV']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is that an image over the cap is too big, and it is not pasted', async () => {
    const h = attached();
    pasteWith(h, { image: new Uint8Array(15 * 1024 * 1024 + 1) });
    await flush();
    expect(h.sent).toHaveLength(0);
    expect(h.forwarded).toHaveLength(0);
    expect(paste(h)).toEqual({ failed: expect.stringMatching(/too big/) });

    pasteWith(h, { text: 'small enough' });
    await flush();
    expect(paste(h)).toBeNull();
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });
});

describe('a large clip to a host that takes it through the room', () => {
  const helloHost = (clipRoom?: boolean): ControlChannelMessage =>
    ({
      t: 'hello-host',
      codec: 'h264',
      width: 1920,
      height: 1080,
      displays: [{ index: 0, width: 1920, height: 1080, primary: true }],
      streamerEpoch: 1,
      protocolVersion: 1,
      clipboardReads: true,
      ...(clipRoom === undefined ? {} : { clipRoom }),
    }) as ControlChannelMessage;

  const makeRoom = () => {
    const outcomes: PromiseWithResolvers<boolean>[] = [];
    const made = {
      send: jest.fn((_clip: RoomClip) => {
        const outcome = Promise.withResolvers<boolean>();
        outcomes.push(outcome);
        return outcome.promise;
      }),
      got: jest.fn(),
      done: jest.fn(),
      close: jest.fn(),
    };
    jest.mocked(createClipRoom).mockReturnValue(made);
    return { ...made, next: () => outcomes.shift()! };
  };

  const image = new Uint8Array(100_000).fill(7);

  it('goes through it, and its keystroke waits for the host to have it', async () => {
    const room = makeRoom();
    const h = attached();
    h.deliver(helloHost(true));
    pasteWith(h, { image });
    await flush();
    expect(room.send).toHaveBeenCalledWith({ seq: 1, fmt: 'png', bytes: image }, expect.any(Function));
    expect(h.sent).toHaveLength(0);
    expect(h.forwarded).toHaveLength(0);

    room.next().resolve(true);
    await flush();
    expect(h.sent).toHaveLength(0);
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('is told what the host says of it, and ends with the session', () => {
    const room = makeRoom();
    const h = harness();
    h.deliver(helloHost(true));
    h.deliver({ t: 'clip-got', seq: 2, bytes: 46_080 });
    h.deliver({ t: 'clip-done', seq: 2, ok: true });
    expect(room.got).toHaveBeenCalledWith(2, 46_080);
    expect(room.done).toHaveBeenCalledWith(2, true);
    h.detach();
    expect(room.close).toHaveBeenCalled();
  });

  it.each([
    ['fails', (outcome: PromiseWithResolvers<boolean>) => outcome.resolve(false)],
    ['throws', (outcome: PromiseWithResolvers<boolean>) => outcome.reject(new Error('no crypto'))],
  ])('goes on swoop-control where the room %s, and the next one does not try it first', async (_name, settle) => {
    const room = makeRoom();
    const h = attached();
    h.deliver(helloHost(true));
    pasteWith(h, { image });
    await flush();
    settle(room.next());
    await flush();
    expect(h.sent).toHaveLength(7);
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);

    pasteWith(h, { image: image.map(() => 8) });
    await flush();
    expect(room.send).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(14);
  });

  it.each([
    ['an older host', undefined, image],
    ['a small clip', true, image.subarray(0, 64 * 1024)],
  ])('is not how %s goes', async (_name, clipRoom, bytes) => {
    const room = makeRoom();
    const h = attached();
    h.deliver(helloHost(clipRoom));
    pasteWith(h, { image: Uint8Array.from(bytes) });
    await flush();
    expect(room.send).not.toHaveBeenCalled();
    expect(h.sent.length).toBeGreaterThan(0);
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });
});

describe('a large copy from a host that sends it through the signaling room', () => {
  const hello = (clips?: boolean) => ({ type: 'hello', clips }) as SignalingMessage;
  const helloHost = {
    t: 'hello-host',
    codec: 'h264',
    width: 1920,
    height: 1080,
    displays: [],
    streamerEpoch: 1,
    protocolVersion: 1,
    clipRoom: true,
  } as ControlChannelMessage;
  const clipKey = (seq: number, totalBytes = 100_000): ControlChannelMessage => ({
    t: 'clip-key',
    seq,
    fmt: 'png',
    totalBytes,
    key: 'a key',
  });

  const arrivals: { take: jest.Mock; say: jest.Mock; close: jest.Mock; whole(bytes: Uint8Array): void }[] = [];
  const texts: string[] = [];
  const images: number[] = [];
  beforeEach(() => {
    arrivals.length = 0;
    texts.length = 0;
    images.length = 0;
    jest.mocked(receiveClip).mockReset();
    jest.mocked(receiveClip).mockImplementation((_clip, _tell, onWhole) => {
      const arrival = { take: jest.fn(), say: jest.fn(), close: jest.fn(), whole: onWhole };
      arrivals.push(arrival);
      return arrival;
    });
    Object.assign(globalThis, {
      ClipboardItem: class {
        constructor(readonly parts: Record<string, Blob>) {}
      },
    });
    withClipboard({
      writeText: async (text: string) => void texts.push(text),
      write: async ([item]: ClipboardItems) => {
        images.push((item as unknown as { parts: Record<string, Blob> }).parts['image/png'].size);
      },
    });
  });

  it.each([
    ['is asked for', true, ['{"t":"clip-room"}']],
    ['is not asked for where the room carries none', undefined, []],
  ])('%s', (_name, clips, asked) => {
    const h = attached();
    h.signal(hello(clips));
    h.deliver(helloHost);
    expect(h.sent).toEqual(asked);
  });

  it('lands in the clipboard, and a paste of it is not sent back', async () => {
    const h = attached();
    h.deliver(clipKey(1));
    const chunk = { type: 'clip', seq: 1, chunk: 0, data: 'sealed' } as SignalingMessage;
    h.signal(chunk);
    expect(arrivals[0].take).toHaveBeenCalledWith(chunk);
    // a new socket: the host hears what is here, and goes on from there
    h.signal(hello(true));
    expect(arrivals[0].say).toHaveBeenCalledTimes(1);

    const image = new Uint8Array(100_000).fill(7);
    arrivals[0].whole(image);
    await flush();
    expect(images).toEqual([100_000]);

    pasteWith(h, { image });
    await flush();
    expect(h.sent).toHaveLength(0);
    expect(h.forwarded.map((event) => event.code)).toEqual(['KeyV']);
  });

  it('gives way to a newer one, and neither it nor one that is here already is written after that', async () => {
    const h = attached();
    const text = (seq: number, data: string) => h.deliver({ ...fromHost(data), seq });
    h.deliver(clipKey(1));
    text(2, 'copied while the image was on its way');
    await flush();
    expect(arrivals[0].close).toHaveBeenCalled();
    expect(texts).toEqual(['copied while the image was on its way']);

    // the host sends one again on the session when another viewer has missed it
    text(2, 'copied while the image was on its way');
    text(1, 'older');
    h.deliver(clipKey(1));
    await flush();
    expect(texts).toHaveLength(1);
    expect(arrivals).toHaveLength(1);
  });

  it('comes on the session where the room did not get it here', async () => {
    const h = attached();
    h.deliver(clipKey(1));
    h.deliver({ ...fromHost('the same copy'), seq: 1 });
    await flush();
    expect(arrivals[0].close).toHaveBeenCalled();
    expect(texts).toEqual(['the same copy']);
  });

  it('is refused above the cap, before there is room made for it', () => {
    const h = attached();
    h.deliver(clipKey(1, 15 * 1024 * 1024 + 1));
    expect(receiveClip).not.toHaveBeenCalled();
    expect(h.sent).toEqual(['{"t":"clip-done","seq":1,"ok":false}']);
  });

  it('ends with the session', () => {
    const h = harness();
    h.deliver(clipKey(1));
    h.detach();
    expect(arrivals[0].close).toHaveBeenCalled();
  });
});

describe('applying the host clipboard', () => {
  it('writes inside the next user activation when the first attempt is refused', async () => {
    const writes: string[] = [];
    let allowed = false;
    withClipboard({
      writeText: (text: string) => {
        if (!allowed) return Promise.reject(new DOMException('denied', 'NotAllowedError'));
        writes.push(text);
        return Promise.resolve();
      },
    });
    const h = attached();

    h.deliver(fromHost('copied on the machine'));
    await flush();
    expect(writes).toHaveLength(0);

    // the gesture: the write is issued from the handler itself, which is what
    // keeps it inside the activation window.
    allowed = true;
    h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(writes).toEqual(['copied on the machine']);

    // and it is not written twice on the next gesture.
    h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(writes).toEqual(['copied on the machine']);
  });

  it('writes a clip the browser accepts straight away', async () => {
    const writes: string[] = [];
    withClipboard({
      writeText: (text: string) => {
        writes.push(text);
        return Promise.resolve();
      },
    });
    const h = attached();

    h.deliver(fromHost('straight through'));
    await flush();
    expect(writes).toEqual(['straight through']);
  });

  it('reassembles a chunked transfer and ignores a chunk that does not fit it', async () => {
    const writes: string[] = [];
    withClipboard({
      writeText: (text: string) => {
        writes.push(text);
        return Promise.resolve();
      },
    });
    const h = attached();

    const whole = 'a longer clipboard, in two chunks';
    const first = whole.slice(0, 10);
    const second = whole.slice(10);
    const frame = (chunk: number, data: string): ClipboardMessage => ({
      t: 'clip',
      dir: 'to-viewer',
      fmt: 'text',
      seq: 4,
      chunk,
      chunks: 2,
      totalBytes: whole.length,
      data: btoa(data),
    });

    h.deliver(frame(0, first));
    await flush();
    expect(writes).toHaveLength(0);
    h.deliver(frame(1, second));
    await flush();
    expect(writes).toEqual([whole]);

    // a tail with no transfer open is dropped rather than written.
    h.deliver(frame(1, second));
    await flush();
    expect(writes).toEqual([whole]);
  });

  it('ignores a to-host clip and anything that is not clipboard traffic', async () => {
    const writes: string[] = [];
    withClipboard({
      writeText: (text: string) => {
        writes.push(text);
        return Promise.resolve();
      },
    });
    const h = attached();

    h.deliver({ ...fromHost('our own push'), dir: 'to-host' });
    h.deliver({ t: 'idr' });
    await flush();
    expect(writes).toHaveLength(0);
  });
});

describe('the host clipboard status', () => {
  it('reads true until hello-host says the machine cannot read its own clipboard', () => {
    const h = attached();
    const store = swoopClipboard(h.session);
    expect(store?.get()).toBe(true);
    const changed = jest.fn();
    store?.subscribe(changed);

    h.deliver({
      t: 'hello-host',
      codec: 'h264',
      width: 1920,
      height: 1080,
      displays: [],
      streamerEpoch: 0,
      protocolVersion: 1,
      clipboardReads: false,
    });

    expect(store?.get()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe('a copy the browser refuses', () => {
  it('is reported as held until a gesture takes it', async () => {
    let allowed = false;
    withClipboard({
      writeText: () => (allowed ? Promise.resolve() : Promise.reject(new DOMException('denied', 'NotAllowedError'))),
    });
    const h = attached();
    const store = swoopClipboard(h.session);
    const changed = jest.fn();
    store?.subscribe(changed);
    expect(store?.held()).toBe(false);

    h.deliver(fromHost('copied on the machine'));
    await flush();
    expect(store?.held()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);

    // a second refusal is the same state, and says nothing new.
    h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(store?.held()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);

    allowed = true;
    h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(store?.held()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('is not reported by a browser that has no clipboard to write to', async () => {
    withClipboard(undefined as unknown as Partial<Clipboard>);
    const h = attached();

    h.deliver(fromHost('copied on the machine'));
    await flush();
    expect(swoopClipboard(h.session)?.held()).toBe(false);
  });
});

describe('a session tab behind another', () => {
  it('drops what the machine copies: nothing written, and nothing held for when it comes to front', async () => {
    const writes: string[] = [];
    withClipboard({
      writeText: (text: string) => {
        writes.push(text);
        return Promise.resolve();
      },
    });
    const front = { value: false };
    const h = harness({ front });
    detaches.push(h);
    const store = swoopClipboard(h.session);
    const changed = jest.fn();
    store?.subscribe(changed);

    h.deliver(fromHost('copied while behind'));
    await flush();
    expect(writes).toHaveLength(0);
    expect(store?.held()).toBe(false);
    expect(changed).not.toHaveBeenCalled();

    front.value = true;
    h.stage.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(writes).toHaveLength(0);

    // in front, the next copy is written as ever
    h.deliver(fromHost('copied in front'));
    await flush();
    expect(writes).toEqual(['copied in front']);
  });
});

describe('a copy made on one machine and pasted into another', () => {
  const tabs = (): { from: Harness; to: Harness } => {
    const from = harness({ front: { value: true } });
    const to = harness({ front: { value: false } });
    detaches.push(from, to);
    return { from, to };
  };
  const switchTabs = ({ from, to }: { from: Harness; to: Harness }): void => {
    from.bring(false);
    to.bring(true);
  };
  /** what of it is not the host's answers: the clips pushed to it, as text. */
  const pushed = (h: Harness): string[] =>
    h.sent
      .map((message) => JSON.parse(message) as ClipboardMessage)
      .filter((message) => message.t === 'clip')
      .map((message) => atob(message.data));
  /** the first of two chunks, and the second. */
  const halves = (data: string): ClipboardMessage[] => {
    const whole = fromHost(data);
    const half = data.length / 2;
    return [0, 1].map((chunk) => ({ ...whole, chunk, chunks: 2, data: btoa(data.slice(chunk * half, (chunk + 1) * half)) }));
  };
  const refuse = () => withClipboard({ writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) });
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('is what the other machine gets while the browser has refused it, not the older one it hands over', async () => {
    refuse();
    const pair = tabs();
    pair.from.deliver(fromHost('from the other machine'));
    await flush();
    switchTabs(pair);
    expect(swoopClipboard(pair.to.session)?.held()).toBe(true);

    pasteWith(pair.to, { text: 'what this computer had before' });
    await flush();
    expect(pushed(pair.to)).toEqual(['from the other machine']);
    expect(pair.to.order).toEqual(['clip', 'key']);
  });

  it('goes to the clipboard on a click anywhere on the page, the tab it is switched with included', async () => {
    refuse();
    const pair = tabs();
    pair.from.deliver(fromHost('from the other machine'));
    await flush();
    const writes: string[] = [];
    withClipboard({ writeText: async (text: string) => void writes.push(text) });
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flush();
    expect(writes).toEqual(['from the other machine']);

    // the clipboard has it, so what the browser hands over is the newest again
    switchTabs(pair);
    pasteWith(pair.to, { text: 'copied here since' });
    await flush();
    expect(pushed(pair.to)).toEqual(['copied here since']);
  });

  it('is waited for when its tab went behind with it still on its way', async () => {
    const writes: string[] = [];
    withClipboard({ writeText: async (text: string) => void writes.push(text) });
    const pair = tabs();
    const [first, second] = halves('from the other machine');
    pair.from.deliver(first);
    switchTabs(pair);
    pasteWith(pair.to, { text: 'what this computer had before' });
    await wait(600);
    expect(pair.to.order).toEqual([]);
    expect(paste(pair.to)).toEqual({ percent: 0 });

    pair.from.deliver(second);
    await wait(100);
    expect(pushed(pair.to)).toEqual(['from the other machine']);
    expect(pair.to.order).toEqual(['clip', 'key']);
    expect(paste(pair.to)).toBeNull();
    expect(writes).toEqual(['from the other machine']);
  });

  it('is kept when it starts to come just after its tab went behind, and not long after', async () => {
    const writes: string[] = [];
    withClipboard({ writeText: async (text: string) => void writes.push(text) });
    const pair = tabs();
    switchTabs(pair);
    pair.from.deliver(fromHost('copied just before the switch'));
    await flush();
    expect(writes).toEqual(['copied just before the switch']);

    const later = performance.now() + 6000;
    const clock = jest.spyOn(performance, 'now').mockReturnValue(later);
    pair.from.deliver(fromHost('copied by someone else since'));
    await flush();
    clock.mockRestore();
    expect(writes).toHaveLength(1);
  });

  it('pastes nothing, and says so, when its machine goes with it still on its way', async () => {
    const pair = tabs();
    pair.from.deliver(halves('from the other machine')[0]);
    switchTabs(pair);
    pasteWith(pair.to, { text: 'what this computer had before' });
    pair.from.detach();
    await wait(100);
    expect(pair.to.order).toEqual([]);
    expect(paste(pair.to)).toEqual({ failed: expect.stringContaining('did not reach the machine') });
  });

  it('is not waited for once nothing more of it has come in a while', async () => {
    const pair = tabs();
    pair.from.deliver(halves('from the other machine')[0]);
    switchTabs(pair);
    const clock = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 11_000);
    pasteWith(pair.to, { text: 'copied here since' });
    await flush();
    clock.mockRestore();
    expect(pushed(pair.to)).toEqual(['copied here since']);
  });

  it('pastes on its own machine at once, with nothing pushed over it', async () => {
    const h = attached();
    h.deliver(halves('copied on the host')[0]);
    pasteWith(h, { text: 'what this computer had before' });
    await flush();
    expect(h.order).toEqual(['key']);
  });
});
