/**
 * swoop — session tabs in owlette swoop: one window holds a session per
 * machine, each a tab in the bar, all live at once, only the one in front
 * shown (dev/active/swoop-session-tabs). the app's ua token and a stand-in for
 * its bridge, `window.__TAURI__`, which records what the page asks of its
 * window and the app: the window's own calls and `swoop_page_state`, the page's
 * report of how many sessions a close would end.
 *
 * a machine per tab, each with its own fake host (`helpers/swoopHost.ts`), so
 * every tab reaches a real picture. a machine with no host stays connecting.
 * the operators sign in with a second factor just passed, which is itself the
 * step-up control needs, so no dialog stands between a card and its picture;
 * each test signs in an operator of its own, so no test spends another's
 * budget for new sessions.
 *
 * every bar draws its own copy of the tab strip and only the one in front is
 * seen, so the strip is read in the view in front or in the main menu. the spec
 * also measures the bar's fold against its rule (`useSwoopBarFold`), and saves
 * screenshots for a review in both themes on both systems.
 */

import crypto from 'crypto';
import fs from 'fs';
import { test, expect, devices, type Browser, type Locator, type Page, type TestInfo } from '../../helpers/test';
import { authenticator } from 'otplib';
import { getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { grantMembership, heartbeatOnlineMachines, seedMachine, seedSite, type TestUser } from '../../helpers/seed';
import { unspentTotp } from '../../helpers/totp';
import { FakeSwoopHost, HOST_COLOUR, presentedPicture, type HostDisplay } from '../../helpers/swoopHost';

authenticator.options = { step: 30, window: 1 };
test.use({ storageState: { cookies: [], origins: [] } });
// a sign-in, then up to three sessions reaching a picture
test.setTimeout(180_000);

const SUFFIX = crypto.randomBytes(4).toString('hex');
const SITE_ID = `site-swoop-tabs-${SUFFIX}`;
// short names, as machines have: the tab reads them whole
const [A, B, C] = ['tabs-a', 'tabs-b', 'tabs-c'].map((name) => `${name}-${SUFFIX}`);
// with A, B and C, twelve: past the filter's eight, and enough tabs to scroll the strip
const MORE = Array.from({ length: 9 }, (_, i) => `tabs-${String.fromCharCode(100 + i)}-${SUFFIX}`);
const MACHINES = [A, B, C, ...MORE];
// two displays, so a session bar shows its display picker: the fold rule counts it
const TWO_DISPLAYS: readonly HostDisplay[] = [
  { index: 0, width: 1920, height: 1080, primary: true },
  { index: 1, width: 1920, height: 1080, primary: false },
];

// the desktop chrome ua is a windows one, so the page draws windows' buttons
const APP_UA = `${devices['Desktop Chrome'].userAgent} owlette-swoop-viewer/0.0.0`;
const MAC_APP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) owlette-swoop-viewer/0.0.0';
const BAR_KEY = 'owlette.swoop.barPosition';
const TABS_KEY = 'owlette.swoop.tabs';

interface Operator {
  user: TestUser;
  secret: string;
}

interface Grant {
  machine: string;
  sid: string;
  viewerId: string;
  ctl: boolean;
}

test.beforeAll(async () => {
  await seedSite({ id: SITE_ID, name: `Swoop tabs ${SUFFIX}`, owner: 'someone-else', timezone: 'UTC' });
  for (const machine of MACHINES) {
    // no monitors: the page says nothing about a display it waits for
    await seedMachine(SITE_ID, machine, { monitorCount: 0 });
    await getAdminDb().doc(`sites/${SITE_ID}/machines/${machine}`).set({ capabilities: { swoop: 1 } }, { merge: true });
  }
  await getAdminDb().doc(`sites/${SITE_ID}/settings/swoop`).set({ enabled: true }, { merge: true });
});

test.beforeEach(() => heartbeatOnlineMachines(SITE_ID));

// a machine serves four at once, and a test that stops half way leaves its sessions holding seats
// for the next: every machine's sessions end with each test
test.afterEach(async ({ page }) => {
  if (!page.url().startsWith('http')) return;
  await page.evaluate(
    ([site, machines]) =>
      Promise.all(machines.map((machine) => fetch(`/api/sites/${site}/machines/${machine}/swoop/kill`, { method: 'POST', body: '{}' }))),
    [SITE_ID, MACHINES] as const,
  );
});

/** an admin of the spec's site with an authenticator, and nowhere else, so the main menu opens on this site. */
async function seedOperator(tag: string): Promise<Operator> {
  const user = await seedDedicatedUser({ ...dedicatedUser('member', `swoop-tabs-${tag}-${SUFFIX}`), sites: [] });
  const secret = authenticator.generateSecret();
  await getAdminDb().collection('users').doc(user.uid).set(
    { mfaEnrolled: true, requiresMfaSetup: false, mfaSecret: secret, mfaFactors: { totp: true, passkeys: 0 } },
    { merge: true },
  );
  await grantMembership(SITE_ID, user.uid, 'admin');
  return { user, secret };
}

/**
 * the app's `window.__TAURI__`, as far as the pages use it: every call the page
 * makes of its window or the app, in order, in `__tauriCalls`, a page state as
 * `swoop_page_state <live>`.
 */
async function fakeBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const calls: string[] = [];
    const appWindow = {
      minimize: async () => void calls.push('minimize'),
      toggleMaximize: async () => void calls.push('toggleMaximize'),
      close: async () => void calls.push('close'),
      isMaximized: async () => false,
      onResized: async () => () => {},
      setTheme: async () => undefined,
    };
    const invoke = async (command: string, args?: { tabs?: boolean; live?: number }) => {
      calls.push(command === 'swoop_page_state' ? `${command} ${args?.tabs ? args.live : 'no tabs'}` : command);
    };
    Object.assign(window, {
      __tauriCalls: calls,
      __TAURI__: { core: { invoke }, window: { getCurrentWindow: () => appWindow } },
    });
  });
}

const bridgeCalls = (page: Page) => page.evaluate(() => (window as unknown as { __tauriCalls: string[] }).__tauriCalls);
const pageStates = async (page: Page) => (await bridgeCalls(page)).filter((call) => call.startsWith('swoop_page_state'));

/** where the bar sits from the first paint. 1600x900 would put an unchosen bar on the left. */
const barAt = (page: Page, position: 'auto' | 'top' | 'left') =>
  page.addInitScript(([key, p]) => localStorage.setItem(key, p), [BAR_KEY, position] as const);

/** signs in inside the app with a code just passed, and lands on the main menu with no tab open. */
async function signIn(page: Page, { user, secret }: Operator): Promise<void> {
  await page.goto('/login?redirect=%2Fswoop');
  await page.getByRole('button', { name: 'or use your email and password' }).click();
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
  await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
  await page.getByPlaceholder('000000').fill(await unspentTotp(page, secret));
  await page.getByRole('button', { name: /^verify$/i }).click();
  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });
  await expect(page.getByTestId('main-menu')).toBeVisible();
}

