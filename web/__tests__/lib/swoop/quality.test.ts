/**
 * @jest-environment jsdom
 */
import type { SwoopSession } from '@/lib/swoop/features';
import { encodeControlMessage } from '@/lib/swoop/protocol';
import { attach, NO_CEILING, readCeiling, TOUCH_AUTO_KBPS, writeCeiling } from '@/lib/swoop/quality';

const HELLO = encodeControlMessage({
  t: 'hello-host',
  codec: 'h264',
  width: 1920,
  height: 1080,
  displays: [{ index: 0, width: 1920, height: 1080, primary: true }],
  streamerEpoch: 1,
  protocolVersion: 1,
});

/** a session on one machine, its control channel, and what went out on it. */
function connect(machineId = 'machine-1') {
  const sent: unknown[] = [];
  let deliver: (data: unknown) => void = () => {};
  const session = {
    siteId: 'site-1',
    machineId,
    send: (_label: string, data: string) => sent.push(JSON.parse(data)) > 0,
    onChannelMessage: (_label: string, handler: (data: unknown) => void) => {
      deliver = handler;
      return () => {
        deliver = () => {};
      };
    },
  } as unknown as SwoopSession;
  const detach = attach(session);
  return { sent, detach, say: (data: unknown) => deliver(data) };
}

const touch = (coarse: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: coarse && query === '(pointer: coarse)' })) as never;
};

beforeEach(() => {
  sessionStorage.clear();
  touch(false);
});

describe('the limits a tab keeps for a machine', () => {
  it('tells the next session what was chosen, once the machine says hello', () => {
    writeCeiling('site-1', 'machine-1', { bandwidth: 5_000, resolution: '1080p', fps: 30 });
    const { sent, say, detach } = connect();
    expect(sent).toEqual([]);
    say(HELLO);
    expect(sent).toEqual([{ t: 'quality', preset: '1080p', maxBitrateKbps: 5_000, maxFps: 30 }]);
    detach();
    say(HELLO);
    expect(sent).toHaveLength(1);
  });

  it('says nothing where nothing was chosen, or was chosen for another machine', () => {
    writeCeiling('site-1', 'machine-2', { bandwidth: 5_000, resolution: 'native', fps: 60 });
    const { sent, say } = connect();
    say(HELLO);
    say('not a control message');
    expect(sent).toEqual([]);
  });

  it('asks for less than a retina display gets on a touch screen, unless a rate was chosen', () => {
    touch(true);
    const auto = connect();
    auto.say(HELLO);
    expect(auto.sent).toEqual([{ t: 'quality', preset: 'native', maxBitrateKbps: TOUCH_AUTO_KBPS, maxFps: 60 }]);

    writeCeiling('site-1', 'machine-1', { ...NO_CEILING, bandwidth: 80_000 });
    const chosen = connect();
    chosen.say(HELLO);
    expect(chosen.sent).toEqual([{ t: 'quality', preset: 'native', maxBitrateKbps: 80_000, maxFps: 60 }]);
  });

  it('reads auto from storage that is empty, foreign or refused', () => {
    expect(readCeiling('site-1', 'machine-1')).toEqual(NO_CEILING);
    for (const stored of ['{', 'null', '7', '{"bandwidth":"5000","resolution":1080,"fps":null}']) {
      sessionStorage.setItem('owlette.swoop.quality/site-1/machine-1', stored);
      expect(readCeiling('site-1', 'machine-1')).toEqual(NO_CEILING);
    }
  });
});
