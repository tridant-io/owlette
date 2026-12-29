/** @jest-environment node */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClipRoom, receiveClip, ROOM_CHUNK_BYTES, sealChunk, type ClipRoom } from '@/lib/swoop/clipRoom';
import { MAX_SIGNALING_BYTES, type ControlMessage, type SignalClip } from '@/lib/swoop/protocol';
import type { SwoopSocket } from '@/lib/swoop/signaling';

const KEY: ControlMessage['t'] = 'clip-key';

/** the room and the host behind it: opens what the page sealed and says what it holds. */
class Host {
  readonly socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string) => {
      this.frames.push(frame);
      this.work = this.work.then(() => this.take(frame));
    },
  } as unknown as SwoopSocket & { readyState: number; bufferedAmount: number };
  readonly frames: string[] = [];
  readonly held: Uint8Array[] = [];
  announced: Extract<ControlMessage, { t: 'clip-key' }> | null = null;
  /** chunks it takes before it goes quiet. */
  takes = Infinity;
  room: ClipRoom;
  private work: Promise<void> = Promise.resolve();

  constructor(socket: () => Promise<SwoopSocket | null> = async () => this.socket) {
    this.room = createClipRoom({
      socket,
      announce: (message) => {
        this.announced = message;
        if (this.takes > 0) this.room.got(message.seq, 0);
      },
    });
  }

  private async take(frame: string): Promise<void> {
    if (this.held.length >= this.takes) return;
    const { type, seq, chunk, data } = JSON.parse(frame) as { type: string; seq: number; chunk: number; data: string };
    expect(type).toBe('clip');
    if (chunk < this.held.length) return;
    expect(chunk).toBe(this.held.length);
    const key = await crypto.subtle.importKey('raw', Buffer.from(this.announced!.key, 'base64'), 'AES-GCM', false, ['decrypt']);
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(chunk, 8);
    this.held.push(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, Buffer.from(data, 'base64'))));
    const bytes = this.held.reduce((sum, part) => sum + part.length, 0);
    if (bytes === this.announced!.totalBytes) this.room.done(seq, true);
    else this.room.got(seq, bytes);
  }
}

const image = (bytes: number): Uint8Array => Uint8Array.from({ length: bytes }, (_, at) => at % 251);

it('takes a clip to the host whole, sealed, and says how much of it is there', async () => {
  const host = new Host();
  const bytes = image(ROOM_CHUNK_BYTES * 3 + 5);
  const shares: number[] = [];
  expect(await host.room.send({ seq: 4, fmt: 'png', bytes }, (share) => shares.push(share))).toBe(true);
  expect(host.announced).toEqual({ t: KEY, seq: 4, fmt: 'png', totalBytes: bytes.length, key: expect.any(String) });
  expect(Buffer.concat(host.held).equals(Buffer.from(bytes))).toBe(true);
  expect(host.frames).toHaveLength(4);
  for (const frame of host.frames) {
    // what the room adds to it, `from` a 64-character id among it, has to fit too
    expect(frame.length).toBeLessThan(MAX_SIGNALING_BYTES - 256);
    expect(frame).not.toContain(host.announced!.key);
  }
  expect(shares).toEqual([...shares].sort((a, b) => a - b));
  expect(shares.at(-1)).toBeLessThan(1);
});

it('never seals two clips with one key', async () => {
  const host = new Host();
  await host.room.send({ seq: 1, fmt: 'png', bytes: image(9) }, () => {});
  const first = host.announced!.key;
  host.held.length = 0;
  await host.room.send({ seq: 2, fmt: 'png', bytes: image(9) }, () => {});
  expect(host.announced!.key).not.toBe(first);
});

it('seals and opens the golden clip as the host does', async () => {
  const path = join(__dirname, '../../../../agent/swoop/testdata/protocol/signaling/signal-clip.json');
  const { key: raw, plain, message } = JSON.parse(readFileSync(path, 'utf8')) as {
    key: string;
    plain: string;
    message: SignalClip;
  };
  const bytes = Uint8Array.from(Buffer.from(plain, 'base64'));
  const key = await crypto.subtle.importKey('raw', Buffer.from(raw, 'base64'), 'AES-GCM', false, ['encrypt']);
  expect(await sealChunk(key, 0, bytes)).toBe(message.data);

  const opened = await new Promise((resolve) => {
    const clip = { t: 'clip-key' as const, seq: message.seq, fmt: 'png' as const, totalBytes: bytes.length, key: raw };
    receiveClip(clip, () => {}, resolve).take(message);
  });
  expect(opened).toEqual(bytes);
});

