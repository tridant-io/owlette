/**
 * swoop — owlette swoop's title bar. the app's windows have no native frame,
 * so under its ua token the page draws the window's controls and drives the
 * window through the app's bridge, `window.__TAURI__`. playwright has no
 * bridge, so a stand-in records what the page asks of its window.
 *
 * the session bar is the title bar on top, its buttons its full height; on a
 * side the controls move to a half-height strip across the top that lets
 * presses through everywhere else, so the picture keeps the window's full
 * height. the picker's header and every auth page carry the same controls, at
 * full height. in a browser none of it exists. fullscreen in the app says how
 * to leave it from inside the stage; a browser leaves that to chrome.
 *
 * no streamer and no swoop on site-A here: the page refuses the session and
 * stays put with its bar, which is all the title bar needs.
 *
 * an account's passkey in the app goes through the browser: the app's dialog
 * opens the verify page, a signed-in browser passes a code there, and the app's
 * poll retries the session, which the server now grants without a proof. an
 * account with no passkey enters its code in the app, and one with no
 * authenticator app is never asked for an authenticator code. the app
 * is a fresh context with the app's ua, signed in through app-link as the real
 * one is; its popup only gives up the url the real app hands the system browser.
 * a second factor the browser passed under five minutes ago is itself the
 * step-up, so the app takes control of the first machine with no dialog; the
 * dialog spec dates the browser's second factor back on the app-link record.
 *
 * a session that drops is found again where it is. that one runs through the
 * fake host (`e2e/helpers/swoopHost.ts`), since only a session that ran can drop.
 */

import crypto from 'crypto';
import { test, expect, devices, type Browser, type Page } from '../../helpers/test';
import { authenticator } from 'otplib';
import { E2E_BASE_URL, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { roleState } from '../../helpers/roles';
import { grantMembership, heartbeatOnlineMachines, seedMachine, seedSite } from '../../helpers/seed';
import { FakeSwoopHost, presentedPicture } from '../../helpers/swoopHost';
import { expectSignedInFooterOnOneLine } from '../../helpers/signedInFooter';

const SITE_ID = 'site-A';
const MACHINE_ID = 'e2e-swoop-viewer-app';
const SESSION = `/swoop/${SITE_ID}/${MACHINE_ID}`;
// the desktop chrome ua is a windows one, so the page draws windows' buttons
const APP_UA = `${devices['Desktop Chrome'].userAgent} owlette-swoop-viewer/0.0.0`;
const MAC_APP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) owlette-swoop-viewer/0.0.0';

// the bar's own controls; the strip, fixed to the window, sits inside the bar too
const BAR_CONTROLS = ':scope > [data-testid="window-controls"]';

const machineDoc = () => getAdminDb().doc(`sites/${SITE_ID}/machines/${MACHINE_ID}`);

test.beforeEach(() => heartbeatOnlineMachines(SITE_ID));

test.beforeAll(async () => {
  // no monitors: the hardware subdoc would outlive the machine doc's delete.
  await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
  await machineDoc().set({ capabilities: { swoop: 1 } }, { merge: true });
});

test.afterAll(async () => {
  await machineDoc().delete();
});

/**
 * the app's `window.__TAURI__`, as far as the pages use it, recording each call:
 * the title bar's in `__tauriCalls`, the window themes the page hands over (for
 * its edge) apart in `__tauriThemes`, so neither list hides the other.
 */
async function fakeBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const calls: string[] = [];
    const themes: (string | null)[] = [];
    const appWindow = {
      minimize: async () => void calls.push('minimize'),
      toggleMaximize: async () => void calls.push('toggleMaximize'),
      close: async () => void calls.push('close'),
      isMaximized: async () => false,
      onResized: async () => () => {},
      setTheme: async (theme: string | null) => void themes.push(theme),
    };
    Object.assign(window, {
      __tauriCalls: calls,
      __tauriThemes: themes,
      __TAURI__: { window: { getCurrentWindow: () => appWindow } },
    });
  });
}

/**
 * whether a press at x, y moves the window, by tauri's drag script: it lands on
 * an element marked to drag itself, or anywhere under one marked `deep`. the
 * points asked about here are never on a control, which would block it.
 */
const dragsAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([px, py]) => {
      const hit = document.elementFromPoint(px, py);
      const own = hit?.getAttribute('data-tauri-drag-region');
      return own === '' || own === 'true' || hit?.closest('[data-tauri-drag-region="deep"]') != null;
    },
    [x, y] as const,
  );

const bridgeCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as { __tauriCalls: string[] }).__tauriCalls);

const bridgeThemes = (page: Page) =>
  page.evaluate(() => (window as unknown as { __tauriThemes: (string | null)[] }).__tauriThemes);

const barAt = (page: Page, position: 'top' | 'left' | 'right') =>
  page.addInitScript((p) => localStorage.setItem('owlette.swoop.barPosition', p), position);

/**
 * the stage in fullscreen. the bar's fullscreen button needs a live session,
 * which the refused one here never is, so the page asks directly: playwright's
 * evaluate carries a user gesture in chromium, as the button's click would.
 */
const stageFullscreen = (page: Page) =>
  page.getByTestId('swoop-stage').evaluate(async (stage) => {
    await stage.requestFullscreen();
    return document.fullscreenElement === stage;
  });

