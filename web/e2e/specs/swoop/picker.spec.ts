/**
 * swoop — the picker at `/swoop`, owlette swoop's home and a page of its own
 * in a browser. a site with swoop on, one online machine that can stream and
 * one offline: the online card opens the viewer in a window of its own, the
 * offline one says why it can't. the online card's menu hands the machine to
 * owlette swoop with a sign-in code. inside the app (its ua token) the page
 * is the main menu: no way back to the dashboard and no such item; a card
 * opens the session as a session tab in the same window, the bar's `+` comes
 * back to the main menu, and the card's menu or shift+enter opens it in a new
 * window. signed
 * out, it goes through the login and the second factor and comes back. the
 * cards are one size, grouped in the middle of the page, one to a row on a
 * phone. the online card names who is in its machine's session, and the
 * offline one nobody. a card's menu, on its corner button or a right-click,
 * opens over the page: control, view, and its displays, each of which opens
 * the machine on it.
 *
 * a site and users of the spec's own, so no fixture's saved site moves.
 */

import crypto from 'crypto';
import { test, expect, devices, type Page } from '../../helpers/test';
import { authenticator } from 'otplib';
import { getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { grantMembership, seedMachine, seedSite, type TestUser } from '../../helpers/seed';
import { unspentTotp } from '../../helpers/totp';
import { FakeSwoopHost } from '../../helpers/swoopHost';

authenticator.options = { step: 30, window: 1 };
test.use({ storageState: { cookies: [], origins: [] } });
// a totp sign-in may wait out the end of a period: up to 6 s.
test.setTimeout(90_000);

const SUFFIX = crypto.randomBytes(4).toString('hex');
const SITE_ID = `site-swoop-picker-${SUFFIX}`;
const SITE_NAME = `Swoop picker ${SUFFIX}`;
const ONLINE_ID = `mach-picker-online-${SUFFIX}`;
const OFFLINE_ID = `mach-picker-offline-${SUFFIX}`;
const APP_LINK_CODE = 'testcodetestcode_1234';

let viewer: TestUser;
let mfaViewer: TestUser;
let mfaSecret = '';
// a second factor of its own, so its sign-in never spends the code another test's just did
let displayViewer: TestUser;
let displaySecret = '';

test.beforeAll(async () => {
  const db = getAdminDb();
  await seedSite({ id: SITE_ID, name: SITE_NAME, owner: 'someone-else', timezone: 'UTC' });
  // two displays, the second turned on its side: its picture is 1080 wide
  await seedMachine(SITE_ID, ONLINE_ID, {
    monitors: [
      { widthPx: 1920, heightPx: 1080, friendlyName: 'Wall' },
      { widthPx: 1920, heightPx: 1080, rotation: 90, friendlyName: 'Totem' },
    ],
  });
  await seedMachine(SITE_ID, OFFLINE_ID, { monitorCount: 0, heartbeatOffsetSec: 3600 });
  // seedMachine writes without merge, so the swoop fields land after it.
  await db.doc(`sites/${SITE_ID}/machines/${ONLINE_ID}`).set({ capabilities: { swoop: 1 } }, { merge: true });
  await db
    .doc(`sites/${SITE_ID}/machines/${OFFLINE_ID}`)
    .set({ online: false, capabilities: { swoop: 1 } }, { merge: true });
  await db.doc(`sites/${SITE_ID}/settings/swoop`).set({ enabled: true }, { merge: true });

  // `sites: []`: dedicatedUser puts every user on site-A, which would sort ahead of this one.
  viewer = await seedDedicatedUser({ ...dedicatedUser('member', `swoop-picker-${SUFFIX}`), sites: [] });
  await grantMembership(SITE_ID, viewer.uid, 'admin');

  mfaViewer = await seedDedicatedUser({ ...dedicatedUser('member', `swoop-picker-mfa-${SUFFIX}`), sites: [] });
  mfaSecret = authenticator.generateSecret();
  await db.collection('users').doc(mfaViewer.uid).set(
    {
      mfaEnrolled: true,
      requiresMfaSetup: false,
      mfaSecret,
      mfaFactors: { totp: true, passkeys: 0 },
    },
    { merge: true },
  );
  await grantMembership(SITE_ID, mfaViewer.uid, 'admin');

  displayViewer = await seedDedicatedUser({ ...dedicatedUser('member', `swoop-picker-display-${SUFFIX}`), sites: [] });
  displaySecret = authenticator.generateSecret();
  await db.collection('users').doc(displayViewer.uid).set(
    { mfaEnrolled: true, requiresMfaSetup: false, mfaSecret: displaySecret, mfaFactors: { totp: true, passkeys: 0 } },
    { merge: true },
  );
  await grantMembership(SITE_ID, displayViewer.uid, 'admin');
});

async function fillLogin(page: Page, user: TestUser, { inApp = false } = {}): Promise<void> {
  // inside owlette swoop the email form waits behind its link
  if (inApp) await page.getByRole('button', { name: 'or use your email and password' }).click();
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
}

/** a code with time left on it, so it is not refused on the period's last tick. */
async function freshTotp(page: Page): Promise<string> {
  if (authenticator.timeRemaining() <= 5) {
    await page.waitForTimeout((authenticator.timeRemaining() + 1) * 1000);
  }
  return authenticator.generate(mfaSecret);
}

test('cards say which machine can be watched, and the online one opens the viewer', async ({ page, context }) => {
  await page.goto('/login?redirect=%2Fswoop');
  await fillLogin(page, viewer);
  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

  await expect(page.getByTestId('swoop-picker-site')).toContainText(SITE_NAME);
  const online = page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`);
  const offline = page.getByTestId(`swoop-picker-machine-${OFFLINE_ID}`);
  await expect(online).toBeEnabled();
  await expect(page.getByTestId(`swoop-picker-reason-${ONLINE_ID}`)).toHaveCount(0);
  await expect(offline).toBeDisabled();
  await expect(page.getByTestId(`swoop-picker-reason-${OFFLINE_ID}`)).toHaveText('offline');
  await expect(page.getByTestId('swoop-picker-dashboard-link')).toBeVisible();

  // `noopener` leaves the popup no opener, so it is caught as the context's new page.
  const popupPromise = context.waitForEvent('page');
  await online.click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}$`));
  await popup.close();
});

