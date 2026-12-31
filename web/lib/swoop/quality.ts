/**
 * the upper limits this tab sets on one machine's picture: bandwidth,
 * resolution and frame rate. the streamer adapts below them.
 *
 * they go to the machine on PROTOCOL.md §5's `quality`, which lasts as long as
 * the session does. a reconnect used to put them back to auto, so 5 mbps chosen
 * on a phone's plan was 80 again after the first drop. they are kept beside the
 * codec choice (`codecStore.ts`), with its lifetime: a reload keeps them, a new
 * tab starts on auto.
 */

import type { SwoopDetach, SwoopSession } from '@/lib/swoop/features';
import { decodeControlMessage, encodeControlMessage } from '@/lib/swoop/protocol';

export interface SwoopCeiling {
  /** kbps on the wire; `0` is auto. */
  bandwidth: number;
  resolution: string;
  fps: number;
}

export const NO_CEILING: Readonly<SwoopCeiling> = Object.freeze({ bandwidth: 0, resolution: 'native', fps: 60 });

/**
 * what auto asks for on a phone or tablet. the streamer's own auto is 80 mbps
 * for a retina display, which such a screen cannot show the good of, and on the
 * machine's own wifi every bit of it crosses the same air twice.
 */
export const TOUCH_AUTO_KBPS = 20_000;

const key = (siteId: string, machineId: string) => `owlette.swoop.quality/${siteId}/${machineId}`;

export function readCeiling(siteId: string, machineId: string): SwoopCeiling {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key(siteId, machineId)) ?? '{}') as Partial<SwoopCeiling>;
    return {
      bandwidth: typeof stored.bandwidth === 'number' ? stored.bandwidth : NO_CEILING.bandwidth,
      resolution: typeof stored.resolution === 'string' ? stored.resolution : NO_CEILING.resolution,
      fps: typeof stored.fps === 'number' ? stored.fps : NO_CEILING.fps,
    };
  } catch {
    return NO_CEILING;
  }
}

export function writeCeiling(siteId: string, machineId: string, ceiling: SwoopCeiling): void {
  try {
    sessionStorage.setItem(key(siteId, machineId), JSON.stringify(ceiling));
  } catch {
    // unstorable: it holds for this session alone
  }
}

const onTouch = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

export function sendCeiling(session: SwoopSession, ceiling: SwoopCeiling): void {
  session.send(
    'swoop-control',
    encodeControlMessage({
      t: 'quality',
      preset: ceiling.resolution,
      maxBitrateKbps: ceiling.bandwidth || (onTouch() ? TOUCH_AUTO_KBPS : 0),
      maxFps: ceiling.fps,
    }),
  );
}

/** a new session starts at the machine's own defaults, so it is told once it says hello. */
export function attach(session: SwoopSession): SwoopDetach {
  return session.onChannelMessage('swoop-control', (data) => {
    const decoded = decodeControlMessage(data);
    if (!decoded.ok || decoded.value.t !== 'hello-host') return;
    const { bandwidth, resolution, fps } = readCeiling(session.siteId, session.machineId);
    const chosen = bandwidth !== 0 || resolution !== NO_CEILING.resolution || fps !== NO_CEILING.fps;
    if (chosen || onTouch()) sendCeiling(session, { bandwidth, resolution, fps });
  });
}