test.describe('inside owlette swoop — admin on site-A', () => {
  test.use({ ...roleState('admin'), userAgent: APP_UA });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await fakeBridge(page);
  });

  test('the session bar on top is the title bar, ending in the window controls', async ({ page }) => {
    await barAt(page, 'top');
    await page.goto(SESSION);
    const bar = page.getByTestId('session-bar');
    const controls = bar.locator(BAR_CONTROLS);
    await expect(controls).toBeVisible();
    await expect(bar).toHaveAttribute('data-tauri-drag-region', 'deep');
    await expect(page.getByTestId('swoop-window-strip')).toBeHidden();
    // the refused session holds no seat, so close below closes at once
    await expect(page.getByTestId('session-badge')).toHaveText('disconnected');

    // flush with the window's top right corner, as windows draws them
    const box = (await controls.boundingBox())!;
    expect(box.y).toBe(0);
    expect(box.x + box.width).toBeGreaterThan(1599);

    // the bar's full height: half height is for a side bar's strip only
    const closeButton = controls.getByRole('button', { name: 'close' });
    const barBox = (await bar.boundingBox())!;
    for (const name of ['minimize', 'maximize', 'close']) {
      const button = (await controls.getByRole('button', { name }).boundingBox())!;
      expect([name, button.y, button.height]).toEqual([name, 0, barBox.height]);
    }

    await page.mouse.move(800, 450);
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await test.info().attach('window buttons, top bar', {
      body: await page.screenshot({ clip: { x: 1600 - 360, y: 0, width: 360, height: 96 }, animations: 'disabled' }),
      contentType: 'image/png',
    });

    await controls.getByRole('button', { name: 'minimize' }).click();
    await controls.getByRole('button', { name: 'maximize' }).click();
    await closeButton.click();
    expect(await bridgeCalls(page)).toEqual(['minimize', 'toggleMaximize', 'close']);
    await test.info().attach('top', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('with the bar on a side, half-height controls float at the top right and the picture keeps the full height', async ({
    page,
  }) => {
    await barAt(page, 'left');
    await page.goto(SESSION);
    const strip = page.getByTestId('swoop-window-strip');
    const controls = strip.getByTestId('window-controls');
    await expect(controls).toBeVisible();
    await expect(page.getByTestId('session-bar').locator(BAR_CONTROLS)).toBeHidden();
    // the refused session holds no seat, so close below closes at once
    await expect(page.getByTestId('session-badge')).toHaveText('disconnected');

    const row = (await strip.boundingBox())!;
    expect([row.y, row.height]).toEqual([0, 24]);
    const box = (await controls.boundingBox())!;
    expect(box.x + box.width).toBeGreaterThan(1599);
    for (const name of ['minimize', 'maximize', 'close']) {
      const button = (await controls.getByRole('button', { name }).boundingBox())!;
      expect([name, button.y, button.height]).toEqual([name, 0, 24]);
    }

    // nothing above them: the picture and the side bar run the window's full height
    const stage = (await page.locator('video[aria-label="remote screen"]').locator('..').boundingBox())!;
    expect([stage.y, stage.height]).toEqual([0, 900]);
    const bar = (await page.getByTestId('session-bar').boundingBox())!;
    expect([bar.y, bar.height]).toEqual([0, 900]);

    // the strip takes no press outside the controls and their drag handle: the
    // picture under the rest of it stays the machine's
    const handle = (await strip.getByTestId('swoop-window-drag').boundingBox())!;
    const outsideStrip = await page.evaluate(
      (points) =>
        points.map(([x, y]) => !document.elementFromPoint(x, y)?.closest('[data-testid="swoop-window-strip"]')),
      [
        [800, 12],
        [100, 4],
        [handle.x - 8, 12],
      ],
    );
    expect(outsideStrip).toEqual([true, true, true]);

    await page.mouse.move(800, 450);
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await test.info().attach('window buttons, side bar', {
      body: await page.screenshot({ clip: { x: 1600 - 360, y: 0, width: 360, height: 96 }, animations: 'disabled' }),
      contentType: 'image/png',
    });

    await controls.getByRole('button', { name: 'close' }).click();
    expect(await bridgeCalls(page)).toEqual(['close']);
    await test.info().attach('left', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('a right bar starts below the half-height controls on the edge they share', async ({ page }) => {
    await barAt(page, 'right');
    await page.goto(SESSION);
    const bar = page.getByTestId('session-bar');
    await expect(page.getByTestId('swoop-window-strip').getByTestId('window-controls')).toBeVisible();
    await expect(page.getByTestId('session-badge')).toHaveText('disconnected');

    const box = (await bar.boundingBox())!;
    expect([box.y, box.height]).toEqual([0, 900]);
    expect(box.x + box.width).toBeGreaterThan(1599);
    // the bar's first control, the way back, sits clear of the strip's 24 px
    const first = (await bar.locator('a:visible, button:visible').first().boundingBox())!;
    expect(first.y).toBeGreaterThanOrEqual(24);

    await page.mouse.move(800, 450);
    await test.info().attach('window buttons, right bar', {
      body: await page.screenshot({ clip: { x: 1600 - 360, y: 0, width: 360, height: 96 }, animations: 'disabled' }),
      contentType: 'image/png',
    });
  });

  test('fullscreen says how to leave it, inside the stage, then lets the notice go', async ({ page }) => {
    await page.goto(SESSION);
    // the refused session's badge is drawn by the hydrated page, so the stage is listening
    await expect(page.getByTestId('session-badge')).toBeVisible();
    expect(await stageFullscreen(page)).toBe(true);

    const hint = page.getByTestId('fullscreen-hint');
    await expect(hint).toHaveText('press and hold esc to exit fullscreen');
    await expect(hint).toHaveAttribute('role', 'status');
    await test.info().attach('fullscreen hint', { body: await page.screenshot(), contentType: 'image/png' });
    // four seconds and a fade
    await expect(hint).toHaveCount(0, { timeout: 8000 });
  });

  test("the main menu's header is the title bar: the session tabs lead it, and the site sits at its end, before the window's buttons", async ({
    page,
  }) => {
    await page.goto('/swoop');
    const header = page.getByTestId('swoop-picker').getByRole('banner');
    await expect(header).toHaveAttribute('data-tauri-drag-region', 'deep');
    await header.getByRole('button', { name: 'maximize' }).click();
    expect(await bridgeCalls(page)).toEqual(['toggleMaximize']);
    // the tabs took the mark's place, and with none open the main menu's own chip leads
    await expect(header.getByTestId('swoop-picker-mark')).toHaveCount(0);
    const chip = (await header.getByTestId('new-session-chip').boundingBox())!;
    const bar = (await header.boundingBox())!;
    expect(chip.x).toBeLessThanOrEqual(bar.x + 16);
    // the site in the bar's far half, past the tabs and short of the window's buttons, centered on the bar's height
    const site = (await header.getByTestId('swoop-picker-site').boundingBox())!;
    expect(site.x).toBeGreaterThan(Math.max(chip.x + chip.width, bar.x + bar.width / 2));
    expect(site.x + site.width).toBeLessThan((await header.getByTestId('window-controls').boundingBox())!.x);
    expect(Math.abs(site.y + site.height / 2 - (bar.y + bar.height / 2))).toBeLessThanOrEqual(1);
    await test.info().attach('main menu header', { body: await header.screenshot(), contentType: 'image/png' });
  });

  test("the page hands its window the theme it shows, for the window's edge", async ({ page }) => {
    // each load gets a fresh stand-in, so each check reads that load's calls
    await page.goto('/swoop');
    await page.evaluate(() => localStorage.setItem('owlette_theme', 'dark'));
    await page.reload();
    await expect(page.getByTestId('swoop-picker')).toBeVisible();
    await expect.poll(() => bridgeThemes(page)).toContain('dark');
    // 'system' hands back none, so the window follows the os as the page does
    await page.evaluate(() => localStorage.setItem('owlette_theme', 'system'));
    await page.reload();
    await expect(page.getByTestId('swoop-picker')).toBeVisible();
    await expect.poll(() => bridgeThemes(page)).toContain(null);
  });
});

test.describe('inside owlette swoop on a mac — admin on site-A', () => {
  test.use({ ...roleState('admin'), userAgent: MAC_APP_UA });

  test("the main menu has no header: its top bar holds the session tabs after the traffic lights, and the site at its end", async ({
    page,
  }) => {
    await fakeBridge(page);
    await page.goto('/swoop');
    const picker = page.getByTestId('swoop-picker');
    // the menu bar already names the app
    await expect(picker.getByRole('banner')).toHaveCount(0);
    await expect(picker.getByTestId('swoop-picker-mark')).toHaveCount(0);
    const top = picker.getByTestId('swoop-picker-top');
    await expect(top).toHaveAttribute('data-tauri-drag-region', 'deep');
    await expect(top).toHaveCSS('height', '48px');
    // the traffic lights keep their room at the bar's start, and the tabs start after it
    const bar = (await top.boundingBox())!;
    const chip = (await top.getByTestId('new-session-chip').boundingBox())!;
    expect(chip.x).toBeGreaterThanOrEqual(86);
    const site = (await top.getByTestId('swoop-picker-site').boundingBox())!;
    expect(site.x).toBeGreaterThan(Math.max(chip.x + chip.width, bar.width / 2));
    expect(site.x + site.width).toBeLessThanOrEqual(bar.width);
    expect(Math.abs(site.y + site.height / 2 - bar.height / 2)).toBeLessThanOrEqual(1);
    // a mac window has no such edge, and its theme is app-wide
    expect(await bridgeThemes(page)).toEqual([]);
    await test.info().attach('mac main menu top', { body: await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 160 } }), contentType: 'image/png' });
  });
});

test.describe('inside owlette swoop — signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] }, userAgent: APP_UA });

  test('the login page carries the window controls in a strip of their own', async ({ page }) => {
    await fakeBridge(page);
    await page.goto('/login');
    const strip = page.getByTestId('swoop-window-strip');
    await expect(strip.getByRole('button', { name: 'close' })).toBeVisible();
    await strip.getByRole('button', { name: 'close' }).click();
    expect(await bridgeCalls(page)).toEqual(['close']);
  });

  test("the server's html is already the app's login, so the browser's never flashes first", async ({ page }) => {
    const served = async (userAgent: string) => {
      const res = await page.request.get('/login', { headers: { 'user-agent': userAgent } });
      expect(res.ok()).toBe(true);
      return res.text();
    };
    const app = await served(APP_UA);
    expect(app).toContain('sign in with your browser');
    expect(app).toContain('data-testid="swoop-window-strip"');
    expect(app).not.toContain('continue with Google');
    // a browser's request gets the browser's login
    const browser = await served(devices['Desktop Chrome'].userAgent);
    expect(browser).toContain('continue with Google');
    expect(browser).not.toContain('sign in with your browser');
    expect(browser).not.toContain('data-testid="swoop-window-strip"');
  });

  test("the login page is the app's own: owlette swoop, no site footer, the email form behind its link", async ({
    page,
  }) => {
    // owlette swoop's main window
    await page.setViewportSize({ width: 1060, height: 680 });
    await fakeBridge(page);
    await page.goto('/login');

    await expect(page.getByRole('heading', { level: 1, name: 'owlette swoop' })).toBeVisible();
    await expect(page.getByText('keep your installation running')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'privacy' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'sign up' })).toBeVisible();
    // owlette swoop's own small eye, not owlette's full one
    await expect(page.locator('img[src*="owlette-swoop-icon.png"]')).toBeVisible();

    // a press on the page's background lands on the window's drag surface
    expect(await dragsAt(page, 20, 340)).toBe(true);
    expect(await dragsAt(page, 1040, 660)).toBe(true);

    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
        colorScheme === 'dark',
      );
      const path = test.info().outputPath(`swoop-login-${colorScheme}.png`);
      await page.screenshot({ path, animations: 'disabled' });
      await test.info().attach(`login ${colorScheme}`, { path, contentType: 'image/png' });
    }

    await expect(page.getByLabel('email')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'forgot password?' })).toHaveCount(0);
    await page.getByRole('button', { name: 'or use your email and password' }).click();
    await expect(page.getByLabel('email')).toBeFocused();
    await expect(page.getByLabel('password')).toBeVisible();
    await expect(page.getByRole('link', { name: 'forgot password?' })).toBeVisible();
    const open = test.info().outputPath('swoop-login-email.png');
    await page.screenshot({ path: open, animations: 'disabled' });
    await test.info().attach('login email open', { path: open, contentType: 'image/png' });
  });
});

