/**
 * Auth — a failed email sign-in. Production runs email enumeration protection,
 * so identity toolkit answers a wrong password and an unknown address alike with
 * INVALID_LOGIN_CREDENTIALS (auth/invalid-credential), a code the emulator never
 * sends: it still answers wrong-password and user-not-found. That code fell
 * through the error map to "An error occurred. Please try again", so every
 * mistyped password on the deployed site read as an outage. All three must say
 * the same thing, so the page never tells whether the address has an account.
 */

import { test, expect, type Page } from '../../helpers/test';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';

// unauthenticated: /login redirects a signed-in visitor away
test.use({ storageState: { cookies: [], origins: [] } });

async function signInFails(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  // progressive form: the password field mounts once email has focus
  await page.getByLabel(/^email$/i).fill(email);
  await page.getByLabel(/^password$/i).fill(password);
  await page.getByRole('button', { name: /sign in with email/i }).click();

  await expect(page.getByText('invalid email or password', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
}

test('a wrong password, an unknown address and production\'s answer all read the same', async ({ page }) => {
  const user = await seedDedicatedUser(dedicatedUser('member', `login-errors-${Date.now()}`));

  await signInFails(page, user.email, 'not-the-password');
  await signInFails(page, `nobody-${Date.now()}@e2e.test`, 'not-the-password');

  // production's answer to either, which the emulator never gives
  await page.route('**/accounts:signInWithPassword*', (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        error: {
          code: 400,
          message: 'INVALID_LOGIN_CREDENTIALS',
          errors: [{ message: 'INVALID_LOGIN_CREDENTIALS', domain: 'global', reason: 'invalid' }],
        },
      }),
    }),
  );
  await signInFails(page, user.email, 'not-the-password');
});