test("the online card's menu hands the machine to owlette swoop, signed in", async ({ page }) => {
  // the link goes to the os, which tells the page nothing back. the navigation
  // api's navigate event is where the page's attempt shows; cancelling it keeps
  // chromium off a scheme it has no handler for.
  await page.addInitScript(() => {
    const w = window as unknown as { __appLinks: string[]; navigation: EventTarget };
    w.__appLinks = [];
    w.navigation.addEventListener('navigate', (event) => {
      const { url } = (event as Event & { destination: { url: string } }).destination;
      if (!url.startsWith('owlette-swoop:')) return;
      w.__appLinks.push(url);
      event.preventDefault();
    });
  });
  const mints: string[] = [];
  await page.route('**/api/auth/app-link', async (route) => {
    mints.push(route.request().method());
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ code: APP_LINK_CODE, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    });
  });

  await page.goto('/login?redirect=%2Fswoop');
  await fillLogin(page, viewer);
  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

  await expect(page.getByTestId(`swoop-picker-machine-${OFFLINE_ID}`)).toBeDisabled();
  // a card that cannot open has no menu
  await expect(page.getByTestId(`swoop-picker-more-${OFFLINE_ID}`)).toHaveCount(0);
  await page.getByTestId(`swoop-picker-more-${ONLINE_ID}`).click();
  const app = page.getByTestId(`swoop-picker-app-${ONLINE_ID}`);
  await expect(app).toHaveText('open in owlette swoop');
  await app.click();

  const host = new URL(page.url()).host;
  const next = encodeURIComponent(`/swoop/${SITE_ID}/${ONLINE_ID}`);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __appLinks: string[] }).__appLinks))
    .toEqual([`owlette-swoop://${host}/app-link?code=${APP_LINK_CODE}&next=${next}`]);
  expect(mints).toEqual(['POST']);

  // nothing took the link and the page kept its focus: the app is offered instead.
  await expect(page.getByText("the owlette swoop desktop app isn't installed on this computer")).toBeVisible();
  await expect(page.getByRole('button', { name: 'get it' })).toBeVisible();
});