test.describe('inside owlette swoop on a mac — signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] }, userAgent: MAC_APP_UA });

  test('the login page shows the logo and leaves the name to the menu bar', async ({ page }) => {
    await page.setViewportSize({ width: 1060, height: 680 });
    await page.goto('/login');
    await expect(page.locator('img[src*="owlette-swoop-icon.png"]')).toBeVisible();
    // still the page's heading for a screen reader, drawn nowhere
    const heading = page.getByRole('heading', { level: 1, name: 'owlette swoop' });
    await expect(heading).toHaveCount(1);
    await expect(heading.getByText('owlette swoop')).toHaveClass(/sr-only/);
    await expect(page.getByTestId('swoop-login-mark')).toHaveCount(0);
    await test.info().attach('mac login', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
  });
});

/**
 * the auth card's gaps to the window's top and bottom edges match. in a browser
 * the card keeps clear of the site footer, which owlette swoop does not show.
 */
async function expectCardCentred(page: Page, name: string) {
  const box = await page.locator('main > [data-slot="card"]').boundingBox();
  expect(box).not.toBeNull();
  const top = box!.y;
  const bottom = page.viewportSize()!.height - (box!.y + box!.height);
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  await test.info().attach(name, { path, contentType: 'image/png' });
  expect(Math.abs(top - bottom), `top gap ${top}px, bottom gap ${bottom}px`).toBeLessThanOrEqual(2);
}

