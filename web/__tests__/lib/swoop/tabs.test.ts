import {
  closeTab,
  leaveCopy,
  moveTab,
  openTab,
  readStoredTabs,
  restoreTabs,
  tabBeside,
  tabFromPath,
  tabKey,
  tabNote,
  tabPath,
  writeStoredTabs,
  type SwoopTab,
  type SwoopTabStatus,
} from '@/lib/swoop/tabs';

const tab = (machineId: string, patch: Partial<SwoopTab> = {}): SwoopTab => ({
  key: tabKey('default_site', machineId),
  siteId: 'default_site',
  machineId,
  control: true,
  ...patch,
});

const keys = (tabs: readonly SwoopTab[]) => tabs.map((t) => t.key);

const STORAGE_KEY = 'owlette.swoop.tabs';

describe('tabKey', () => {
  it('joins site and machine with a slash', () => {
    expect(tabKey('default_site', 'TEC-B4A')).toBe('default_site/TEC-B4A');
  });
});

describe('openTab', () => {
  it('adds a new tab at the end', () => {
    const tabs = [tab('a')];
    const next = openTab(tabs, { siteId: 'default_site', machineId: 'b', control: false });
    expect(next).not.toBe(tabs);
    expect(next).toEqual([tab('a'), tab('b', { control: false })]);
  });

  it('returns the same array for a key already open, which keeps its control mode', () => {
    const tabs = [tab('a'), tab('b')];
    expect(openTab(tabs, { siteId: 'default_site', machineId: 'a', control: false })).toBe(tabs);
  });
});

describe('closeTab', () => {
  const three = [tab('a'), tab('b'), tab('c')];

  it('brings the tab to the right to front when the front tab closes', () => {
    const next = closeTab(three, tab('b').key, tab('b').key);
    expect(keys(next.tabs)).toEqual([tab('a').key, tab('c').key]);
    expect(next.front).toBe(tab('c').key);
  });

  it('brings the tab to the left to front when the last tab was in front', () => {
    expect(closeTab(three, tab('c').key, tab('c').key).front).toBe(tab('b').key);
  });

  it('shows the main menu when the only tab closes', () => {
    expect(closeTab([tab('a')], tab('a').key, tab('a').key)).toEqual({ tabs: [], front: null });
  });

  it('leaves front as it is when a background tab closes', () => {
    const next = closeTab(three, tab('a').key, tab('c').key);
    expect(keys(next.tabs)).toEqual([tab('b').key, tab('c').key]);
    expect(next.front).toBe(tab('c').key);
    expect(closeTab(three, tab('a').key, null).front).toBeNull();
  });

  it('changes nothing for a key that is not open', () => {
    expect(closeTab(three, 'default_site/zz', tab('a').key)).toEqual({ tabs: three, front: tab('a').key });
  });
});

describe('tabBeside', () => {
  const three = [tab('a'), tab('b'), tab('c')];
  const [a, b, c] = keys(three);

  it('is the next tab along the strip either way, and goes round at the ends', () => {
    expect(tabBeside(three, a, 1)).toBe(b);
    expect(tabBeside(three, b, -1)).toBe(a);
    expect(tabBeside(three, c, 1)).toBe(a);
    expect(tabBeside(three, a, -1)).toBe(c);
  });

  it('from the main menu is the first tab or the last', () => {
    expect(tabBeside(three, null, 1)).toBe(a);
    expect(tabBeside(three, null, -1)).toBe(c);
  });

  it('is null with nowhere to go', () => {
    expect(tabBeside([], null, 1)).toBeNull();
    expect(tabBeside(three.slice(0, 1), a, 1)).toBeNull();
    expect(tabBeside(three.slice(0, 1), a, -1)).toBeNull();
  });
});

describe('moveTab', () => {
  const three = [tab('a'), tab('b'), tab('c')];
  const machines = (tabs: readonly SwoopTab[]) => tabs.map((t) => t.machineId).join('');

  it('puts a tab at the place it was dropped, either way', () => {
    expect(machines(moveTab(three, tab('a').key, 1))).toBe('bac');
    expect(machines(moveTab(three, tab('a').key, 2))).toBe('bca');
    expect(machines(moveTab(three, tab('c').key, 0))).toBe('cab');
  });

  it('stops at either end, and is the same list when nothing moves', () => {
    expect(machines(moveTab(three, tab('b').key, 9))).toBe('acb');
    expect(moveTab(three, tab('a').key, -1)).toBe(three);
    expect(moveTab(three, tab('b').key, 1)).toBe(three);
    expect(moveTab(three, 'default_site/zz', 0)).toBe(three);
  });
});

describe('tabNote', () => {
  const status = (patch: Partial<SwoopTabStatus> = {}): SwoopTabStatus => ({
    phase: 'connected',
    poor: false,
    needsYou: false,
    ...patch,
  });

  it('reads no status yet as connecting', () => {
    expect(tabNote(undefined)).toBe(' · connecting');
  });

  it('says each state, the first that applies', () => {
    expect(tabNote(status({ phase: 'ended', needsYou: true, poor: true }))).toBe(' · session ended');
    expect(tabNote(status({ phase: 'connecting', needsYou: true, poor: true }))).toBe(' · needs a second factor');
    expect(tabNote(status({ phase: 'connecting', poor: true }))).toBe(' · connecting');
    expect(tabNote(status({ poor: true }))).toBe(' · poor connection');
    expect(tabNote(status())).toBe('');
  });
});

