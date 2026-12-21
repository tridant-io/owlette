/**
 * @jest-environment jsdom
 */

import { attach, swoopDisplays } from '@/lib/swoop/displays';
import type { SwoopSession } from '@/lib/swoop/features';
import type { FirstDisplay } from '@/lib/swoop/pickerDisplays';
import { encodeControlMessage, type ControlChannelMessage } from '@/lib/swoop/protocol';

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

/** the 0.8 box: a 1080p primary and a rotated 4k panel, advertised as the
 *  un-rotated texture the browser is actually handed. */
const ROSTER = [
  { index: 0, width: 1920, height: 1080, primary: true },
  { index: 1, width: 3840, height: 2160, primary: false },
];

const helloHost = (
  displays: typeof ROSTER,
): Extract<ControlChannelMessage, { t: 'hello-host' }> => ({
  t: 'hello-host',
  codec: 'h264',
  width: 1920,
  height: 1080,
  displays,
  streamerEpoch: 1,
  protocolVersion: 1,
});

interface Harness {
  session: SwoopSession;
  sent: string[];
  /** false once the data channel is treated as closed. */
  open: { value: boolean };
  deliver(frame: ControlChannelMessage): void;
  detach(): void;
}

/** `firstDisplay`: what a page of session tabs hands the session; left out, the session has none. */
function harness(options: { ctl?: boolean; firstDisplay?: FirstDisplay | null } = {}): Harness {
  const sent: string[] = [];
  const open = { value: true };
  let handler: ((data: unknown) => void) | null = null;

  const session = {
    ctl: options.ctl ?? true,
    firstDisplay: options.firstDisplay,
    send: (label: string, data: string) => {
      if (!open.value) return false;
      if (label === 'swoop-control') sent.push(data);
      return true;
    },
    onChannelMessage: (_label: string, incoming: (data: unknown) => void) => {
      handler = incoming;
      return () => {
        handler = null;
      };
    },
  } as unknown as SwoopSession;

  const detach = attach(session);
  return {
    session,
    sent,
    open,
    deliver: (frame) => handler?.(encodeControlMessage(frame)),
    detach,
  };
}

// ---------------------------------------------------------------------------

describe('swoop display selection', () => {
  it('has no roster until hello-host lands', () => {
    const h = harness();
    expect(swoopDisplays(h.session)?.get()).toEqual({ displays: [], selected: null });
    h.detach();
  });

  it('takes the roster from hello-host and starts on the primary', () => {
    const h = harness();
    h.deliver(helloHost(ROSTER));
    // the primary is what the host opens at startup, not a guess.
    expect(swoopDisplays(h.session)?.get()).toEqual({ displays: ROSTER, selected: 0 });
    h.detach();
  });

  it('ignores control traffic that is not a roster', () => {
    const h = harness();
    h.deliver(helloHost(ROSTER));
    h.deliver({ t: 'lease-ok', expiresAt: 1 });
    h.deliver({ t: 'idr' });
    expect(swoopDisplays(h.session)?.get().displays).toEqual(ROSTER);
    h.detach();
  });

  it('sends a display switch and notifies subscribers', () => {
    const h = harness();
    const seen: number[] = [];
    const store = swoopDisplays(h.session);
    const off = store?.subscribe(() => seen.push(store.get().selected ?? -1));
    h.deliver(helloHost(ROSTER));

    expect(store?.select(1)).toBe(true);
    expect(h.sent).toEqual([JSON.stringify({ t: 'display', index: 1 })]);
    expect(store?.get().selected).toBe(1);
    expect(seen).toEqual([0, 1]);
    off?.();
    h.detach();
  });

  it('refuses a display that is not in the roster', () => {
    const h = harness();
    h.deliver(helloHost(ROSTER));
    expect(swoopDisplays(h.session)?.select(7)).toBe(false);
    expect(h.sent).toEqual([]);
    h.detach();
  });

  // the host is the enforcement point and denies a gated control message from a
  // viewer without ctl; not sending it keeps the audit trail free of attempts
  // the ui made on the user's behalf.
  it('sends nothing at all for a view-only viewer', () => {
    const h = harness({ ctl: false });
    h.deliver(helloHost(ROSTER));
    expect(swoopDisplays(h.session)?.select(1)).toBe(false);
    expect(h.sent).toEqual([]);
    h.detach();
  });

  it('does not move the selection when the channel refused the switch', () => {
    const h = harness();
    h.deliver(helloHost(ROSTER));
    h.open.value = false;
    expect(swoopDisplays(h.session)?.select(1)).toBe(false);
    expect(swoopDisplays(h.session)?.get().selected).toBe(0);
    h.detach();
  });

  it('forgets the store on detach', () => {
    const h = harness();
    h.deliver(helloHost(ROSTER));
    h.detach();
    expect(swoopDisplays(h.session)).toBeNull();
  });
});

