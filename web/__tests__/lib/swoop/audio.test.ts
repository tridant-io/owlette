/**
 * @jest-environment jsdom
 */

import { attach, swoopAudio } from '@/lib/swoop/audio';
import type { SwoopSession } from '@/lib/swoop/features';

// jsdom has no MediaStream, and plays no media
class FakeMediaStream {
  constructor(readonly tracks: unknown[]) {}
}
Object.assign(globalThis, { MediaStream: FakeMediaStream });

interface Harness {
  session: SwoopSession;
  /** every `swoop-control` payload the feature sent, decoded. */
  sent: unknown[];
  /** the host sends its audio track. */
  track(): void;
  /** the tabs host brings this session's tab to front, or sends it behind. */
  toFront(active: boolean): void;
  element(): HTMLAudioElement;
  detach(): void;
}

let play: jest.SpyInstance;
let elements: HTMLAudioElement[];

beforeEach(() => {
  elements = [];
  play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    elements.push(this as HTMLAudioElement);
    return Promise.resolve();
  });
  jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

function harness(active = true): Harness {
  const connection = new EventTarget();
  const sent: unknown[] = [];
  const listeners = new Set<(active: boolean) => void>();
  let front = active;

  const session = {
    peer: { connection },
    send: (label: string, data: string) => {
      if (label === 'swoop-control') sent.push(JSON.parse(data));
      return true;
    },
    isActive: () => front,
    onActive: (listener: (active: boolean) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as SwoopSession;

  const detach = attach(session);
  return {
    session,
    sent,
    track: () => connection.dispatchEvent(Object.assign(new Event('track'), { track: { kind: 'audio' } })),
    toFront: (next) => {
      front = next;
      for (const listener of listeners) listener(next);
    },
    element: () => elements[0],
    detach,
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const mute = (on: boolean) => ({ t: 'mute', on });

describe('a session tab behind another', () => {
  it('mutes sound the person had playing and tells the machine, then plays it again in front', async () => {
    const h = harness();
    h.track();
    const audio = swoopAudio(h.session)!;
    audio.toggle();
    expect(audio.state()).toBe('playing');
    h.sent.length = 0;

    h.toFront(false);
    expect(h.element().muted).toBe(true);
    expect(h.sent).toEqual([mute(true)]);
    // the person's choice is kept for when it comes back
    expect(audio.state()).toBe('playing');

    h.toFront(true);
    await flush();
    expect(h.element().muted).toBe(false);
    expect(h.sent).toEqual([mute(true), mute(false)]);
    expect(audio.state()).toBe('playing');
    h.detach();
  });

  it('shows muted when the browser refuses to play it again in front', async () => {
    const h = harness();
    h.track();
    const audio = swoopAudio(h.session)!;
    audio.toggle();
    h.toFront(false);

    play.mockImplementation(() => Promise.reject(new DOMException('not allowed', 'NotAllowedError')));
    h.toFront(true);
    await flush();
    expect(h.element().muted).toBe(true);
    expect(audio.state()).toBe('muted');
    h.detach();
  });

  it('keeps sound the person had muted muted in front, and tells the machine nothing more', () => {
    const h = harness();
    h.track();
    const audio = swoopAudio(h.session)!;

    h.toFront(false);
    expect(h.sent).toEqual([mute(true)]);
    h.toFront(true);
    expect(h.element().muted).toBe(true);
    expect(h.sent).toEqual([mute(true)]);
    expect(audio.state()).toBe('muted');
    h.detach();
  });

  it('says nothing to a machine that sends no sound', () => {
    const h = harness();
    h.toFront(false);
    h.toFront(true);
    expect(h.sent).toEqual([]);
    expect(swoopAudio(h.session)?.state()).toBe('unavailable');
    h.detach();
  });

  it('hears nothing more once detached', () => {
    const h = harness();
    h.track();
    h.detach();
    h.toFront(false);
    expect(h.sent).toEqual([]);
  });
});
