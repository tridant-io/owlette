/**
 * A slow or broken network must not leave a page on its loading word for ever. A session
 * request the server never answers gives way to the signed-in shell, whose cookie still
 * works; a firestore that stops answering turns the loading word into "can't reach the
 * server, retrying..." until it answers again, and a page that had already loaded gets a
 * strip under its header saying the same.
 */

import { test, expect, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { FIRESTORE_EMULATOR_URL } from '../../helpers/emulator';
import { shootBothThemesAndSizes } from '../../helpers/themeShots';

test.use(roleState('admin'));

const UNREACHABLE = "can't reach the server, retrying...";
const FIRESTORE_HOST = new URL(FIRESTORE_EMULATOR_URL).host;
const isFirestore = (url: URL) => url.host === FIRESTORE_HOST;

/** the app answers, its database does not. */
async function cutFirestore(page: Page) {
  await page.route(isFirestore, (route) => route.abort());
}

/** firestore stops answering a page that has it open: new requests fail, and the listen stream it holds drops. */
async function dropFirestore(page: Page) {
  await cutFirestore(page);
  // a moment offline ends the stream already open, which a route never sees
  await page.context().setOffline(true);
  await page.context().setOffline(false);
}

test('a session request that never answers still opens the dashboard, signed in', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/auth/session', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await held;
    // the page gave up on it long ago
    await route.continue().catch(() => {});
  });

  try {
    await page.goto('/dashboard');
    await expect(page.getByTestId('site-switcher-trigger')).toBeVisible({ timeout: 20_000 });

    // the cookie the proxy let this page in with still answers, so nothing is refused
    const session = await page.request.get('/api/auth/session');
    expect(await session.json()).toMatchObject({ authenticated: true });
    expect((await page.request.get('/api/keys')).status()).toBe(200);
  } finally {
    release();
  }
});

test('a firestore that stops answering says so on the dashboard, and the page comes back with it', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await cutFirestore(page);
  await page.goto('/dashboard');

  await expect(page.getByText(UNREACHABLE)).toBeVisible({ timeout: 20_000 });
  await shootBothThemesAndSizes(page, testInfo, 'dashboard-unreachable');

  await page.unroute(isFirestore);
  // the sdk reconnects on its own backoff, which has grown while it was cut off
  await expect(page.getByTestId('site-switcher-trigger')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(UNREACHABLE)).toHaveCount(0);
});

test('a firestore that stops answering says so on the logs page', async ({ page }) => {
  await cutFirestore(page);
  await page.goto('/logs');

  await expect(page.getByText(UNREACHABLE)).toBeVisible({ timeout: 20_000 });
});

test('a firestore that stops answering a loaded page puts a strip under its header, which goes when it answers again', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.goto('/dashboard');
  const switcher = page.getByTestId('site-switcher-trigger');
  await expect(switcher).toBeVisible({ timeout: 20_000 });
  const strip = page.getByTestId('server-answering-banner');
  await expect(strip).toHaveCount(0);

  await dropFirestore(page);
  await expect(strip).toHaveText(UNREACHABLE, { timeout: 30_000 });
  // below the header, which stays whole above it
  const header = (await page.locator('header').first().boundingBox())!;
  expect((await strip.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  await expect(switcher).toBeVisible();
  // the page's cascade fades a row in as it is added
  await expect(strip).toHaveCSS('opacity', '1');
  await shootBothThemesAndSizes(page, testInfo, 'dashboard-strip');

  await page.unroute(isFirestore);
  // the sdk reconnects on its own backoff
  await expect(strip).toHaveCount(0, { timeout: 60_000 });
  await expect(switcher).toBeVisible();
});

test('the admin panel gets the same strip, at the top of its content', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.goto('/admin/sites');
  await expect(page.getByRole('heading', { level: 1, name: 'sites', exact: true })).toBeVisible({ timeout: 20_000 });

  await dropFirestore(page);
  await expect(page.locator('main').first().getByTestId('server-answering-banner')).toHaveText(UNREACHABLE, { timeout: 30_000 });
  await shootBothThemesAndSizes(page, testInfo, 'admin-strip');

  await page.unroute(isFirestore);
  await expect(page.getByTestId('server-answering-banner')).toHaveCount(0, { timeout: 60_000 });
});