const keyOf = (machine: string) => `${SITE_ID}/${machine}`;
const pathOf = (machine: string) => `/swoop/${SITE_ID}/${machine}`;
const atPath = (machine: string) => new RegExp(`${pathOf(machine)}$`);

const viewOf = (page: Page, machine: string) => page.locator(`[data-testid="session-view"][data-key="${keyOf(machine)}"]`);
const frontView = (page: Page) => page.locator('[data-testid="session-view"][data-front="true"]');
const mainMenu = (page: Page) => page.getByTestId('main-menu');
/** the bar that is seen: the session bar of the tab in front, or the main menu's top bar. */
const seenBar = (page: Page) =>
  page.locator(
    '[data-testid="session-view"][data-front="true"] [data-testid="session-bar"], [data-testid="main-menu"] [data-testid="swoop-picker-header-row"], [data-testid="main-menu"] [data-testid="swoop-picker-top"]',
  );
/** the strip that is seen. */
const strip = (page: Page) => seenBar(page).getByTestId('session-tabs');
const tabOf = (page: Page, machine: string) => strip(page).locator(`[data-testid="session-tab"][data-key="${keyOf(machine)}"]`);
/** the tab's own button, not its ✕. */
const tabButton = (page: Page, machine: string) => tabOf(page, machine).getByRole('button', { name: machine, exact: true });
const plus = (page: Page) => frontView(page).getByRole('button', { name: 'new session', exact: true });
const card = (page: Page, machine: string) => mainMenu(page).getByTestId(`swoop-picker-machine-${machine}`);
/** the card's last line, beside its button. */
const cardLine = (page: Page, machine: string) => mainMenu(page).getByTestId(`swoop-picker-displays-${machine}`);

async function expectTabs(page: Page, machines: string[], front: string | null): Promise<void> {
  await expect(strip(page).getByTestId('session-tab')).toHaveCount(machines.length);
  expect(await strip(page).getByTestId('session-tab').evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-key')))).toEqual(
    machines.map(keyOf),
  );
  if (front === null) {
    await expect(mainMenu(page)).toBeVisible();
    await expect(frontView(page)).toHaveCount(0);
    await expect(mainMenu(page).getByTestId('new-session-chip')).toBeVisible();
  } else {
    await expect(frontView(page)).toHaveAttribute('data-key', keyOf(front));
    await expect(tabButton(page, front)).toHaveAttribute('aria-current', 'page');
    await expect(mainMenu(page)).toHaveCount(0);
  }
}

const nearHostColour = (pixel: [number, number, number]): boolean =>
  pixel.every((channel, i) => Math.abs(channel - HOST_COLOUR[i]) <= 30);

/** the host's picture in a tab's view, playing and moving, whether the tab is in front or not. */
async function expectPicture(view: Locator, size = '640x360'): Promise<void> {
  await expect
    .poll(
      async () => {
        const shown = await presentedPicture(view);
        return { playing: shown.playing, size: `${shown.width}x${shown.height}`, colour: nearHostColour(shown.pixel) };
      },
      { timeout: 30_000 },
    )
    .toEqual({ playing: true, size, colour: true });
  const frames = (await presentedPicture(view)).frames;
  await expect.poll(async () => (await presentedPicture(view)).frames).toBeGreaterThan(frames);
}

/** every session the page was granted, in order, by machine. */
function recordGrants(page: Page): Grant[] {
  const grants: Grant[] = [];
  page.on('response', async (response) => {
    const match = /\/machines\/([^/]+)\/swoop\/sessions$/.exec(new URL(response.url()).pathname);
    if (!match || response.request().method() !== 'POST' || response.status() !== 201) return;
    const { data } = (await response.json()) as { data: Omit<Grant, 'machine'> };
    grants.push({ machine: decodeURIComponent(match[1]), sid: data.sid, viewerId: data.viewerId, ctl: data.ctl });
  });
  return grants;
}

const grantsFor = (grants: Grant[], machine: string) => grants.filter((grant) => grant.machine === machine);

/** the page's end of a session it was granted: its DELETE and the answer. */
const ended = (page: Page, grant: Grant) =>
  page.waitForResponse((r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE');

/** opens a machine from the main menu, which must be in front. */
async function openFromMenu(page: Page, machine: string): Promise<void> {
  await card(page, machine).click();
  await expect(frontView(page)).toHaveAttribute('data-key', keyOf(machine));
}

/** the main menu, then a machine on it: as a person opens a second tab. */
async function openAnother(page: Page, machine: string): Promise<void> {
  await plus(page).click();
  await expect(mainMenu(page)).toBeVisible();
  await openFromMenu(page, machine);
}

async function startHosts(page: Page, browser: Browser, machines: string[], displays?: readonly HostDisplay[], clipRoom?: boolean) {
  const hosts: FakeSwoopHost[] = [];
  for (const machineId of machines) {
    hosts.push(await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId, displays, clipRoom }));
  }
  return hosts;
}

/** the host names who is in its session, once it has checked the page's lease: the bar's people. */
async function seat(host: FakeSwoopHost): Promise<void> {
  await expect.poll(() => host.leases.length).toBeGreaterThan(0);
  await host.roster();
}

async function stopHosts(hosts: FakeSwoopHost[]): Promise<void> {
  await Promise.all(hosts.map((host) => host.stop()));
}

/** an api call from inside the page, with its cookies. */
async function apiCall(page: Page, method: 'POST', path: string, body: unknown): Promise<number> {
  return page.evaluate(
    async ([m, p, b]) => (await fetch(p, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).status,
    [method, path, body] as const,
  );
}

/** the page as it is, dark and light, for a review; leaves it dark, as the suite pins. */
async function shoot(page: Page, testInfo: TestInfo, platform: string, name: string): Promise<void> {
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));
    const path = testInfo.outputPath(`tabs-${platform}-${name}-${colorScheme}.png`);
    await page.screenshot({ path, animations: 'disabled' });
    await testInfo.attach(`${platform} ${name} ${colorScheme}`, { path, contentType: 'image/png' });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
}

/** two frames, so a resize has laid out and the fold has followed it. */
const settle = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