it('waits while the socket is full, so a restart gets its offer out', async () => {
  const host = new Host();
  host.socket.bufferedAmount = 8 * MAX_SIGNALING_BYTES;
  const sent = host.room.send({ seq: 1, fmt: 'png', bytes: image(9) }, () => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(host.frames).toHaveLength(0);
  host.socket.bufferedAmount = 0;
  expect(await sent).toBe(true);
});

it('carries on over the next socket from what the host holds when the room closes one', async () => {
  const sockets: SwoopSocket[] = [];
  const host = new Host(async () => sockets.shift() ?? null);
  const first = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string) => {
      if (host.frames.length < 2) host.socket.send(frame);
      else first.readyState = 3;
    },
  };
  sockets.push(first as unknown as SwoopSocket, host.socket);
  const bytes = image(ROOM_CHUNK_BYTES * 5);
  expect(await host.room.send({ seq: 1, fmt: 'png', bytes }, () => {})).toBe(true);
  expect(Buffer.concat(host.held).equals(Buffer.from(bytes))).toBe(true);
});

describe('gives up, for the clip to go the other way,', () => {
  const clip = { seq: 1, fmt: 'png' as const, bytes: image(ROOM_CHUNK_BYTES * 3) };

  it('at once without a socket, and when the host refuses it', async () => {
    expect(await new Host(async () => null).room.send(clip, () => {})).toBe(false);
    const host = new Host();
    host.takes = 0;
    const sent = host.room.send(clip, () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    host.room.done(1, false);
    expect(await sent).toBe(false);
    expect(host.frames).toHaveLength(0);
  });

  it('when the socket goes and there is no other, or the session ends', async () => {
    const sockets: SwoopSocket[] = [];
    const host = new Host(async () => sockets.shift() ?? null);
    sockets.push(host.socket);
    host.takes = 1;
    const sent = host.room.send(clip, () => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    host.socket.readyState = 3;
    expect(await sent).toBe(false);

    const ended = new Host();
    ended.takes = 1;
    const cut = ended.room.send(clip, () => {});
    ended.room.close();
    expect(await cut).toBe(false);
  });

  it.each([0, 1])('six seconds after the host took its last chunk (%i)', async (takes) => {
    const host = new Host();
    host.takes = takes;
    const from = performance.now();
    expect(await host.room.send(clip, () => {})).toBe(false);
    expect(performance.now() - from).toBeGreaterThan(5900);
  }, 10_000);
});

describe('a copy from the host', () => {
  const RAW = Buffer.alloc(32, 7);

  /** the page's side of one copy of `bytes`, what it told the host, and the frames that carry it. */
  async function arriving(bytes: Uint8Array) {
    const key = await crypto.subtle.importKey('raw', RAW, 'AES-GCM', false, ['encrypt']);
    const frame = async (chunk: number, part?: Uint8Array): Promise<SignalClip> => {
      const at = chunk * ROOM_CHUNK_BYTES;
      const plain = part ?? bytes.subarray(at, at + ROOM_CHUNK_BYTES);
      return { type: 'clip', seq: 3, chunk, data: await sealChunk(key, chunk, Uint8Array.from(plain)) };
    };
    const told: string[] = [];
    const whole: Uint8Array[] = [];
    const clip = receiveClip(
      { t: 'clip-key', seq: 3, fmt: 'png', totalBytes: bytes.length, key: RAW.toString('base64') },
      (message) => told.push(message.t === 'clip-got' ? `got ${message.bytes}` : `done ${message.ok}`),
      (copy) => whole.push(copy),
    );
    return { clip, frame, told, whole };
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  it('says how much of it is here, and passes over what it holds or cannot place', async () => {
    const bytes = image(ROOM_CHUNK_BYTES * 2 + 5);
    const { clip, frame, told, whole } = await arriving(bytes);
    clip.take(await frame(0));
    clip.take(await frame(0));
    clip.take(await frame(2));
    clip.take({ ...(await frame(1)), seq: 2 });
    await settle();
    expect(told).toEqual(['got 0', 'got 46080']);

    clip.say();
    clip.take(await frame(1));
    clip.take(await frame(2));
    await settle();
    clip.say();
    expect(told).toEqual(['got 0', 'got 46080', 'got 46080', 'got 92160', 'done true']);
    expect(whole).toEqual([bytes]);
  });

  it('is given up on at a chunk that does not open, or is not as long as it should be', async () => {
    const bytes = image(ROOM_CHUNK_BYTES * 2);
    const forged = await arriving(bytes);
    // sealed as the next chunk, so not with this one's nonce
    forged.clip.take({ ...(await forged.frame(1)), chunk: 0 });
    forged.clip.take(await forged.frame(0));
    await settle();
    expect(forged.told).toEqual(['got 0', 'done false']);

    const short = await arriving(bytes);
    short.clip.take(await short.frame(0, bytes.subarray(0, 9)));
    await settle();
    expect(short.told).toEqual(['got 0', 'done false']);
    expect([...forged.whole, ...short.whole]).toEqual([]);
  });

  it('says nothing more once it is closed', async () => {
    const { clip, frame, told, whole } = await arriving(image(9));
    await settle();
    clip.take(await frame(0));
    clip.close();
    clip.say();
    await settle();
    expect(told).toEqual(['got 0']);
    expect(whole).toEqual([]);
  });
});