describe("the display a swoop picker card asked for (`?display=`)", () => {
  const SESSION = '/swoop/site-1/m1';
  const open = (query: string) => window.history.replaceState(null, '', `${SESSION}${query}`);
  const switches = (h: Harness) => h.sent.map((frame) => JSON.parse(frame));

  afterEach(() => open(''));

  it("is this viewer's first switch, the moment the roster lands", () => {
    open('?display=3840x2160');
    const h = harness();
    expect(h.sent).toEqual([]);
    h.deliver(helloHost(ROSTER));
    expect(switches(h)).toEqual([{ t: 'display', index: 1 }]);
    expect(swoopDisplays(h.session)?.get().selected).toBe(1);
    h.detach();
  });

  it('is taken out of the url as it is used, so a reconnect leaves the picture where it is', () => {
    open('?display=3840x2160&x=1');
    const first = harness();
    first.deliver(helloHost(ROSTER));
    expect(window.location.pathname + window.location.search).toBe(`${SESSION}?x=1`);
    first.detach();

    const again = harness();
    again.deliver(helloHost(ROSTER));
    expect(again.sent).toEqual([]);
    again.detach();
  });

  it('sends nothing for the primary display, which is where the host starts', () => {
    open('?display=1920x1080p');
    const h = harness();
    h.deliver(helloHost(ROSTER));
    expect(h.sent).toEqual([]);
    expect(window.location.search).toBe('');
    h.detach();
  });

  it('sends nothing when the roster has several displays it could mean, or none', () => {
    const twins = [
      { index: 0, width: 3840, height: 2160, primary: true },
      { index: 1, width: 3840, height: 2160, primary: false },
      { index: 2, width: 3840, height: 2160, primary: false },
    ];
    for (const asked of ['3840x2160', '1280x720', 'nonsense']) {
      open(`?display=${asked}`);
      const h = harness();
      h.deliver(helloHost(twins));
      expect(h.sent).toEqual([]);
      expect(swoopDisplays(h.session)?.get().selected).toBe(0);
      expect(window.location.search).toBe('');
      h.detach();
    }
  });

  it('sends nothing for a view-only viewer: whoever holds control chooses the display', () => {
    open('?display=3840x2160');
    const h = harness({ ctl: false });
    h.deliver(helloHost(ROSTER));
    expect(h.sent).toEqual([]);
    expect(swoopDisplays(h.session)?.get().selected).toBe(0);
    h.detach();
  });
});

describe('the display a page of session tabs hands the session', () => {
  const SESSION = '/swoop/site-1/m1';
  const FOUR_K: FirstDisplay = { width: 3840, height: 2160, primary: false };
  const switches = (h: Harness) => h.sent.map((frame) => JSON.parse(frame));

  afterEach(() => window.history.replaceState(null, '', SESSION));

  it('is the first switch, and the address is left alone', () => {
    window.history.replaceState(null, '', `${SESSION}?display=1920x1080p&x=1`);
    const h = harness({ firstDisplay: FOUR_K });
    h.deliver(helloHost(ROSTER));
    expect(switches(h)).toEqual([{ t: 'display', index: 1 }]);
    expect(window.location.pathname + window.location.search).toBe(`${SESSION}?display=1920x1080p&x=1`);

    // spent on the first roster, as the address's ask is
    h.sent.length = 0;
    h.deliver(helloHost(ROSTER));
    expect(h.sent).toEqual([]);
    h.detach();
  });

  it('is none at all when null, whatever the address asks', () => {
    window.history.replaceState(null, '', `${SESSION}?display=3840x2160`);
    const h = harness({ firstDisplay: null });
    h.deliver(helloHost(ROSTER));
    expect(h.sent).toEqual([]);
    expect(window.location.search).toBe('?display=3840x2160');
    h.detach();
  });

  it('leaves the address to be read as before when the session has none', () => {
    window.history.replaceState(null, '', `${SESSION}?display=3840x2160`);
    const h = harness();
    h.deliver(helloHost(ROSTER));
    expect(switches(h)).toEqual([{ t: 'display', index: 1 }]);
    expect(window.location.search).toBe('');
    h.detach();
  });
});