test.describe('session tabs inside owlette swoop', () => {
  test.use({ userAgent: APP_UA, viewport: { width: 1600, height: 900 } });

  test.beforeEach(async ({ page }) => {
    await fakeBridge(page);
    await barAt(page, 'top');
  });

  test('a machine opens as a tab with its picture; + shows the main menu with the tab still in the bar; a second machine is a second tab', async ({
    page,
    browser,
  }) => {
    const hosts = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('open'));
      const grants = recordGrants(page);
      // as the app starts: no tab, and the main menu's own chip in the bar
      await expectTabs(page, [], null);

      await openFromMenu(page, A);
      await expectTabs(page, [A], A);
      await expect(page).toHaveURL(atPath(A));
      await expectPicture(viewOf(page, A));

      await plus(page).click();
      await expectTabs(page, [A], null);
      await expect(page).toHaveURL(/\/swoop$/);
      await expect(cardLine(page, A)).toHaveText('open in a tab');
      // a card with no tab and no displays to name has no last line
      await expect(cardLine(page, B)).toHaveCount(0);

      await openFromMenu(page, B);
      await expectTabs(page, [A, B], B);
      await expect(page).toHaveURL(atPath(B));
      await expectPicture(viewOf(page, B));
      expect(grants.map((grant) => [grant.machine, grant.ctl])).toEqual([
        [A, true],
        [B, true],
      ]);
      for (const host of hosts) expect(host.problems).toEqual([]);
    } finally {
      await stopHosts(hosts);
    }
  });

  test('both sessions are live at once, and the one behind shows a moving picture within a second of coming to front, with no reconnect', async ({
    page,
    browser,
  }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('live'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      // each host has its viewer, and only its own
      await expect.poll(() => [hostA.leases.length, hostB.leases.length]).toEqual([1, 1]);
      expect([hostA.roomSize, hostB.roomSize]).toEqual([1, 1]);

      const hidden = viewOf(page, A);
      await expect(hidden).toHaveAttribute('data-front', 'false');
      await tabButton(page, A).click();
      const shown = (await presentedPicture(hidden)).frames;
      await expect.poll(async () => (await presentedPicture(hidden)).frames, { timeout: 1_000 }).toBeGreaterThan(shown);
      await expectTabs(page, [A, B], A);
      expect(nearHostColour((await presentedPicture(hidden)).pixel)).toBe(true);
      // nothing reconnected: one grant each, one lease each, the same sockets
      expect(grants.map((grant) => grant.machine)).toEqual([A, B]);
      expect([hostA.leases.length, hostB.leases.length]).toEqual([1, 1]);
      expect([hostA.roomSize, hostB.roomSize]).toEqual([1, 1]);
      expect([...hostA.problems, ...hostB.problems]).toEqual([]);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  // the owner's report, 2026-12-28: a 16:9 machine put the bar on top, the 16:10 one beside it
  // put it down the side, and every switch between them moved it
  test('with the bar on auto it takes the place most open machines pick, and no tab switch moves it', async ({ page, browser }) => {
    await barAt(page, 'auto');
    await page.setViewportSize({ width: 1000, height: 600 });
    const size = { width: 640, height: 400 };
    const wide = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: A });
    const tall = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: B, size });
    const tallToo = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: C, size });
    try {
      await signIn(page, await seedOperator('still'));
      const barBox = async () => {
        await settle(page);
        return frontView(page).getByTestId('session-bar').boundingBox();
      };
      const switchThrough = async (machines: readonly string[]) => {
        const place = await barBox();
        for (const machine of machines) {
          await tabButton(page, machine).click();
          await expect(frontView(page)).toHaveAttribute('data-key', keyOf(machine));
          expect(await barBox()).toEqual(place);
        }
      };
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      const onTop = await barBox();
      expect(onTop!.width).toBe(1000);

      // one of each: it stays where it was
      await openAnother(page, B);
      await expectPicture(viewOf(page, B), '640x400');
      expect(await barBox()).toEqual(onTop);
      await switchThrough([A, B, A]);

      // two against one: down the side, for the odd one out as well
      await openAnother(page, C);
      await expectPicture(viewOf(page, C), '640x400');
      const beside = await barBox();
      expect(beside!.height).toBe(600);
      await switchThrough([A, B, C, A]);
    } finally {
      await stopHosts([wide, tall, tallToo]);
    }
  });

  test('keys go to the tab in front and to no other', async ({ page, browser }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('keys'));
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));
      await tabButton(page, A).click();
      await expectTabs(page, [A, B], A);

      await frontView(page).getByTestId('swoop-stage').click();
      // what the switch and the click sent is not what this is about
      await page.waitForTimeout(500);
      hostA.inputs.length = 0;
      hostB.inputs.length = 0;
      await page.keyboard.type('tabs', { delay: 30 });
      const typed = (host: FakeSwoopHost) =>
        host.inputs
          .filter((m) => m.t === 'k' && m.down)
          .map((m) => String(m.code).replace(/^Key/, '').toLowerCase())
          .join('');
      await expect.poll(() => typed(hostA)).toBe('tabs');
      await page.waitForTimeout(500);
      expect(hostB.inputs).toEqual([]);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  for (const [when, midway] of [
    ['here before the tab switch', false],
    ['still on its way here', true],
  ] as const) {
    test(`an image copied on one machine pastes into another, ${when}`, async ({ page, browser, context }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      // as webkit has it, so the app on a mac: a page writes the clipboard from a click or a key press and at no other time
      await page.addInitScript(() => {
        let gesture = false;
        for (const type of ['pointerdown', 'keydown']) {
          window.addEventListener(type, () => void ((gesture = true), setTimeout(() => (gesture = false))), true);
        }
        const write = navigator.clipboard?.write.bind(navigator.clipboard);
        if (!write) return;
        navigator.clipboard.write = (items) =>
          gesture ? write(items) : Promise.reject(new DOMException('no gesture', 'NotAllowedError'));
      });
      const [hostA, hostB] = await startHosts(page, browser, [A, B], undefined, true);
      try {
        await signIn(page, await seedOperator(`copy-${midway ? 'midway' : 'here'}`));
        await openFromMenu(page, B);
        await expectPicture(viewOf(page, B));
        await openAnother(page, A);
        await expectPicture(viewOf(page, A));
        for (const host of [hostA, hostB]) {
          await expect.poll(() => host.controls.some((message) => message.t === 'clip-room')).toBe(true);
        }
        await frontView(page).getByTestId('swoop-stage').click();
        await page.evaluate(() => navigator.clipboard.writeText('what this computer had before'));
        // noise does not compress: a few hundred kilobytes, so it goes through the room
        const image = await page.evaluate(() => {
          const canvas = Object.assign(document.createElement('canvas'), { width: 480, height: 320 });
          const paint = canvas.getContext('2d')!;
          const noise = paint.createImageData(480, 320);
          for (let at = 0; at < noise.data.length; at += 1) noise.data[at] = at % 4 === 3 ? 255 : Math.floor(Math.random() * 256);
          paint.putImageData(noise, 0, 0);
          return canvas.toDataURL('image/png').split(',')[1];
        });

        const pasteInB = async () => {
          await tabButton(page, B).click();
          await expectTabs(page, [B, A], B);
          await frontView(page).getByTestId('swoop-stage').click();
          await page.keyboard.press('Control+KeyV');
        };
        const pastedAt = () => hostB.inputs.findIndex((message) => message.code === 'KeyV' && message.down);
        if (midway) {
          await hostA.copy(Buffer.from(image, 'base64'), async () => {
            await pasteInB();
            await expect(frontView(page).getByTestId('paste-progress')).toBeVisible();
            expect(pastedAt()).toBe(-1);
          });
        } else {
          await hostA.copy(Buffer.from(image, 'base64'));
          await pasteInB();
        }

        await expect.poll(pastedAt, { timeout: 15_000 }).toBeGreaterThan(-1);
        expect(hostB.clips).toEqual([{ inputsBefore: expect.any(Number), width: 480, height: 320 }]);
        expect(pastedAt()).toBeGreaterThanOrEqual(hostB.clips[0].inputsBefore);
        await expect(frontView(page).getByTestId('paste-progress')).toHaveCount(0);
        await expect(frontView(page).getByTestId('paste-failed-notice')).toHaveCount(0);
        expect(hostA.clips).toEqual([]);
      } finally {
        await stopHosts([hostA, hostB]);
      }
    });
  }

  test('ctrl+shift+[ and ] switch tabs, the machines get neither bracket nor a held key, and typing goes to the new tab', async ({ page, browser }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('tab-shortcut'));
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));
      await frontView(page).getByTestId('swoop-stage').click();
      await page.waitForTimeout(500);
      hostA.inputs.length = 0;
      hostB.inputs.length = 0;

      await page.keyboard.press('Control+Shift+BracketRight');
      await expectTabs(page, [A, B], A);
      await page.keyboard.press('Control+Shift+BracketLeft');
      await expectTabs(page, [A, B], B);
      await page.keyboard.press('Control+Shift+BracketLeft');
      await expectTabs(page, [A, B], A);
      await page.keyboard.type('a');
      const downs = (host: FakeSwoopHost) => host.inputs.filter((m) => m.t === 'k' && m.down).map((m) => String(m.code));
      await expect.poll(() => downs(hostA)).toContain('KeyA');
      for (const host of [hostA, hostB]) {
        expect(downs(host).filter((code) => code.startsWith('Bracket'))).toEqual([]);
        const held = new Set<string>();
        for (const m of host.inputs) if (m.t === 'k') held[m.down ? 'add' : 'delete'](String(m.code));
        held.delete('KeyA');
        expect([...held]).toEqual([]);
      }
      expect(downs(hostB)).not.toContain('KeyA');
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  test('opening a machine that already has a tab brings its tab to front: no second tab, no second session', async ({
    page,
    browser,
  }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('again'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      await plus(page).click();
      await expect(cardLine(page, A)).toHaveText('open in a tab');
      await expect(cardLine(page, B)).toHaveText('open in a tab');
      await openFromMenu(page, A);
      await expectTabs(page, [A, B], A);
      await expectPicture(viewOf(page, A));
      expect(grants.map((grant) => grant.machine)).toEqual([A, B]);
      expect([hostA.leases.length, hostA.roomSize]).toEqual([1, 1]);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  test("✕ and a middle click end the session of a tab behind and leave the other running; the bar's end session closes the tab in front", async ({
    page,
    browser,
  }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('close'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      // the ✕ of a tab behind shows on a hover
      const [grantA, grantB] = [grantsFor(grants, A)[0], grantsFor(grants, B)[0]];
      const endA = ended(page, grantA);
      await tabOf(page, A).hover();
      const x = tabOf(page, A).getByRole('button', { name: `end session on ${A}` });
      await expect(x).toBeVisible();
      await x.click();
      expect((await endA).status()).toBe(200);
      await expectTabs(page, [B], B);
      await expect.poll(() => hostA.roomSize).toBe(0);
      expect(hostB.roomSize).toBe(1);
      await expectPicture(viewOf(page, B));

      // a middle click on a tab behind does the same
      await openAnother(page, A);
      await expectPicture(viewOf(page, A));
      const endB = ended(page, grantB);
      await tabButton(page, B).click({ button: 'middle' });
      expect((await endB).status()).toBe(200);
      await expectTabs(page, [A], A);
      await expect.poll(() => hostB.roomSize).toBe(0);
      await expectPicture(viewOf(page, A));

      // the bar's end session ends the session in front and closes its tab: the last, so the main menu
      const endAgain = ended(page, grantsFor(grants, A)[1]);
      await frontView(page).getByTestId('session-bar').getByRole('button', { name: 'end session', exact: true }).click();
      expect((await endAgain).status()).toBe(200);
      await expectTabs(page, [], null);
      await expect(page).toHaveURL(/\/swoop$/);
      await expect.poll(() => hostA.roomSize).toBe(0);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  test('a session its machine ends stays as a dimmed tab with reconnect in the bar; its ✕ only closes the tab, and the last tab closed shows the main menu', async ({
    page,
    browser,
  }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('kill'));
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      // no signal worker here, so the kill reaches the machine as its queued command
      expect(await apiCall(page, 'POST', `/api/sites/${SITE_ID}/machines/${B}/swoop/kill`, {})).toBe(200);
      await expect(tabOf(page, B)).toHaveAttribute('data-phase', 'ended', { timeout: 20_000 });
      await expect(frontView(page).getByText('this session was ended from elsewhere.')).toBeVisible();
      // it stays where it was: no return to the main menu, in front, with the way back on in its bar
      await page.waitForTimeout(1_500);
      await expectTabs(page, [A, B], B);
      await expect(frontView(page).getByTestId('session-bar').getByRole('button', { name: 'reconnect' })).toBeVisible();
      await expect(tabButton(page, B)).toHaveAttribute('title', `${B} · session ended`);
      await expect(tabOf(page, A)).toHaveAttribute('data-phase', 'connected');

      const close = tabOf(page, B).getByRole('button', { name: `close ${B}` });
      await expect(tabOf(page, B).getByRole('button', { name: `end session on ${B}` })).toHaveCount(0);
      await close.hover();
      await expect(page.getByRole('tooltip')).toHaveText('close tab');
      await close.click();
      // the tab on its left comes to front, still live
      await expectTabs(page, [A], A);
      await expect(page).toHaveURL(atPath(A));
      await expectPicture(viewOf(page, A));
      expect(hostA.roomSize).toBe(1);

      await tabOf(page, A).getByRole('button', { name: `end session on ${A}` }).click();
      await expectTabs(page, [], null);
      await expect(page).toHaveURL(/\/swoop$/);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  test('a tab drags to another place while both pictures keep playing, nothing reconnects, and a reload keeps the order', async ({
    page,
    browser,
  }) => {
    const hosts = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('drag'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));
      await expectTabs(page, [A, B], B);

      // the tab behind, by its name, past the middle of the one in front
      const from = (await tabOf(page, A).boundingBox())!;
      const to = (await tabOf(page, B).boundingBox())!;
      const y = from.y + from.height / 2;
      await page.mouse.move(from.x + 60, y);
      await page.mouse.down();
      await page.mouse.move(from.x + 90, y, { steps: 3 });
      await page.mouse.move(to.x + 60, y, { steps: 10 });
      await page.mouse.up();
      // the drag selected nothing, and moved the tab only
      await expectTabs(page, [B, A], B);
      for (const machine of [A, B]) await expectPicture(viewOf(page, machine));

      // the keyboard's way back
      await tabButton(page, A).focus();
      await page.keyboard.press('Shift+ArrowLeft');
      await expectTabs(page, [A, B], B);
      await expect(tabButton(page, A)).toBeFocused();
      await page.keyboard.press('Shift+ArrowRight');
      await expectTabs(page, [B, A], B);
      expect(grants.map((grant) => grant.machine)).toEqual([A, B]);

      await page.reload();
      await expectTabs(page, [B, A], B);
      for (const host of hosts) expect(host.problems).toEqual([]);
    } finally {
      await stopHosts(hosts);
    }
  });

  test('down a side bar a tab drags along the bar, and stays under the pointer until it is let go', async ({ page }, testInfo) => {
    await barAt(page, 'left');
    await signIn(page, await seedOperator('drag-side'));
    // no machine answers: an order needs no picture
    await openFromMenu(page, A);
    await openAnother(page, B);
    await openAnother(page, C);
    await expectTabs(page, [A, B, C], C);

    const from = (await tabOf(page, A).boundingBox())!;
    const to = (await tabOf(page, C).boundingBox())!;
    expect(to.y).toBeGreaterThan(from.y + from.height);
    const x = from.x + from.width / 2;
    const [grip, dropAt] = [from.y + from.height / 2, to.y + to.height / 2 - 30];
    await page.mouse.move(x, grip);
    await page.mouse.down();
    await page.mouse.move(x, dropAt, { steps: 12 });
    const held = (await tabOf(page, A).boundingBox())!;
    expect(Math.abs(held.y + held.height / 2 - dropAt)).toBeLessThanOrEqual(2);
    expect(held.x).toBeCloseTo(from.x, 0);
    await shoot(page, testInfo, 'windows', 'drag-side');
    await page.mouse.up();
    await expectTabs(page, [B, C, A], C);
    expect((await tabOf(page, A).boundingBox())!.y).toBeCloseTo(to.y, 0);
  });

  test("the ✕ under the pointer stands out from its tab, in both themes", async ({ page, browser }, testInfo) => {
    const hosts = await startHosts(page, browser, [A]);
    try {
      await signIn(page, await seedOperator('chip'));
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      const chip = tabOf(page, A).locator('[data-tab-close]');
      await chip.hover();
      await expect.poll(() => chip.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
      await shoot(page, testInfo, 'windows', 'close-hover');
    } finally {
      await stopHosts(hosts);
    }
  });

  test('the address follows the tab in front, and switching asks the server for no page', async ({ page, browser }) => {
    const hosts = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('address'));
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      // a document or a next.js navigation's page data (`rsc: 1`)
      const pages: string[] = [];
      page.on('request', (request) => {
        if (request.isNavigationRequest() || request.headers()['rsc'] === '1') pages.push(`${request.method()} ${request.url()}`);
      });
      await tabButton(page, A).click();
      await expect(page).toHaveURL(atPath(A));
      await tabButton(page, B).click();
      await expect(page).toHaveURL(atPath(B));
      await plus(page).click();
      await expect(page).toHaveURL(/\/swoop$/);
      await tabButton(page, A).click();
      await expectTabs(page, [A, B], A);
      await expect(page).toHaveURL(atPath(A));
      await page.waitForTimeout(1_000);
      expect(pages).toEqual([]);
    } finally {
      await stopHosts(hosts);
    }
  });

  test('a reload brings both tabs back, the one in front already in the page the server sends, and both reconnect', async ({
    page,
    browser,
  }) => {
    const [hostA, hostB] = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('reload'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));

      // a production build reports a hydration error as an uncaught one (next's reportGlobalError),
      // never on the console
      const mismatches: string[] = [];
      page.on('pageerror', (error) => {
        if (/hydrat|error #4(18|23|25)|errors\/4(18|23|25)/i.test(error.message)) mismatches.push(error.message);
      });
      // the tab the address names is in the server's html, so the window does not start empty,
      // and the page takes it over as served
      const served = (await (await page.reload())?.text()) ?? '';
      expect(served).toContain('data-testid="session-bar"');
      expect(served).toContain('data-testid="session-tab"');
      await expect(page).toHaveURL(atPath(B));
      // the tab behind comes back from session storage in an effect: once it shows, the page
      // has hydrated and any hydration error has been reported
      await expect(tabOf(page, A)).toBeAttached();
      expect(mismatches).toEqual([]);
      await expectTabs(page, [A, B], B);
      await expectPicture(viewOf(page, B));
      await expectPicture(viewOf(page, A));
      await expect.poll(() => [grantsFor(grants, A).length, grantsFor(grants, B).length]).toEqual([2, 2]);
      // the page's one socket in each room, the old one gone with the old page
      await expect.poll(() => [hostA.roomSize, hostB.roomSize]).toEqual([1, 1]);
      expect([...hostA.problems, ...hostB.problems]).toEqual([]);
    } finally {
      await stopHosts([hostA, hostB]);
    }
  });

  test('the page tells the app how many sessions are live, and asks before the window closes: cancel keeps them, leave closes', async ({
    page,
    browser,
  }) => {
    const hosts = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('ask'));
      await expect.poll(() => pageStates(page)).toEqual(['swoop_page_state 0']);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));
      await openAnother(page, B);
      await expectPicture(viewOf(page, B));
      expect(await pageStates(page)).toEqual(['swoop_page_state 0', 'swoop_page_state 1', 'swoop_page_state 2']);

      const before = (await bridgeCalls(page)).length;
      const dialog = page.getByRole('dialog');
      await page.evaluate(() => window.dispatchEvent(new Event('owlette:close-request')));
      await expect(dialog.getByRole('heading', { name: 'leave 2 sessions and close the window?' })).toBeVisible();
      await expect(dialog).toContainText('you leave every session. anyone else in them stays connected.');
      await dialog.getByRole('button', { name: 'cancel' }).click();
      await expect(dialog).toBeHidden();
      // cancel tells the app again, so it asks again next time
      await expect.poll(async () => (await bridgeCalls(page)).slice(before)).toEqual(['swoop_page_state 2']);
      await expectTabs(page, [A, B], B);

      await page.evaluate(() => window.dispatchEvent(new Event('owlette:close-request')));
      await dialog.getByTestId('window-close-confirm').click();
      await expect.poll(async () => (await bridgeCalls(page)).slice(before + 1)).toEqual(['swoop_page_state 0', 'close']);

      // the window's own close button asks the same question
      // the bar's own buttons: the side bar's strip, hidden here, holds a second set
      const close = frontView(page).getByTestId('session-bar').locator(':scope > [data-testid="window-controls"]').getByTestId('window-close');
      await close.click();
      await expect(dialog.getByRole('heading', { name: 'leave 2 sessions and close the window?' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    } finally {
      await stopHosts(hosts);
    }
  });

  test('a session the app hands over opens as a tab, and one already open comes to front', async ({ page, browser }) => {
    const hosts = await startHosts(page, browser, [A, B]);
    try {
      await signIn(page, await seedOperator('handed'));
      const grants = recordGrants(page);
      await openFromMenu(page, A);
      await expectPicture(viewOf(page, A));

      const handOver = (machine: string) =>
        page.evaluate((path) => window.dispatchEvent(new CustomEvent('owlette:open-session', { detail: path })), pathOf(machine));
      await handOver(B);
      await expectTabs(page, [A, B], B);
      await expect(page).toHaveURL(atPath(B));
      await expectPicture(viewOf(page, B));

      await handOver(A);
      await expectTabs(page, [A, B], A);
      expect(grants.map((grant) => [grant.machine, grant.ctl])).toEqual([
        [A, true],
        [B, true],
      ]);
    } finally {
      await stopHosts(hosts);
    }
  });
});

