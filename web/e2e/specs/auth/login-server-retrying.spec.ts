/**
 * A sign-in whose session request the server doesn't answer, or fails, stays on /login and
 * says "can't reach the server, retrying..." while the request is sent again, rather than
 * reloading the page in silence (every ten seconds unanswered, every second or so failed);
 * it goes on to the dashboard once a request succeeds.
 */

import { test, expect, type Page } from '../../helpers/test';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { shootBothThemesAndSizes } from '../../helpers/themeShots';

test.use({ storageState: { cookies: [], origins: [] } });

const SESSION = '**/api/auth/session';

async function signIn(page: Page) {
  const user = await seedDedicatedUser(dedicatedUser('member', `login-retrying-${Date.now()}`));
  await page.goto('/login');
  await page.getByLabel(/^email$/i).fill(user.email);
  await page.getByLabel(/^password$/i).fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
}

/** the notice, on the page the proxy sends the sign-in back to, which then stays put while requests go out again. */
async function expectRetryingInPlace(page: Page) {
  // the sign-in's own push to /dashboard comes back here once, before any notice can hold it
  await page.waitForURL(/\/login\?redirect=/, { timeout: 15_000 });
  const notice = page.getByTestId('login-server-retrying');
  await expect(notice).toHaveText("can't reach the server, retrying...", { timeout: 25_000 });

  // a reload would drop the marker and count a load
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  await page.evaluate(() => {
    (window as Window & { stayed?: boolean }).stayed = true;
  });
  // past a request's timeout and the pause after it, so at least one more goes out
  await page.waitForTimeout(16_000);
  expect(loads).toBe(0);
  expect(await page.evaluate(() => (window as Window & { stayed?: boolean }).stayed)).toBe(true);
  await expect(notice).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/login');
}

async function expectSignedInOnDashboard(page: Page) {
  // the next request goes out after a pause that has grown while it waited
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 60_000 });
  expect(await (await page.request.get('/api/auth/session')).json()).toMatchObject({ authenticated: true });
}

test('a session request the server never answers keeps /login on screen, saying it is retrying, until it answers', async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(SESSION, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await held;
    // the page gave up on all but the last of them long ago
    await route.continue().catch(() => {});
  });

  try {
    await signIn(page);
    await expectRetryingInPlace(page);
    await shootBothThemesAndSizes(page, testInfo, 'login-server-retrying');
  } finally {
    release();
  }
  await page.unroute(SESSION);
  await expectSignedInOnDashboard(page);
});

test('a session request the server fails keeps /login on screen, saying it is retrying, until one succeeds', async ({ page }) => {
  test.setTimeout(150_000);
  let failing = true;
  await page.route(SESSION, (route) =>
    failing && route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: { error: 'Service unavailable' } })
      : route.continue(),
  );

  await signIn(page);
  await expectRetryingInPlace(page);

  failing = false;
  await expectSignedInOnDashboard(page);
});
