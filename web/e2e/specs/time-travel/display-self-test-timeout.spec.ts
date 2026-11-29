/**
 * Time-travel — the display panel's apply self-test gives up on a machine that
 * never answers.
 *
 * A machine flagged online passes the commands route's offline check but may
 * never pick the command up. DisplayLayoutPanel stops the spinner 45s after the
 * dispatch and says so. Driven via page.clock, installed before goto as in
 * apply-deadline.spec.ts; nothing completes the command.
 */

import { test, expect } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { getAdminDb } from '../../helpers/emulator';
import { seedMachine } from '../../helpers/seed';

test.use(roleState('admin'));

const SITE_ID = 'site-A';
const MACHINE_ID = 'e2e-self-test-timeout-target';

test('a test the machine never answers stops spinning and says so', async ({ page }) => {
  // anchored at Date.now() so Firebase Auth's timing still resolves
  await page.clock.install({ time: Date.now() });

  const machine = getAdminDb().collection('sites').doc(SITE_ID).collection('machines').doc(MACHINE_ID);
  await seedMachine(SITE_ID, MACHINE_ID);
  // test shows only until restore is enabled
  await getAdminDb()
    .collection('config')
    .doc(SITE_ID)
    .collection('machines')
    .doc(MACHINE_ID)
    .set({ displays: { remoteApplyEnabled: false } }, { merge: true });
  await machine.collection('commands').doc('pending').delete();
  await machine.collection('commands').doc('completed').delete();

  await page.goto('/dashboard');
  await page.getByTestId('view-toggle-list').click();
  const row = page.getByTestId('machine-row').filter({ hasText: MACHINE_ID });
  await row.getByTestId('open-display-panel').click();
  const panel = page.getByTestId('display-layout-panel');
  await expect(panel).toBeVisible();

  const button = panel.getByTestId('display-test-apply-button');
  // opening the panel also posts a mode catalogue request to the same route
  const dispatched = page.waitForResponse(
    (res) =>
      res.url().endsWith(`/machines/${MACHINE_ID}/commands`) &&
      (res.request().postData() ?? '').includes('test_display_apply'),
  );
  await button.click();
  expect((await dispatched).ok()).toBe(true);
  await expect(button).toBeDisabled();

  // the 45s timer starts once the panel holds the command id, a beat after the
  // response: jump again until it has fired
  const banner = panel.getByTestId('display-test-apply-result');
  await expect(async () => {
    await page.clock.fastForward(15_000);
    await expect(banner).toHaveText('self-test timed out — the machine may be offline', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(banner).toHaveAttribute('role', 'alert');
  await expect(button).toBeEnabled();
  await expect(button).toHaveText('test');
});