/**
 * the bar's measures at one window size, for its fold, along its own run: across a top bar,
 * down a side bar. `thickness` is the other way, one row's 48 px or a side bar's 44.
 */
interface BarMeasure {
  width: number;
  height: number;
  side: boolean;
  folded: boolean;
  peopleCounted: boolean;
  thickness: number;
  scroll: number;
  client: number;
  /** the room in the bar no part takes, margins and gaps counted. */
  free: number;
  tabs: number[];
  rowScrolls: boolean;
  /** the site picker in the bar, for the main menu. */
  siteInBar: boolean;
  parts: Record<string, number | null>;
}

async function measureBar(page: Page, width: number, height = 800): Promise<BarMeasure> {
  await page.setViewportSize({ width, height });
  await settle(page);
  return {
    width,
    height,
    ...(await seenBar(page).evaluate((bar) => {
      const style = getComputedStyle(bar);
      const side = style.flexDirection === 'column';
      const [start, end] = side ? ['top', 'bottom'] : ['left', 'right'];
      const along = (node: Element) => (side ? node.getBoundingClientRect().height : node.getBoundingClientRect().width);
      const outer = (node: Element | null | undefined): number | null => {
        if (!node) return null;
        const box = getComputedStyle(node);
        const margins = parseFloat(box.getPropertyValue(`margin-${start}`)) + parseFloat(box.getPropertyValue(`margin-${end}`));
        return Math.round((along(node) + margins) * 10) / 10;
      };
      const kids = [...bar.children].filter((kid) => along(kid) > 0 && getComputedStyle(kid).position !== 'fixed');
      const gap = parseFloat((side ? style.rowGap : style.columnGap) || '0');
      const padding = parseFloat(style.getPropertyValue(`padding-${start}`)) + parseFloat(style.getPropertyValue(`padding-${end}`));
      const used = kids.reduce((sum, kid) => sum + (outer(kid) ?? 0), 0) + gap * Math.max(0, kids.length - 1) + padding;
      const client = side ? bar.clientHeight : bar.clientWidth;
      const row = bar.querySelector<HTMLElement>('[data-testid="session-tabs"]')!;
      const endSession = bar.querySelector('[aria-label="end session"]');
      return {
        side,
        folded: bar.querySelector('[aria-label="session controls"]') !== null,
        peopleCounted: [...bar.querySelectorAll('button')].some((button) => / in this session$/.test(button.getAttribute('aria-label') ?? '')),
        thickness: side ? bar.getBoundingClientRect().width : bar.getBoundingClientRect().height,
        scroll: side ? bar.scrollHeight : bar.scrollWidth,
        client,
        free: Math.round((client - used) * 10) / 10,
        tabs: [...row.querySelectorAll('[data-testid="session-tab"]')].map((tab) => Math.round(along(tab) * 10) / 10),
        rowScrolls: side ? row.scrollHeight > row.clientHeight + 1 : row.scrollWidth > row.clientWidth + 1,
        siteInBar: bar.querySelector('[data-testid="swoop-picker-site"]') !== null,
        parts: {
          padding,
          gap,
          trafficLights: outer(bar.querySelector('[data-testid="traffic-lights-inset"]') ?? bar.querySelector(':scope > span[aria-hidden]')),
          windowButtons: outer(bar.querySelector(':scope > [data-testid="window-controls"]')),
          strip: outer(row.closest('nav')),
          plus: outer(row.closest('nav')?.lastElementChild),
          people: outer(bar.querySelector('ul[aria-label="in this session"]')),
          badge: outer(bar.querySelector('[data-testid="session-badge"]')),
          controls: outer(endSession?.closest('.ml-auto, .mt-auto')),
          // the controls drawn: the phone keyboard's button sits in the group, hidden under a mouse
          controlCount: endSession
            ? [...(endSession.closest('.ml-auto, .mt-auto')?.querySelectorAll('button') ?? [])].filter((button) => button.getBoundingClientRect().width > 0).length
            : null,
          control: outer(endSession),
          menuButton: outer(bar.querySelector('[aria-label="session controls"]')),
          site: outer(bar.querySelector('[data-testid="swoop-picker-site"]')),
          filter: outer(bar.querySelector('input[aria-label="filter machines"]')),
        },
      };
    })),
  };
}

