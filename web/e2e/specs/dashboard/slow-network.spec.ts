/**
 * A slow or broken network must not leave a page on its loading word for ever. A session
 * request the server never answers gives way to the signed-in shell, whose cookie still
 * works; a firestore that stops answering turns the loading word into "can't reach the
 * server, retrying..." until it answers again.
 */

import { test, expect, type Page, type TestInfo } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { FIRESTORE_EMULATOR_URL } from '../../helpers/emulator';

test.use(roleState('admin'));

const UNREACHABLE = "can't reach the server, retrying...";
const FIRESTORE_HOST = new URL(FIRESTORE_EMULATOR_URL).host;
const isFirestore = (url: URL) => url.host === FIRESTORE_HOST;

/** the app answers, its database does not. */
async function cutFirestore(page: Page) {
  await page.route(isFirestore, (route) => route.abort());
}

/** the new state in both themes, on a desktop and a 375 px phone; leaves the page as it found it. */
async function shootBothThemesAndSizes(page: Page, testInfo: TestInfo, name: string) {
  const original = page.viewportSize();
  for (const colorScheme of ['dark', 'light'] as const) {
    for (const [size, viewport] of [['desktop', { width: 1280, height: 720 }], ['375', { width: 375, height: 812 }]] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize(viewport);
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));
      await page.screenshot({ path: testInfo.outputPath(`${name}-${colorScheme}-${size}.png`) });
    }
  }
  // the suite pins dark
  await page.emulateMedia({ colorScheme: 'dark' });
  if (original) await page.setViewportSize(original);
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