/**
 * the title bar the login draws, on every auth page: windows' three buttons at
 * the strip's full height, or on a mac only the traffic lights' room. a press
 * on the background around the card drags the window; nothing in the card is
 * under a drag surface, so its text selects and its controls click.
 */
async function expectTitleBar(page: Page, platform: 'windows' | 'mac') {
  const strip = page.getByTestId('swoop-window-strip');
  await expect(strip).toHaveCSS('height', '32px');
  if (platform === 'windows') {
    for (const name of ['minimize', 'maximize', 'close']) {
      await expect(strip.getByRole('button', { name })).toBeVisible();
    }
  } else {
    await expect(strip.getByRole('button')).toHaveCount(0);
    await expect(strip.locator('[data-tauri-drag-region]')).toHaveCSS('width', '86px');
  }
  expect(await dragsAt(page, 20, 340)).toBe(true);
  const outsideDrag = await page
    .locator('main > [data-slot="card"]')
    .evaluate(
      (card) =>
        !card.hasAttribute('data-tauri-drag-region') &&
        card.closest('[data-tauri-drag-region="deep"]') === null &&
        card.querySelector('[data-tauri-drag-region]') === null,
    );
  expect(outsideDrag).toBe(true);
}

/**
 * records every toast the page shows from its first paint, so a toast that has
 * timed out by the time the page is checked still counts. call before `goto`.
 */
async function watchToasts(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { __toastsSeen: seen });
    new MutationObserver(() => {
      for (const toast of document.querySelectorAll('[data-sonner-toast]')) {
        const text = toast.textContent ?? '';
        if (!seen.includes(text)) seen.push(text);
      }
    }).observe(document, { childList: true, subtree: true });
  });
}

/** the two-factor screen, rendered, says what it wants in its title: no toast repeats it, now or on the way. */
async function expectNoToast(page: Page) {
  await expect(page.getByPlaceholder('000000')).toBeVisible();
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __toastsSeen: string[] }).__toastsSeen)).toEqual([]);
}

/** owlette swoop's email sign-in, which waits behind its link. */
async function appEmailSignIn(page: Page, user: { email: string; password: string }) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'or use your email and password' }).click();
  await page.getByLabel('email').fill(user.email);
  await page.getByLabel('password').fill(user.password);
  await page.getByRole('button', { name: 'sign in with email' }).click();
}