/** one row (or one column), inside its run, and every tab at least 96 px along it unless the strip scrolls. */
function expectBarHolds(measure: BarMeasure): void {
  const label = JSON.stringify(measure);
  expect(measure.scroll, label).toBeLessThanOrEqual(measure.client);
  expect(measure.thickness, label).toBe(measure.side ? 44 : 48);
  if (!measure.rowScrolls) for (const tab of measure.tabs) expect(tab, label).toBeGreaterThanOrEqual(96);
}

for (const [platform, userAgent] of [
  ['windows', APP_UA],
  ['mac', MAC_APP_UA],
] as const) {
  // the fold rule's thresholds with three tabs (useSwoopBarFold.test.tsx): controls fold below
  // the first, the site picker drops into the page below the second; under md (768) the bar is
  // compact, folded all the way, whatever the rule says
  const FOLD0 = platform === 'mac' ? 952 : 1052;
  const MENU_IN_BAR = platform === 'mac' ? 920 : 984;
  const FOLD1 = platform === 'mac' ? 652 : 716;
  // the controls the rule counts, all drawn once the host names two displays: display,
  // quality, sound, special keys, bar position, stats, fullscreen and end session, and
  // mouse capture off a mac
  const CONTROL_COUNT = platform === 'mac' ? 8 : 9;
  const around = (width: number) => [width + 1, width, width - 1];

  test.describe(`session tabs inside owlette swoop on ${platform}`, () => {
    test.use({ userAgent, viewport: { width: 1600, height: 900 } });

    test.beforeEach(async ({ page }) => {
      await fakeBridge(page);
    });

    test('the bar folds its controls, then its people, as the window narrows, the same whichever tab is in front, and never wraps or overflows', async ({
      page,
      browser,
    }, testInfo) => {
      await barAt(page, 'top');
      const hosts = await startHosts(page, browser, [A, B, C], TWO_DISPLAYS);
      try {
        await signIn(page, await seedOperator(`fold-${platform}`));
        await openFromMenu(page, A);
        await expectPicture(viewOf(page, A));
        await openAnother(page, B);
        await expectPicture(viewOf(page, B));
        await openAnother(page, C);
        await expectPicture(viewOf(page, C));
        for (const host of hosts) await seat(host);
        await expect(frontView(page).getByRole('list', { name: 'in this session' })).toBeVisible();

        const measures: BarMeasure[] = [];
        // with room a tab is 190 px, whatever its name's own width
        const roomy = await measureBar(page, 1600);
        measures.push(roomy);
        expect(roomy.tabs).toEqual([190, 190, 190]);
        for (const width of [...around(FOLD0), ...around(MENU_IN_BAR), ...around(768), ...around(FOLD1)]) {
          const measure = await measureBar(page, width);
          measures.push(measure);
          expectBarHolds(measure);
          const fold = width >= FOLD0 ? 0 : width >= 768 ? 1 : 2;
          expect([width, measure.folded, measure.peopleCounted]).toEqual([width, fold >= 1, fold >= 2]);
          if (fold === 0) {
            for (const tab of measure.tabs) expect(tab, `a tab that reads at ${width}`).toBeGreaterThanOrEqual(112);
            expect(measure.parts.controlCount, `the controls drawn at ${width}`).toBe(CONTROL_COUNT);
          }
        }

        // the fold follows the window, not the tab in front
        for (const width of around(FOLD0)) {
          await page.setViewportSize({ width, height: 800 });
          const seen: boolean[] = [];
          for (const machine of [A, B, C]) {
            await tabButton(page, machine).click();
            await expect(frontView(page)).toHaveAttribute('data-key', keyOf(machine));
            await settle(page);
            seen.push(await frontView(page).getByTestId('session-bar').getByRole('button', { name: 'session controls' }).isVisible());
          }
          expect([width, seen]).toEqual([width, [width < FOLD0, width < FOLD0, width < FOLD0]]);
        }

        // the main menu's bar: the site picker and the filter leave it below their threshold
        await page.setViewportSize({ width: 1600, height: 800 });
        await plus(page).click();
        await expect(mainMenu(page)).toBeVisible();
        const roomyMenu = await measureBar(page, 1600);
        measures.push(roomyMenu);
        expect(roomyMenu.tabs).toEqual([190, 190, 190]);
        for (const width of [...around(MENU_IN_BAR), ...around(768)]) {
          const measure = await measureBar(page, width);
          measures.push(measure);
          expectBarHolds(measure);
          expect([width, measure.siteInBar]).toEqual([width, width >= MENU_IN_BAR]);
          await expect(mainMenu(page).getByTestId('swoop-picker-site')).toBeVisible();
        }

        const path = testInfo.outputPath(`tabs-${platform}-fold-widths.json`);
        fs.writeFileSync(path, JSON.stringify(measures, null, 2));
        await testInfo.attach(`${platform} fold widths`, { path, contentType: 'application/json' });
        for (const host of hosts) expect(host.problems).toEqual([]);
      } finally {
        await stopHosts(hosts);
      }
    });

    test('with the bar on a side the tabs run down it, and the main menu keeps its bar on top', async ({ page, browser }, testInfo) => {
      await barAt(page, 'left');
      const hosts = await startHosts(page, browser, [A, B], TWO_DISPLAYS);
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await signIn(page, await seedOperator(`side-${platform}`));
        await openFromMenu(page, A);
        await expectPicture(viewOf(page, A));
        await openAnother(page, B);
        await expectPicture(viewOf(page, B));
        // no host: it stays connecting
        await openAnother(page, C);
        for (const host of hosts) await seat(host);
        await tabButton(page, A).click();
        await expectTabs(page, [A, B, C], A);
        await expect(page.locator('html')).toHaveAttribute('data-swoop-bar', 'left');

        const bar = (await frontView(page).getByTestId('session-bar').boundingBox())!;
        expect([bar.x, bar.y, bar.width, bar.height]).toEqual([0, 0, 44, 800]);
        const boxes = await strip(page)
          .getByTestId('session-tab')
          .evaluateAll((tabs) => tabs.map((tab) => tab.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x, y, width, height })));
        // one under the other, each as tall as a top bar's tab is wide at its least
        for (const [i, box] of boxes.entries()) {
          expect(box.x).toBe(boxes[0].x);
          expect(box.width).toBe(32);
          expect(box.height).toBeGreaterThanOrEqual(96);
          if (i > 0) expect(box.y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].height);
        }
        // down a left bar a tab reads from its foot, as its name does: its status, its name, then its ✕
        const parts = await tabOf(page, C).evaluate((tab) => {
          const middle = (selector: string) => {
            const box = tab.querySelector(selector)!.getBoundingClientRect();
            return box.y + box.height / 2;
          };
          return { status: middle(':scope > button > svg'), name: middle(':scope > button > span'), close: middle('[data-tab-close]') };
        });
        expect(parts.status).toBeGreaterThan(parts.name);
        expect(parts.name).toBeGreaterThan(parts.close);
        await page.mouse.move(700, 400);
        await shoot(page, testInfo, platform, 'side-bar-three-tabs');

        await plus(page).click();
        await expect(mainMenu(page)).toBeVisible();
        await expect(page.locator('html')).not.toHaveAttribute('data-swoop-bar');
        const top = (await seenBar(page).boundingBox())!;
        expect([top.x, top.y, top.width, top.height]).toEqual([0, 0, 1280, 48]);
        await shoot(page, testInfo, platform, 'side-bar-main-menu');

        // and back on the side with a tab in front
        await tabButton(page, A).click();
        await expect(page.locator('html')).toHaveAttribute('data-swoop-bar', 'left');

        // a side bar folds by its height, with the same rule and the inset of the edge it may
        // share; measured with three tabs, then with one
        const inset = platform === 'mac' ? 44 : 36;
        const controls = CONTROL_COUNT * 36 - 4;
        const foldsAt = (tabs: number) => {
          const need = (width: number) => tabs * width + (tabs - 1) * 4;
          return [24 + 12 + inset + 36 + 170 + controls + need(112), 24 + 12 + inset + 36 + 170 + 32 + need(96)];
        };
        const measures: BarMeasure[] = [];
        const check = async (tabs: number, heights: number[]) => {
          const [fold0, fold1] = foldsAt(tabs);
          for (const height of heights) {
            const measure = await measureBar(page, 1280, height);
            measures.push(measure);
            expectBarHolds(measure);
            const fold = height >= fold0 ? 0 : height >= fold1 ? 1 : 2;
            expect([tabs, height, measure.folded, measure.peopleCounted]).toEqual([tabs, height, fold >= 1, fold >= 2]);
            if (fold === 0) expect(measure.parts.controlCount, `the controls drawn at ${height}`).toBe(CONTROL_COUNT);
          }
        };
        const [three0, three1] = foldsAt(3);
        await check(3, [...around(three0), 800, ...around(three1)]);
        for (const machine of [B, C]) {
          await tabOf(page, machine).hover();
          await tabOf(page, machine).getByRole('button', { name: `end session on ${machine}` }).click();
        }
        await expectTabs(page, [A], A);
        const [one0] = foldsAt(1);
        await check(1, [...around(one0), 720]);
        const path = testInfo.outputPath(`tabs-${platform}-side-bar-heights.json`);
        fs.writeFileSync(path, JSON.stringify(measures, null, 2));
        await testInfo.attach(`${platform} side bar heights`, { path, contentType: 'application/json' });
      } finally {
        await stopHosts(hosts);
      }
    });

    test('screenshots for a review: the main menu, three tabs in three states, a hovered tab, the folds and the question before a close', async ({
      page,
      browser,
    }, testInfo) => {
      await barAt(page, 'top');
      const [hostA, hostB] = await startHosts(page, browser, [A, B]);
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await signIn(page, await seedOperator(`shots-${platform}`));
        // the cards, not the word shown while they load
        await expect(card(page, A)).toBeVisible();
        await page.mouse.move(640, 500);
        await shoot(page, testInfo, platform, 'main-menu-no-tabs');

        await openFromMenu(page, A);
        await expectPicture(viewOf(page, A));
        await openAnother(page, B);
        await expectPicture(viewOf(page, B));
        await openAnother(page, C);
        await seat(hostA);
        await seat(hostB);
        await tabButton(page, A).click();
        // A poor: its answers take 700 ms; B ended by its machine; C connecting, no host
        await hostA.answerPings(700);
        expect(await apiCall(page, 'POST', `/api/sites/${SITE_ID}/machines/${B}/swoop/kill`, {})).toBe(200);
        await expect(tabOf(page, B)).toHaveAttribute('data-phase', 'ended', { timeout: 20_000 });
        await expect(tabButton(page, A)).toHaveAttribute('title', `${A} · poor connection`, { timeout: 20_000 });
        await expect(tabButton(page, C)).toHaveAttribute('title', `${C} · connecting`);
        await page.mouse.move(640, 500);
        await shoot(page, testInfo, platform, 'three-tabs-poor-ended-connecting');

        await tabOf(page, C).hover();
        await expect(tabOf(page, C).getByRole('button', { name: `end session on ${C}` })).toBeVisible();
        await shoot(page, testInfo, platform, 'tab-hovered');

        await page.setViewportSize({ width: FOLD0 - 88, height: 800 });
        await page.mouse.move(640, 500);
        await expect(frontView(page).getByRole('button', { name: 'session controls' })).toBeVisible();
        await shoot(page, testInfo, platform, 'fold-1');
        await page.setViewportSize({ width: 767, height: 800 });
        await expect(frontView(page).getByRole('button', { name: /^\d+ in this session$/ })).toBeVisible();
        await shoot(page, testInfo, platform, 'fold-2');

        await page.setViewportSize({ width: 1280, height: 800 });
        await plus(page).click();
        await expect(mainMenu(page)).toBeVisible();
        await page.mouse.move(640, 500);
        await shoot(page, testInfo, platform, 'main-menu-with-tabs');
        await page.setViewportSize({ width: MENU_IN_BAR - 64, height: 800 });
        await expect(seenBar(page).getByTestId('swoop-picker-site')).toHaveCount(0);
        await expect(mainMenu(page).getByRole('textbox', { name: 'filter machines' })).toBeVisible();
        await shoot(page, testInfo, platform, 'main-menu-site-in-page');

        await page.setViewportSize({ width: 1280, height: 800 });
        await tabButton(page, A).click();
        await page.evaluate(() => window.dispatchEvent(new Event('owlette:close-request')));
        // A and C are live, B is over
        await expect(page.getByRole('dialog').getByRole('heading', { name: 'leave 2 sessions and close the window?' })).toBeVisible();
        await shoot(page, testInfo, platform, 'leave-question');
        await page.getByRole('dialog').getByRole('button', { name: 'cancel' }).click();
      } finally {
        await stopHosts([hostA, hostB]);
      }
    });

    test('screenshot for a review: twelve tabs, the row scrolled, both ends faded', async ({ page, browser }, testInfo) => {
      await barAt(page, 'top');
      const hosts = await startHosts(page, browser, [A, B]);
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        await signIn(page, await seedOperator(`twelve-${platform}`));
        // twelve watched tabs, as a reload brings back what a window held
        await page.evaluate(
          ([key, tabs]) => sessionStorage.setItem(key, JSON.stringify(tabs)),
          [TABS_KEY, MACHINES.map((machineId) => ({ siteId: SITE_ID, machineId, control: false }))] as const,
        );
        await page.reload();
        await expectTabs(page, MACHINES, null);
        await tabButton(page, MACHINES[8]).click();
        await expectTabs(page, MACHINES, MACHINES[8]);
        await expectPicture(viewOf(page, A));

        // the tab in front is whole in view, and a wheel over the row moves it sideways
        const row = strip(page);
        await expect(tabOf(page, MACHINES[8])).toBeInViewport({ ratio: 1 });
        await row.hover();
        await page.mouse.wheel(0, 120);
        await expect
          .poll(() => row.evaluate((el) => [el.scrollLeft > 1, el.scrollLeft + el.clientWidth < el.scrollWidth - 1]))
          .toEqual([true, true]);
        // the fade at both cut ends is a mask on the row
        await expect(row).toHaveCSS('mask-image', /linear-gradient/);
        await expect(frontView(page).getByRole('button', { name: 'session controls' })).toBeVisible();
        await page.mouse.move(640, 500);
        await shoot(page, testInfo, platform, 'twelve-tabs-scrolled');
      } finally {
        await stopHosts(hosts);
      }
    });
  });
}
