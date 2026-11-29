/**
 * Auth — logout flow. "Sign out" must destroy the session cookie and Firebase
 * client auth state, redirect away, force re-auth on protected routes, and end
 * the session on the server, so a copy of its cookie is refused too while the
 * person's other browsers stay signed in.
 */

import { test, expect, type Page } from '../../helpers/test';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { signIn } from '../../helpers/plans';

const E2E_PORT = Number(process.env.E2E_PORT) || 3100;
const signedOutUrlPattern = new RegExp(`^http://127\\.0\\.0\\.1:${E2E_PORT}/(login)?$`);

// a user of its own: signing out ends that session for good, and the role fixtures are shared
test.use({ storageState: { cookies: [], origins: [] } });

async function sessionCookie(page: Page): Promise<string> {
  const cookie = (await page.context().cookies()).find((c) => c.name === '__session');
  return cookie ? `__session=${cookie.value}` : '';
}

test('clicking sign out exits the authenticated surface and ends the session', async ({ page, browser, playwright, baseURL }) => {
  const user = await seedDedicatedUser(dedicatedUser('member', `logout-${Date.now()}`));
  await signIn(page, user);
  const atSignIn = await sessionCookie(page);
  // every page load posts the session again, which reseals the cookie
  await page.reload();
  await expect.poll(() => sessionCookie(page), { timeout: 15_000 }).not.toBe(atSignIn);
  const afterReload = await sessionCookie(page);

  const elsewhere = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const otherBrowser = await elsewhere.newPage();
  await signIn(otherBrowser, user);

  // a copy is replayed from a context of its own, which holds no cookie of its own to send
  const copyHolder = await playwright.request.newContext({ baseURL });
  try {
    expect((await copyHolder.get('/api/sites', { headers: { cookie: atSignIn } })).status(), 'the copy, signed in').toBe(200);

    await page.getByTestId('user-menu-trigger').click();
    await page.getByRole('menuitem', { name: /sign out/i }).click();

    // Landing page or /login both count as signed out — the redirect target
    // isn't load-bearing, leaving the authenticated surface is.
    await expect(page).toHaveURL(signedOutUrlPattern, {
      timeout: 10_000,
    });

    // A protected route without re-auth must bounce to login.
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });

    for (const [label, cookie] of [['copied at sign-in', atSignIn], ['copied after a reload', afterReload]]) {
      expect((await copyHolder.get('/api/sites', { headers: { cookie } })).status(), label).toBe(401);
    }
    expect((await otherBrowser.request.get('/api/sites')).status(), 'the other browser').toBe(200);
  } finally {
    await copyHolder.dispose();
    await elsewhere.close();
  }
});

test('a sign-out the server could not record says so, and still signs this browser out', async ({ page }) => {
  const user = await seedDedicatedUser(dedicatedUser('member', `logout-unrecorded-${Date.now()}`));
  await signIn(page, user);
  // the route answers 500 when it cannot record the sign-out, and clears the cookie all the same
  await page.route('**/api/auth/session', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    await page.context().clearCookies({ name: '__session' });
    await route.fulfill({ status: 500, json: { error: 'internal error' } });
  });

  await page.getByTestId('user-menu-trigger').click();
  await page.getByRole('menuitem', { name: /sign out/i }).click();

  await expect(page.getByText('sign-out not confirmed')).toBeVisible();
  await expect(page.getByText('Signed Out', { exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(signedOutUrlPattern, { timeout: 10_000 });
});