describe('tabPath and tabFromPath', () => {
  it('round-trips a site and machine', () => {
    const path = tabPath({ siteId: 'default_site', machineId: 'TEC-B4A', control: true });
    expect(path).toBe('/swoop/default_site/TEC-B4A');
    expect(tabFromPath(path)).toEqual({ siteId: 'default_site', machineId: 'TEC-B4A' });
  });

  it('round-trips a machine id with a dot', () => {
    const path = tabPath({ siteId: 'site-1', machineId: 'kiosk.local', control: true });
    expect(path).toBe('/swoop/site-1/kiosk.local');
    expect(tabFromPath(path)).toEqual({ siteId: 'site-1', machineId: 'kiosk.local' });
  });

  it('asks to watch only for a view-only tab', () => {
    expect(tabPath({ siteId: 'default_site', machineId: 'TEC-B4A', control: false })).toBe(
      '/swoop/default_site/TEC-B4A?view=1',
    );
  });

  it('encodes both ids', () => {
    expect(tabPath({ siteId: 'a b', machineId: 'c/d', control: true })).toBe('/swoop/a%20b/c%2Fd');
  });

  it.each([
    '/swoop',
    '/swoop/',
    '/swoop/a',
    '/swoop/a/',
    '/swoop/a/b/',
    '/swoop/a/b/verify',
    '/swoop/a/b?view=1',
    '//host/swoop/a/b',
    'https://owlette.app/swoop/a/b',
    '/swoop/a/b%2Fc',
    '/swoop/a.b/c',
    '/dashboard/a/b',
    '',
  ])('refuses %p', (path) => {
    expect(tabFromPath(path)).toBeNull();
  });
});

describe('stored tabs', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    sessionStorage.clear();
  });

  it('writes site, machine and control in strip order, and reads them back', () => {
    writeStoredTabs([tab('b', { control: false, firstDisplay: { width: 1920, height: 1080, primary: true } }), tab('a')]);
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null')).toEqual([
      { siteId: 'default_site', machineId: 'b', control: false },
      { siteId: 'default_site', machineId: 'a', control: true },
    ]);
    expect(readStoredTabs()).toEqual([tab('b', { control: false }), tab('a')]);
  });

  it('reads nothing stored as no tabs', () => {
    expect(readStoredTabs()).toEqual([]);
  });

  it.each(['not json', '{"siteId":"s","machineId":"m","control":true}', 'null', '42', '"tabs"'])(
    'reads %p as no tabs',
    (raw) => {
      sessionStorage.setItem(STORAGE_KEY, raw);
      expect(readStoredTabs()).toEqual([]);
    },
  );

  it('drops entries that do not fit, and repeats', () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        null,
        'default_site/a',
        { siteId: '', machineId: 'a', control: true },
        { siteId: 'default_site', machineId: '', control: true },
        { siteId: 'default_site', machineId: 3, control: true },
        { siteId: 'default_site', machineId: 'a', control: 'yes' },
        { siteId: 'default_site', machineId: 'a' },
        { siteId: 'default_site', machineId: 'a', control: true },
        { siteId: 'default_site', machineId: 'b', control: false },
        { siteId: 'default_site', machineId: 'a', control: false },
      ]),
    );
    expect(readStoredTabs()).toEqual([tab('a'), tab('b', { control: false })]);
  });

  it('never throws when storage is refused', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('refused', 'SecurityError');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(readStoredTabs()).toEqual([]);
    expect(() => writeStoredTabs([tab('a')])).not.toThrow();
  });
});

describe('restoreTabs', () => {
  it('puts the stored tabs first in their order, then open tabs the store did not have', () => {
    const open = [tab('c'), tab('a')];
    const stored = [tab('a'), tab('b')];
    expect(keys(restoreTabs(open, stored))).toEqual([tab('a').key, tab('b').key, tab('c').key]);
  });

  it('keeps the open tab where both hold a key', () => {
    const display = { width: 3840, height: 2160, primary: true };
    const open = [tab('a', { control: false, firstDisplay: display })];
    const restored = restoreTabs(open, [tab('b'), tab('a')]);
    expect(restored).toEqual([tab('b'), tab('a', { control: false, firstDisplay: display })]);
    expect(restored[1]).toBe(open[0]);
  });

  it('gives the open tabs when nothing was stored', () => {
    expect(restoreTabs([tab('a')], [])).toEqual([tab('a')]);
  });
});

describe('leaveCopy', () => {
  it('is null with no live session', () => {
    expect(leaveCopy([])).toBeNull();
  });

  it("asks about one machine in today's words", () => {
    expect(leaveCopy(['TEC-B4A'])).toEqual({
      title: 'leave TEC-B4A and close the window?',
      description: 'you leave the session. anyone else in it stays connected.',
    });
  });

  it('counts several sessions', () => {
    expect(leaveCopy(['TEC-B4A', 'owlette-kiosk', 'owlette-e2e-01'])).toEqual({
      title: 'leave 3 sessions and close the window?',
      description: 'you leave every session. anyone else in them stays connected.',
    });
  });
});