for (const [platform, userAgent] of [
  ['windows', APP_UA],
  ['mac', MAC_APP_UA],
] as const) {
  test.describe(`inside owlette swoop on ${platform} — the auth screens after the login`, () => {
    test.use({ storageState: { cookies: [], origins: [] }, userAgent, colorScheme: 'dark' });
    // a sign-in, then a code that may wait out the end of its 30 s step
    test.setTimeout(90_000);

    test.beforeEach(async ({ page }) => {
      // the window the card was reported off-centre in
      await page.setViewportSize({ width: 1190, height: 730 });
    });

    test('the two-factor screen: in the middle of the window, under the title bar, no passkey, and a code signs in', async ({
      page,
    }) => {
      const user = await seedDedicatedUser(dedicatedUser('member', `swoop-centred-${platform}-${Date.now()}`));
      const secret = authenticator.generateSecret();
      await getAdminDb().collection('users').doc(user.uid).set(
        { mfaEnrolled: true, requiresMfaSetup: false, mfaSecret: secret },
        { merge: true },
      );
      await watchToasts(page);
      await appEmailSignIn(page, user);
      await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
      await expect(page.getByPlaceholder('000000')).toBeVisible();
      await expectNoToast(page);
      await expectCardCentred(page, `swoop-verify-2fa-${platform}`);
      await expectTitleBar(page, platform);
      // passkeys do not run inside the app (adr 0012), as its login knows
      await expect(page.getByRole('button', { name: /passkey/ })).toHaveCount(0);

      if (authenticator.timeRemaining() <= 5) await page.waitForTimeout((authenticator.timeRemaining() + 1) * 1000);
      await page.getByPlaceholder('000000').fill(authenticator.generate(secret));
      await page.getByRole('button', { name: 'verify', exact: true }).click();
      await expect(page).not.toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    });

    test('a sign-in link that no longer works sits in the middle of the window, under the title bar', async ({ page }) => {
      await page.goto(`/app-link?code=${'x'.repeat(24)}&next=${encodeURIComponent('/swoop')}`);
      await expect(page.getByRole('alert').filter({ hasText: 'that sign-in link is no longer valid' })).toBeVisible({
        timeout: 20_000,
      });
      await expectCardCentred(page, `swoop-app-link-${platform}`);
      await expectTitleBar(page, platform);
    });

    test('sign up, forgot password and two-factor setup: in the middle of the window, under the title bar; setup offers no passkey, and its backup codes select', async ({
      page,
    }) => {
      const user = await seedDedicatedUser(dedicatedUser('member', `swoop-setup-${platform}-${Date.now()}`));
      // the first two are for the signed out, so they come before the sign-in the third needs
      for (const path of ['/register', '/forgot-password', '/setup-2fa']) {
        if (path === '/setup-2fa') {
          await appEmailSignIn(page, user);
          await expect(page).not.toHaveURL(/\/login/, { timeout: 20_000 });
        }
        await page.goto(path);
        await expect(page.locator('main > [data-slot="card"]')).toBeVisible();
        await expectCardCentred(page, `swoop-${path.slice(1)}-${platform}`);
        await expectTitleBar(page, platform);
      }

      await expect(page.getByRole('button', { name: /passkey/ })).toHaveCount(0);
      await expect(page.getByText('passkeys cannot be created inside owlette swoop')).toBeVisible();

      await page.getByRole('button', { name: /authenticator app/ }).click();
      // the secret is minted with the qr code, so it is only there once the code shows
      await expect(page.getByAltText(/2FA QR Code/i)).toBeVisible();
      const secret = await page.locator('input[readonly]').inputValue();
      await page.getByRole('button', { name: /continue to verification/i }).click();
      if (authenticator.timeRemaining() <= 5) await page.waitForTimeout((authenticator.timeRemaining() + 1) * 1000);
      await page.getByPlaceholder('000000').fill(authenticator.generate(secret));
      await page.getByRole('button', { name: /verify & enable 2FA/i }).click();
      await expect(page.getByText(/save backup codes/i)).toBeVisible();

      // copy all codes falls back to "select the codes and copy": a press on a code selects it
      const code = page.getByText(/^[0-9A-F]{8,}$/).first();
      await code.scrollIntoViewIfNeeded();
      const box = (await code.boundingBox())!;
      expect(await dragsAt(page, box.x + box.width / 2, box.y + box.height / 2)).toBe(false);
      await code.click({ clickCount: 3 });
      expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain(await code.textContent());
    });
  });
}

test.describe('in a browser — signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the two-factor screen offers a passkey, with no title bar and no toast', async ({ page }) => {
    const user = await seedDedicatedUser(dedicatedUser('member', `browser-passkey-${Date.now()}`));
    await getAdminDb().collection('users').doc(user.uid).set(
      {
        mfaEnrolled: true,
        requiresMfaSetup: false,
        mfaSecret: authenticator.generateSecret(),
        mfaFactors: { totp: true, passkeys: 1 },
      },
      { merge: true },
    );
    await watchToasts(page);
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await expectNoToast(page);
    await expect(page.getByTestId('swoop-window-strip')).toHaveCount(0);
    await expect(page.locator('[data-tauri-drag-region]')).toHaveCount(0);
  });
});

test.describe('in a browser — admin on site-A', () => {
  test.use(roleState('admin'));

  test('no window controls, no strip, no drag surface anywhere', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await fakeBridge(page);
    await page.goto(SESSION);
    // the refused session's badge is drawn by the hydrated page, so absence below means something
    await expect(page.getByTestId('session-badge')).toBeVisible();
    await expect(page.getByTestId('window-controls')).toHaveCount(0);
    await expect(page.getByTestId('swoop-window-strip')).toHaveCount(0);
    await expect(page.locator('[data-tauri-drag-region]')).toHaveCount(0);
    // chrome says how to leave fullscreen itself, so the page does not. the bar's
    // button turning to "exit" shows the page heard the change
    expect(await stageFullscreen(page)).toBe(true);
    await expect(page.getByRole('button', { name: 'exit fullscreen' })).toBeAttached();
    await expect(page.getByTestId('fullscreen-hint')).toHaveCount(0);

    await page.goto('/swoop');
    await expect(page.getByTestId('swoop-picker-site')).toBeVisible();
    await expect(page.getByTestId('window-controls')).toHaveCount(0);
    await expect(page.locator('[data-tauri-drag-region]')).toHaveCount(0);
  });
});

