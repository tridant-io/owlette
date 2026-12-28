/** @jest-environment node */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClipRoom, ROOM_CHUNK_BYTES, sealChunk, type ClipRoom } from '@/lib/swoop/clipRoom';
import { MAX_SIGNALING_BYTES, type ControlMessage } from '@/lib/swoop/protocol';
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

it('seals the golden clip as the host opens it', async () => {
  const path = join(__dirname, '../../../../agent/swoop/testdata/protocol/signaling/signal-clip.json');
  const vector = JSON.parse(readFileSync(path, 'utf8')) as { key: string; plain: string; message: { data: string } };
  const key = await crypto.subtle.importKey('raw', Buffer.from(vector.key, 'base64'), 'AES-GCM', false, ['encrypt']);
  expect(await sealChunk(key, 0, Uint8Array.from(Buffer.from(vector.plain, 'base64')))).toBe(vector.message.data);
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