test("a card names who is in its machine's session, and an offline card nobody", async ({ page }) => {
  const db = getAdminDb();
  const machineDocs = [ONLINE_ID, OFFLINE_ID].map((id) => db.doc(`sites/${SITE_ID}/machines/${id}`));
  // what the server mirrors from the session records; on the offline machine it is a stale copy
  const mirror = {
    capabilities: { swoop: 1 },
    swoopViewers: 2,
    swoopSeats: [
      { uid: 'uid-ada', displayName: 'Ada Lovelace', ctl: true },
      { uid: 'uid-bob', displayName: 'Bob Watcher', ctl: false },
    ],
  };
  await Promise.all(machineDocs.map((machineDoc) => machineDoc.set(mirror, { merge: true })));
  try {
    await page.goto('/login?redirect=%2Fswoop');
    await fillLogin(page, viewer);
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

    const online = page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`);
    await expect(online.getByText('Ada L.', { exact: true })).toBeVisible();
    await expect(online.getByText('Bob W.', { exact: true })).toBeVisible();
    await expect(online.getByTitle('Ada Lovelace, Bob Watcher')).toBeVisible();
    // what a screen reader hears in place of the short names
    await expect(online).toHaveAccessibleName(/2 in the session: Ada Lovelace, Bob Watcher/);
    // a picture, not an assertion: the people sit on the card's right without growing it
    await test.info().attach('card with people', { body: await online.screenshot(), contentType: 'image/png' });
    await test.info().attach('picker with people', { body: await page.screenshot(), contentType: 'image/png' });

    const offline = page.getByTestId(`swoop-picker-machine-${OFFLINE_ID}`);
    await expect(offline).toBeDisabled();
    await expect(offline).not.toContainText('Ada');
    await expect(offline).not.toContainText('in the session');
  } finally {
    // every other test here reads the same two cards
    await Promise.all(
      machineDocs.map((machineDoc) => machineDoc.set({ swoopViewers: 0, swoopSeats: [] }, { merge: true })),
    );
  }
});

test.describe('inside owlette swoop', () => {
  test.use({ userAgent: `${devices['Desktop Chrome'].userAgent} owlette-swoop-viewer/0.0.0` });

  /** the bar's own `end session`: a tab's ✕ is named after its machine. */
  const endSession = (page: Page) => page.getByTestId('session-bar').getByRole('button', { name: 'end session', exact: true });

  test('the main menu is home: no way back to the dashboard, no way into the app it already is, and its new session chip names the release', async ({
    page,
  }) => {
    await page.goto('/login?redirect=%2Fswoop');
    await fillLogin(page, viewer, { inApp: true });
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

    await expect(page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`)).toBeEnabled();
    await expect(page.getByTestId('swoop-picker-dashboard-link')).toHaveCount(0);
    await page.getByTestId(`swoop-picker-more-${ONLINE_ID}`).click();
    await expect(page.getByTestId(`swoop-picker-menu-${ONLINE_ID}`).getByRole('menuitem', { name: 'new window' })).toBeVisible();
    await expect(page.getByTestId(`swoop-picker-app-${ONLINE_ID}`)).toHaveCount(0);
    await page.keyboard.press('Escape');

    // nor in the server's html, so none flashes before hydration: the served
    // main menu is already the app's title bar
    const res = await page.reload();
    expect(res && new URL(res.url()).pathname).toBe('/swoop');
    const html = (await res?.text()) ?? '';
    expect(html).toContain('data-testid="swoop-picker"');
    expect(html).toContain('data-tauri-drag-region');
    expect(html).not.toContain('swoop-picker-dashboard-link');

    // the session tabs lead the bar where the mark was, and the release the app's ua token
    // names is on the main menu's own chip
    await expect(page.getByTestId('swoop-picker-mark')).toHaveCount(0);
    await page.getByTestId('new-session-chip').hover();
    await expect(page.getByRole('tooltip')).toHaveText('owlette swoop v0.0.0');
  });

  test('a card opens the session as a tab in this window; a refusal stays put, and the bar\'s + leads back to the main menu', async ({
    page,
    context,
  }) => {
    await page.goto('/login?redirect=%2Fswoop');
    await fillLogin(page, viewer, { inApp: true });
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

    const popups: Page[] = [];
    context.on('page', (p) => popups.push(p));
    await page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`).click();
    await expect(page).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}$`));
    await expect(page.getByTestId('session-bar')).toBeVisible();

    // the viewer has no second factor, so control stops at the step-up; its
    // cancel ends a session that never showed a picture, and the notice stays
    // up in its tab. the bar's + is the way back to the main menu, and the
    // ended tab stays in the bar.
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await dialog.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'session ended' })).toBeVisible();
    await page.waitForTimeout(1_500);
    await expect(page).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}$`));
    await page.getByTestId('session-bar').getByRole('button', { name: 'new session', exact: true }).click();
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 10_000 });
    await expect(page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`)).toBeEnabled();
    await expect(page.getByTestId('main-menu').getByTestId('session-tab')).toHaveAttribute('data-phase', 'ended');
    expect(popups).toHaveLength(0);
  });

  test("a display picked from a card's menu opens the machine on it, as a tab", async ({ page, browser }) => {
    // the roster the host names, as the card's two displays: the second turned on its side
    const host = await FakeSwoopHost.start({
      browser,
      viewer: page,
      siteId: SITE_ID,
      machineId: ONLINE_ID,
      displays: [
        { index: 0, width: 1920, height: 1080, primary: true },
        { index: 1, width: 1080, height: 1920, primary: false },
      ],
    });
    try {
      // a second factor just passed is the step-up, so control comes with no dialog
      await page.goto('/login?redirect=%2Fswoop');
      await fillLogin(page, displayViewer, { inApp: true });
      await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
      await page.getByPlaceholder('000000').fill(await unspentTotp(page, displaySecret));
      await page.getByRole('button', { name: /^verify$/i }).click();
      await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

      await page.getByTestId(`swoop-picker-more-${ONLINE_ID}`).click();
      await page.getByTestId(`swoop-picker-menu-${ONLINE_ID}`).getByRole('menuitem', { name: /display 2/ }).click();
      // the tab carries the ask, not the address (lib/swoop/displays.ts), and its session asks
      // its host for that display the moment the roster lands
      await expect(page).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}$`));
      await expect(page.getByTestId('session-bar')).toBeVisible();
      await expect
        .poll(() => host.controls.filter((message) => message.t === 'display'), { timeout: 30_000 })
        .toEqual([{ t: 'display', index: 1 }]);
      expect(host.problems).toEqual([]);

      // the seat is given back, so the next test's cards name nobody
      await expect.poll(() => host.leases.length).toBe(1);
      const grant = host.leases[0];
      const ended = page.waitForResponse(
        (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
      );
      await endSession(page).click();
      expect((await ended).status()).toBe(200);
    } finally {
      await host.stop();
    }
  });

  test("view in a card's menu opens the machine to watch: no control asked, so no confirmation, and end session closes its tab", async ({
    page,
  }) => {
    await page.goto('/login?redirect=%2Fswoop');
    await fillLogin(page, viewer, { inApp: true });
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

    const mint = (url: string) => url.endsWith(`/machines/${ONLINE_ID}/swoop/sessions`);
    const asks: unknown[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && mint(r.url())) asks.push((r.postDataJSON() as { control?: unknown } | null)?.control);
    });
    const minted = page.waitForResponse((r) => r.request().method() === 'POST' && mint(r.url()), { timeout: 45_000 });
    await page.getByTestId(`swoop-picker-more-${ONLINE_ID}`).click();
    await page.getByTestId(`swoop-picker-menu-${ONLINE_ID}`).getByRole('menuitem', { name: 'view' }).click();
    await expect(page).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}\\?view=1$`));

    const response = await minted;
    expect(response.status()).toBe(201);
    const grant = ((await response.json()) as { data: { sid: string; ctl: boolean } }).data;
    expect(grant.ctl).toBe(false);
    expect(asks).toEqual([false]);
    // the same person's click on the card stops at the step-up; a watch asks for none
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/view only/i)).toBeVisible();

    // the seat is given back, so the next test's cards name nobody, and the tab goes with it
    const ended = page.waitForResponse(
      (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
    );
    await endSession(page).click();
    expect((await ended).status()).toBe(200);
    await expect(page).toHaveURL(/\/swoop$/);
    await expect(page.getByTestId('main-menu').getByTestId('session-tab')).toHaveCount(0);
  });

  test('a right-click or shift+enter opens the session in a new window', async ({ page, context }) => {
    await page.goto('/login?redirect=%2Fswoop');
    await fillLogin(page, viewer, { inApp: true });
    await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

    const online = page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`);
    const session = new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}$`);

    // `noopener` leaves the popup no opener, so it is caught as the context's new page.
    await online.click({ button: 'right' });
    const fromMenu = context.waitForEvent('page');
    await page.getByRole('menuitem', { name: 'new window' }).click();
    const menuPopup = await fromMenu;
    await expect(menuPopup).toHaveURL(session);
    await menuPopup.close();

    await online.focus();
    const fromKeys = context.waitForEvent('page');
    await page.keyboard.press('Shift+Enter');
    const keysPopup = await fromKeys;
    await expect(keysPopup).toHaveURL(session);
    await keysPopup.close();

    // the picker stays where it was
    await expect(page).toHaveURL(/\/swoop$/);
  });
});