test.describe('inside owlette swoop — the step-up passed in the browser', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  // a totp sign-in, then a step-up code that has to differ from it (up to 31 s), then a 3 s poll
  test.setTimeout(120_000);
  authenticator.options = { step: 30, window: 1 };

  const SUFFIX = crypto.randomBytes(4).toString('hex');
  const STEP_SITE = `site-stepup-${SUFFIX}`;
  const STEP_MACHINE = `mach-stepup-${SUFFIX}`;
  const STEP_SESSION = `/swoop/${STEP_SITE}/${STEP_MACHINE}`;

  test.beforeEach(() => heartbeatOnlineMachines(STEP_SITE));

  test.beforeAll(async () => {
    await seedSite({ id: STEP_SITE, name: `step-up ${SUFFIX}`, owner: 'someone-else', timezone: 'UTC' });
    await seedMachine(STEP_SITE, STEP_MACHINE, { monitorCount: 0 });
    await getAdminDb().doc(`sites/${STEP_SITE}/settings/swoop`).set({ enabled: true }, { merge: true });
  });

  /** a totp admin of the step-up site, with `passkeys` passkeys beside it, and its secret. */
  async function seedTotpAdmin(tag: string, passkeys = 0) {
    const user = await seedDedicatedUser(dedicatedUser('member', `${tag}-${SUFFIX}`));
    const secret = authenticator.generateSecret();
    await getAdminDb().collection('users').doc(user.uid).set(
      { mfaEnrolled: true, requiresMfaSetup: false, mfaSecret: secret, mfaFactors: { totp: true, passkeys } },
      { merge: true },
    );
    await grantMembership(STEP_SITE, user.uid, 'admin');
    return { user, secret };
  }

  /** the browser: a totp sign-in, so its session passed a second factor. returns the code it spent. */
  async function browserSignIn(page: Page, user: { email: string; password: string }, secret: string) {
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    if (authenticator.timeRemaining() <= 5) await page.waitForTimeout((authenticator.timeRemaining() + 1) * 1000);
    const spent = authenticator.generate(secret);
    await page.getByPlaceholder('000000').fill(spent);
    await page.getByRole('button', { name: /^verify$/i }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
    return spent;
  }

  /** the code that signs owlette swoop in from that browser, carrying its second factor. */
  async function mintAppLink(page: Page): Promise<string> {
    const minted = await page.evaluate(async () => {
      const res = await fetch('/api/auth/app-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      return { status: res.status, body: (await res.json()) as { code?: string } };
    });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    return minted.body.code!;
  }

  test('a second factor the browser passed moments ago lets the app take control with no dialog', async ({
    page,
    browser,
  }) => {
    const { user, secret } = await seedTotpAdmin('fresh');
    await browserSignIn(page, user, secret);
    const code = await mintAppLink(page);

    const app = await browser.newContext({ baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] }, userAgent: APP_UA });
    try {
      const appPage = await app.newPage();
      await fakeBridge(appPage);
      const first = appPage.waitForResponse(
        (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST',
        { timeout: 45_000 },
      );
      await appPage.goto(`/app-link?code=${code}&next=${encodeURIComponent(STEP_SESSION)}`);
      await expect(appPage).toHaveURL(new RegExp(`${STEP_SESSION}$`), { timeout: 20_000 });

      const grant = await first;
      expect(grant.status(), await grant.text()).toBe(201);
      expect(grant.request().postDataJSON()).not.toHaveProperty('mfaProof');
      expect(((await grant.json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
      // no streamer in the emulator: the page waits for the host, with no dialog over it
      await expect(appPage.getByText(/connecting/i).first()).toBeVisible();
      await expect(appPage.getByRole('dialog')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });

  // a granted session is what holds a seat, and this describe is where the spec gets one
  test('closing the window while the session holds a seat asks first, and cancel keeps it', async ({
    page,
    browser,
  }) => {
    const { user, secret } = await seedTotpAdmin('close');
    await browserSignIn(page, user, secret);
    const code = await mintAppLink(page);

    const app = await browser.newContext({
      baseURL: E2E_BASE_URL,
      storageState: { cookies: [], origins: [] },
      userAgent: APP_UA,
      viewport: { width: 1600, height: 900 },
    });
    try {
      const appPage = await app.newPage();
      await fakeBridge(appPage);
      await barAt(appPage, 'top');
      const first = appPage.waitForResponse(
        (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST',
        { timeout: 45_000 },
      );
      await appPage.goto(`/app-link?code=${code}&next=${encodeURIComponent(STEP_SESSION)}`);
      await expect(appPage).toHaveURL(new RegExp(`${STEP_SESSION}$`), { timeout: 20_000 });
      const grant = await first;
      expect(grant.status(), await grant.text()).toBe(201);
      // no streamer in the emulator, so connecting is as far as a session gets here: the seat is held from the grant
      await expect(appPage.getByText(/connecting/i).first()).toBeVisible();

      const close = appPage.getByTestId('session-bar').locator(BAR_CONTROLS).getByRole('button', { name: 'close' });
      const dialog = appPage.getByRole('dialog');
      await close.click();
      await expect(dialog.getByRole('heading', { name: `leave ${STEP_MACHINE} and close the window?` })).toBeVisible();
      await expect(dialog).toContainText('you leave the session. anyone else in it stays connected.');
      await dialog.getByRole('button', { name: 'cancel' }).click();
      await expect(dialog).toBeHidden();
      // escape is a cancel too
      await close.click();
      await expect(dialog).toBeVisible();
      await appPage.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      expect(await bridgeCalls(appPage)).toEqual([]);

      await close.click();
      await dialog.getByTestId('window-close-confirm').click();
      expect(await bridgeCalls(appPage)).toEqual(['close']);
    } finally {
      await app.close();
    }
  });

  /** a code that is not the one the sign-in spent: the api refuses a replayed totp. */
  async function freshTotp(page: Page, secret: string, spent: string): Promise<string> {
    let code = authenticator.generate(secret);
    if (code === spent || authenticator.timeRemaining() <= 5) {
      await page.waitForTimeout((authenticator.timeRemaining() + 1) * 1000);
      code = authenticator.generate(secret);
    }
    return code;
  }

  test('verify in your browser opens the verify page, and a code passed there lets the app take control', async ({
    page,
    browser,
  }) => {
    // the browser check stands in for a passkey, so the account holds one beside its authenticator
    const { user, secret } = await seedTotpAdmin('stepup', 1);
    const spent = await browserSignIn(page, user, secret);

    // the app, signed in from that browser, carrying its second factor, passed
    // ten minutes ago as far as the app-link record says: too old to stand in
    const code = await mintAppLink(page);
    const record = getAdminDb().doc(`app_links/${crypto.createHash('sha256').update(code).digest('hex')}`);
    await record.update({ mfaCompletedAt: Date.now() - 10 * 60 * 1000 });

    const app = await browser.newContext({ baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] }, userAgent: APP_UA });
    try {
      const appPage = await app.newPage();
      await fakeBridge(appPage);
      await appPage.goto(`/app-link?code=${code}&next=${encodeURIComponent(STEP_SESSION)}`);
      await expect(appPage).toHaveURL(new RegExp(`${STEP_SESSION}$`), { timeout: 20_000 });

      const dialog = appPage.getByRole('dialog');
      await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
      await expect(dialog.getByRole('button', { name: 'use a passkey' })).toHaveCount(0);

      const verifyRequest = app.waitForEvent('request', (r) => r.url().endsWith(`${STEP_SESSION}/verify`));
      const popupOpened = app.waitForEvent('page');
      await dialog.getByRole('button', { name: 'verify in your browser' }).click();
      const verifyUrl = (await verifyRequest).url();
      await (await popupOpened).close();
      await expect(dialog.getByRole('status')).toHaveText('waiting for your browser…');

      // armed before the browser half of the ceremony, which it also has to outlast under load
      const granted = appPage.waitForResponse(
        (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST' && r.status() === 201,
        { timeout: 90_000 },
      );

      // the browser passes the step-up on the page the app opened
      await page.goto(verifyUrl);
      await expect(
        page.getByRole('heading', { name: `allow control of ${STEP_MACHINE}?` }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'enter a code instead' }).click();
      await expect(page.getByTestId('sign-in-as-someone-else')).toBeVisible();
      await expect(page.getByTestId('signed-in-email')).toHaveText(user.email);
      await expectSignedInFooterOnOneLine(page);
      await page.getByLabel('authenticator code').fill(await freshTotp(page, secret, spent));
      await page.getByRole('button', { name: 'confirm' }).click();
      await expect(page.getByText('done, go back to owlette swoop')).toBeVisible();

      // the app's poll sees the window and retries the session with no proof in it
      const grant = await granted;
      expect(grant.request().postDataJSON()).not.toHaveProperty('mfaProof');
      expect(((await grant.json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
      await expect(dialog).toBeHidden();
    } finally {
      await app.close();
    }
  });

  /** the app, signed in from `page`'s browser, its second factor dated past standing in for the step-up. */
  async function openAgedApp(page: Page, browser: Browser) {
    const code = await mintAppLink(page);
    await getAdminDb()
      .doc(`app_links/${crypto.createHash('sha256').update(code).digest('hex')}`)
      .update({ mfaCompletedAt: Date.now() - 10 * 60 * 1000 });
    const app = await browser.newContext({ baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] }, userAgent: APP_UA });
    const appPage = await app.newPage();
    await fakeBridge(appPage);
    await appPage.goto(`/app-link?code=${code}&next=${encodeURIComponent(STEP_SESSION)}`);
    await expect(appPage).toHaveURL(new RegExp(`${STEP_SESSION}$`), { timeout: 20_000 });
    return { app, appPage };
  }

  test('an authenticator-only account enters its code in the app, with no browser check offered', async ({ page, browser }) => {
    const { user, secret } = await seedTotpAdmin('stepup-totp');
    const spent = await browserSignIn(page, user, secret);
    const { app, appPage } = await openAgedApp(page, browser);
    try {
      const dialog = appPage.getByRole('dialog');
      await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
      await expect(dialog.getByRole('button', { name: 'verify in your browser' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'use a passkey' })).toHaveCount(0);

      const granted = appPage.waitForResponse(
        (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST' && r.status() === 201,
        { timeout: 45_000 },
      );
      await dialog.getByLabel('authenticator code').fill(await freshTotp(appPage, secret, spent));
      await dialog.getByRole('button', { name: 'confirm' }).click();
      expect(((await (await granted).json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
      await expect(dialog).toBeHidden();
    } finally {
      await app.close();
    }
  });

  test('a passkey-only account: the app signs in with a backup code and says how to use the passkey, and its step-up goes to the browser, never to an authenticator code', async ({
    page,
    browser,
  }) => {
    const user = await seedDedicatedUser(dedicatedUser('member', `stepup-passkey-${SUFFIX}`));
    const hash = (code: string) => crypto.createHash('sha256').update(code).digest('hex');
    await getAdminDb().collection('users').doc(user.uid).set(
      {
        mfaEnrolled: true,
        requiresMfaSetup: false,
        // the two sign-ins below spend two; the third is the one the dialog offers
        mfaFactors: { totp: false, passkeys: 1, backupCodes: 3 },
        backupCodes: [hash('ABCDEF12'), hash('BCDEF123'), hash('CDEF1234')],
      },
      { merge: true },
    );
    await grantMembership(STEP_SITE, user.uid, 'admin');

    // signing in to the app by email: its two-factor screen
    const emailApp = await browser.newContext({ baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] }, userAgent: APP_UA });
    try {
      const appPage = await emailApp.newPage();
      await fakeBridge(appPage);
      await appEmailSignIn(appPage, user);
      await expect(appPage).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
      await expect(
        appPage.getByText('passkeys cannot be used inside owlette swoop — sign in with your browser to use yours.'),
      ).toBeVisible();
      await expect(appPage.getByRole('button', { name: /passkey/ })).toHaveCount(0);
      await expect(appPage.getByPlaceholder('000000')).toHaveCount(0);
      await expect(appPage.getByRole('button', { name: 'use authenticator app instead' })).toHaveCount(0);
      await appPage.getByPlaceholder('backup code').fill('ABCDEF12');
      await appPage.getByRole('button', { name: 'verify', exact: true }).click();
      await expect(appPage).not.toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    } finally {
      await emailApp.close();
    }

    // signing in in the browser: the passkey, or a backup code behind its link
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await page.getByRole('button', { name: 'use a backup code instead' }).click();
    await page.getByPlaceholder('backup code').fill('BCDEF123');
    await page.getByRole('button', { name: /^verify$/i }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });

    const { app, appPage } = await openAgedApp(page, browser);
    try {
      const dialog = appPage.getByRole('dialog');
      await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
      await expect(dialog.getByRole('button', { name: 'verify in your browser' })).toBeVisible();
      await expect(dialog.getByLabel('authenticator code')).toHaveCount(0);
      await expect(dialog.getByText('or enter a code')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'use a backup code instead' })).toBeVisible();
    } finally {
      await app.close();
    }
  });
});

test.describe('inside owlette swoop — a session that drops', () => {
  test.use({ storageState: { cookies: [], origins: [] }, userAgent: APP_UA });

  const SUFFIX = crypto.randomBytes(4).toString('hex');
  const DROP_SITE = `site-drop-${SUFFIX}`;
  const DROP_MACHINE = `mach-drop-${SUFFIX}`;
  const DROP_SESSION = `/swoop/${DROP_SITE}/${DROP_MACHINE}`;

  test.beforeEach(() => heartbeatOnlineMachines(DROP_SITE));

  test.beforeAll(async () => {
    await seedSite({ id: DROP_SITE, name: `drop ${SUFFIX}`, owner: 'someone-else', timezone: 'UTC' });
    await seedMachine(DROP_SITE, DROP_MACHINE, { monitorCount: 0 });
    await getAdminDb().doc(`sites/${DROP_SITE}/settings/swoop`).set({ enabled: true, membersMayWatch: true }, { merge: true });
  });

  /** the host's picture is on the page and moving: its frame count differs between two looks. */
  async function expectMovingPicture(page: Page): Promise<void> {
    let seen = -1;
    await expect
      .poll(
        async () => {
          const { playing, frames } = await presentedPicture(page);
          const moving = playing && seen >= 0 && frames !== seen;
          seen = frames;
          return moving;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
  }

  // a retry that fell due read as over while it read the session record, a round trip of 0.65 to
  // 0.9 s on dev, and the app left for its picker in that time, so the retry never dialed
  // (tec-a4d, 2026-12-20). a session's tab now stays, but one read as over is dimmed, gives up
  // fullscreen and closes without a question, so through the read the tab is still connecting.
  test('the tab stays connecting while a due retry reads the session record, and the picture comes back', async ({
    page,
    browser,
  }) => {
    // a member with no second factor: watching is all a reconnect needs
    const user = await seedDedicatedUser(dedicatedUser('member', `drop-${SUFFIX}`));
    await grantMembership(DROP_SITE, user.uid, 'member');
    await fakeBridge(page);
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: DROP_SITE, machineId: DROP_MACHINE });
    try {
      await page.goto('/login?redirect=%2Fswoop');
      await page.getByRole('button', { name: 'or use your email and password' }).click();
      await page.getByLabel(/email/i).fill(user.email);
      await page.getByLabel(/password/i).first().fill(user.password);
      await page.getByRole('button', { name: /sign in with email/i }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/swoop', { timeout: 20_000 });
      await page.goto(DROP_SESSION);
      await expectMovingPicture(page);

      // from here a read of the session record takes 1.5 s. the first tells a restart from a
      // machine that left its site; the second is the due retry's.
      let reads = 0;
      let held = () => {};
      const retryHeld = new Promise<void>((resolve) => {
        held = resolve;
      });
      await page.route(new RegExp(`/machines/${DROP_MACHINE}/swoop/sessions/[^/]+$`), async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        reads += 1;
        if (reads === 2) held();
        await route.fallback();
      });

      // the end the page reconnects from is reported to the server: the machine never hears why
      const reported = page.waitForRequest((r) => r.url().endsWith('/end-report') && r.method() === 'POST', {
        timeout: 45_000,
      });
      await host.restart();
      await retryHeld;
      // read once: a check that waits would pass anyway once the read is answered and the retry dials
      expect(await page.getByTestId('session-tab').getAttribute('data-phase')).toBe('connecting');
      expect(new URL(page.url()).pathname).toBe(DROP_SESSION);
      // the read is answered only after this, so the session the retry asks for is still to come
      await page.waitForResponse(
        (r) => r.url().endsWith(`/machines/${DROP_MACHINE}/swoop/sessions`) && r.request().method() === 'POST' && r.status() === 201,
        { timeout: 45_000 },
      );
      await expectMovingPicture(page);
      expect(new URL(page.url()).pathname).toBe(DROP_SESSION);
      const report = await reported;
      expect(report.postDataJSON()).toEqual({ viewerId: expect.any(String), reason: 'host_gone', hidden: false });
      expect((await report.response())?.status()).toBe(204);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });
});
