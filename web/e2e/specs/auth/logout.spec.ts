/**
 * Auth — logout flow. "Sign out" must destroy the session cookie and Firebase
 * client auth state, redirect away, force re-auth on protected routes, and end
 * the session on the server, so a copy of its cookie is refused too while the
 * person's other browsers stay signed in.
 */

import { test, expect, type Page } from '@playwright/test';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import type { TestUser } from '../../helpers/seed';

const E2E_PORT = Number(process.env.E2E_PORT) || 3100;
const signedOutUrlPattern = new RegExp(`^http://127\\.0\\.0\\.1:${E2E_PORT}/(login)?$`);

// a user of its own: signing out ends that session for good, and the role fixtures are shared
test.use({ storageState: { cookies: [], origins: [] } });

async function signIn(page: Page, user: TestUser): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
}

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
