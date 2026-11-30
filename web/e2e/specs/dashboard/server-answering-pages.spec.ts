/**
 * The pages with neither the app header nor the admin panel say it too when firestore stops
 * answering: a card page (an AuthShell) in a notice at the top of its card, as /login does, and
 * a full page in the same strip the header carries. The message shows once, also on a page
 * that renders before auth has loaded, and never on a healthy load. A swoop session puts the
 * strip under its bar, in the picture's column, so it covers neither the bar nor the picture.
 */

import { test, expect, type Locator, type Page } from '../../helpers/test';
import { getAdminDb } from '../../helpers/emulator';
import { UNREACHABLE, cutFirestore, dropFirestore, isFirestore } from '../../helpers/firestoreOutage';
import { roleState } from '../../helpers/roles';
import { seedMachine } from '../../helpers/seed';
import { shootBothThemesAndSizes } from '../../helpers/themeShots';

test.use(roleState('admin'));
test.setTimeout(120_000);

/** from the page's first script on, notes whether the message has shown, so a flash is caught. */
async function watchForMessage(page: Page) {
  await page.addInitScript((text) => {
    const w = window as Window & { messageShown?: boolean };
    new MutationObserver(() => {
      if (!w.messageShown && document.body?.textContent?.includes(text)) w.messageShown = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, UNREACHABLE);
}

const messageShown = (page: Page) =>
  page.evaluate(() => (window as Window & { messageShown?: boolean }).messageShown === true);

/** the message is on the page once, and only once. */
async function expectOnce(page: Page, where: Locator) {
  await expect(where).toHaveText(UNREACHABLE, { timeout: 30_000 });
  await expect(page.getByText(UNREACHABLE)).toHaveCount(1);
}

test.describe('card pages', () => {
  test('a card page says it at the top of its card, and not on a healthy load', async ({ page }, testInfo) => {
    await watchForMessage(page);
    await page.goto('/add');
    const phrase = page.getByLabel('pairing phrase');
    await expect(phrase).toBeVisible({ timeout: 20_000 });
    // past the 10 s a quiet server gets before it is said: a healthy page says nothing
    await page.waitForTimeout(11_000);
    expect(await messageShown(page)).toBe(false);

    await dropFirestore(page);
    const notice = page.getByTestId('server-answering-notice');
    await expectOnce(page, notice);
    // above the card's first field
    expect((await notice.boundingBox())!.y).toBeLessThan((await phrase.boundingBox())!.y);
    await shootBothThemesAndSizes(page, testInfo, 'add-notice');

    await page.unroute(isFirestore);
    // the sdk reconnects on its own backoff
    await expect(notice).toHaveCount(0, { timeout: 60_000 });
    await expect(phrase).toBeVisible();
  });

  test('a card page that renders before auth has loaded says it once', async ({ page }) => {
    await cutFirestore(page);
    await page.goto('/app-link/approve?code=server-answering');
    await expectOnce(page, page.getByTestId('server-answering-notice'));
    await expect(page.getByRole('button', { name: 'approve' })).toBeVisible();
  });
});

test.describe('full pages', () => {
  test('a page with no header gets the strip at its top', async ({ page }, testInfo) => {
    await watchForMessage(page);
    await page.goto('/settings/alerts');
    await expect(page.getByRole('heading', { name: 'manage alerts' })).toBeVisible({ timeout: 20_000 });
    expect(await messageShown(page)).toBe(false);

    await dropFirestore(page);
    const strip = page.getByTestId('server-answering-banner');
    await expectOnce(page, strip);
    expect((await strip.boundingBox())!.y).toBeLessThan(1);
    await shootBothThemesAndSizes(page, testInfo, 'alerts-strip');

    await page.unroute(isFirestore);
    await expect(strip).toHaveCount(0, { timeout: 60_000 });
  });

  test('the same page still loading says it on the strip, over its spinner, once', async ({ page }) => {
    await cutFirestore(page);
    await page.goto('/settings/alerts');
    await expectOnce(page, page.getByTestId('server-answering-banner'));
    // still on the spinner: auth waits on the user document, which never comes
    await expect(page.getByRole('heading', { name: 'manage alerts' })).toHaveCount(0);
  });
});

test.describe('swoop', () => {
  const SITE_ID = 'site-A';
  const MACHINE_ID = 'e2e-swoop-server-answering';
  const machineDoc = () => getAdminDb().doc(`sites/${SITE_ID}/machines/${MACHINE_ID}`);

  test.beforeAll(async () => {
    // no monitors: the hardware subdoc would outlive the machine doc's delete.
    await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
    await machineDoc().set({ capabilities: { swoop: 1 } }, { merge: true });
  });

  test.afterAll(async () => {
    await machineDoc().delete();
  });

  test('the picker gets the strip under its header', async ({ page }, testInfo) => {
    await watchForMessage(page);
    await page.goto('/swoop');
    await expect(page.getByTestId('swoop-picker-site')).toBeVisible({ timeout: 20_000 });
    // its loading word is gone: the site's machines are in
    await expect(page.getByTestId('swoop-picker').locator('main [role=status]')).toHaveCount(0);
    expect(await messageShown(page)).toBe(false);

    await dropFirestore(page);
    const strip = page.getByTestId('server-answering-banner');
    await expectOnce(page, strip);
    const header = (await page.getByTestId('swoop-picker-header-row').boundingBox())!;
    expect((await strip.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
    await shootBothThemesAndSizes(page, testInfo, 'picker-strip');
  });

  test('the picker still loading says it on its loading word alone', async ({ page }) => {
    await cutFirestore(page);
    await page.goto('/swoop');
    await expect(page.getByTestId('swoop-picker').locator('main')).toContainText(UNREACHABLE, { timeout: 30_000 });
    await expect(page.getByText(UNREACHABLE)).toHaveCount(1);
    await expect(page.getByTestId('server-answering-banner')).toHaveCount(0);
  });

  test('a session puts the strip under its bar, clear of the bar and the picture, wherever the bar sits', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await watchForMessage(page);
    await page.goto(`/swoop/${SITE_ID}/${MACHINE_ID}`);
    const bar = page.getByTestId('session-bar');
    await expect(bar).toBeVisible({ timeout: 20_000 });
    expect(await messageShown(page)).toBe(false);

    await dropFirestore(page);
    const strip = page.getByTestId('server-answering-banner');
    await expectOnce(page, strip);

    const stage = page.getByTestId('swoop-stage');
    const choose = async (position: 'top' | 'left' | 'right') => {
      await page.getByRole('button', { name: 'bar position' }).click();
      await page.getByRole('menuitemradio', { name: position }).click();
      // closed, and its button's tooltip with it, so they are over nothing a shot or a box reads
      await expect(page.getByRole('menu')).toHaveCount(0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // the picture's far corner, clear of the bar's buttons on top or left
      const { width, height } = page.viewportSize()!;
      await page.mouse.move(width - 5, height - 5);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    };
    for (const position of ['top', 'left', 'right'] as const) {
      await choose(position);
      await expectApart(strip, bar, position);
      // the picture starts under the strip
      expect((await stage.boundingBox())!.y).toBeGreaterThanOrEqual(await bottomOf(strip));
    }

    await choose('top');
    await shootBothThemesAndSizes(page, testInfo, 'swoop-strip-top');
    await choose('left');
    // a desktop keeps the side bar; a phone puts it on top whatever was chosen
    await shootBothThemesAndSizes(page, testInfo, 'swoop-strip-side');

    await page.setViewportSize({ width: 375, height: 812 });
    await expectApart(strip, bar, 'top');
    expect((await stage.boundingBox())!.y).toBeGreaterThanOrEqual(await bottomOf(strip));
  });
});

async function bottomOf(locator: Locator): Promise<number> {
  const box = (await locator.boundingBox())!;
  // a sub-pixel edge
  return box.y + box.height - 1;
}

/** the strip lies beside the bar, on the picture's side, and over none of it. */
async function expectApart(strip: Locator, bar: Locator, position: 'top' | 'left' | 'right') {
  await expect.poll(async () => {
    const s = (await strip.boundingBox())!;
    const b = (await bar.boundingBox())!;
    if (position === 'top') return s.y >= b.y + b.height - 1;
    if (position === 'left') return s.x >= b.x + b.width - 1;
    return s.x + s.width <= b.x + 1;
  }).toBe(true);
}
