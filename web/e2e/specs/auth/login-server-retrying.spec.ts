/**
 * A sign-in whose session request the server doesn't answer stays on /login and says
 * "can't reach the server, retrying..." while the request is sent again, rather than
 * reloading the page every ten seconds in silence; it goes on to the dashboard once the
 * server answers.
 */

import { test, expect } from '../../helpers/test';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { shootBothThemesAndSizes } from '../../helpers/themeShots';

test.use({ storageState: { cookies: [], origins: [] } });

const SESSION = '**/api/auth/session';

test('a session request the server never answers keeps /login on screen, saying it is retrying, until it answers', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const user = await seedDedicatedUser(dedicatedUser('member', `login-retrying-${Date.now()}`));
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
    await page.goto('/login');
    await page.getByLabel(/^email$/i).fill(user.email);
    await page.getByLabel(/^password$/i).fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();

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
    // past a request's timeout and the pause after it, so at least one more goes unanswered
    await page.waitForTimeout(16_000);
    expect(loads).toBe(0);
    expect(await page.evaluate(() => (window as Window & { stayed?: boolean }).stayed)).toBe(true);
    await expect(notice).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/login');

    await shootBothThemesAndSizes(page, testInfo, 'login-server-retrying');
  } finally {
    release();
  }
  await page.unroute(SESSION);

  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
  expect(await (await page.request.get('/api/auth/session')).json()).toMatchObject({ authenticated: true });
});