test('the cards are one size, grouped in the middle of the page, and one to a row on a phone', async ({ page }) => {
  await page.goto('/login?redirect=%2Fswoop');
  await fillLogin(page, viewer);
  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

  const frame = (id: string) => page.getByTestId(`swoop-picker-machine-${id}`).locator('xpath=..');
  const boxes = async () => [(await frame(ONLINE_ID).boundingBox())!, (await frame(OFFLINE_ID).boundingBox())!];
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(frame(OFFLINE_ID)).toBeVisible();
  // the display profile lands after the card, and must not move it
  await expect(page.getByTestId(`swoop-picker-displays-${ONLINE_ID}`)).toHaveText('2 displays');
  const [first, second] = await boxes();
  // a card holding two displays and an offline one holding none are the same size
  expect([first.width, first.height]).toEqual([320, 112]);
  expect([second.width, second.height]).toEqual([320, 112]);
  // side by side, the pair in the middle of the window's width
  expect(second.y).toBe(first.y);
  expect(Math.abs(first.x + (second.x + second.width) - 1440)).toBeLessThanOrEqual(1);
  // and in the middle of the page under the header
  const main = (await page.getByRole('main').boundingBox())!;
  expect(Math.abs(first.y - main.y - (main.y + main.height - (first.y + first.height)))).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 844 });
  // the second card under the first, not beside it
  await expect
    .poll(async () => {
      const [top, under] = await boxes();
      return under.y >= top.y + top.height && under.x === top.x;
    })
    .toBe(true);
  // nothing runs off the side of a phone
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("a card's menu opens over the page from its corner and from a right-click, lists its displays, and moves no card", async ({
  page,
  context,
}) => {
  await page.goto('/login?redirect=%2Fswoop');
  await fillLogin(page, viewer);
  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });

  const online = page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`);
  const more = page.getByTestId(`swoop-picker-more-${ONLINE_ID}`);
  const menu = page.getByTestId(`swoop-picker-menu-${ONLINE_ID}`);
  const offline = page.getByTestId(`swoop-picker-machine-${OFFLINE_ID}`);
  await expect(page.getByTestId(`swoop-picker-displays-${ONLINE_ID}`)).toHaveText('2 displays');
  const before = await offline.boundingBox();

  // a picture, not an assertion: the card stays lit with the pointer on its menu's button
  await more.hover();
  await test.info().attach('pointer on the menu button', { body: await page.screenshot(), contentType: 'image/png' });
  await more.click();
  await expect(menu.getByRole('menuitem')).toHaveText([
    'control',
    'view',
    'open in owlette swoop',
    'display 11920×1080 @60',
    // the turned display at the size its picture is streamed
    'display 21080×1920 @60',
  ]);
  expect(await offline.boundingBox()).toEqual(before);
  await test.info().attach('card menu', { body: await page.screenshot(), contentType: 'image/png' });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();

  // from the keyboard
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // a right-click on the card opens the same menu, and view opens the machine to watch
  await online.click({ button: 'right' });
  const popupPromise = context.waitForEvent('page');
  await menu.getByRole('menuitem', { name: 'view' }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${ONLINE_ID}\\?view=1$`));
  await popup.close();
});

test('signed out, /swoop goes through the login and the second factor and comes back', async ({ page }) => {
  await page.goto('/swoop');
  await expect(page).toHaveURL(/\/login\?redirect=%2Fswoop$/);

  await fillLogin(page, mfaViewer);
  await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
  await page.getByPlaceholder('000000').fill(await freshTotp(page));
  await page.getByRole('button', { name: /^verify$/i }).click();

  await expect(page).toHaveURL(/\/swoop$/, { timeout: 20_000 });
  await expect(page.getByTestId(`swoop-picker-machine-${ONLINE_ID}`)).toBeEnabled();
});
