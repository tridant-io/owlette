import { test, expect, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { getAdminDb } from '../../helpers/emulator';
import { seedLogEvents } from '../../helpers/coverageSeed';
import { grantMembership, revokeMembership, TEST_USERS } from '../../helpers/seed';

test.use(roleState('superadmin'));

// the superadmin clears a site's logs only as its member (adr 0021)
test.beforeAll(async () => {
  await grantMembership('site-A', TEST_USERS.superadmin.uid, 'admin');
});

test.afterAll(async () => {
  await revokeMembership('site-A', TEST_USERS.superadmin.uid);
});

test.beforeEach(async () => {
  await seedLogEvents('site-A');
});

async function gotoSiteALogs(page: Page) {
  await page.goto('/logs');
  await expect(page.getByRole('heading', { name: /^logs$/i })).toBeVisible();

  const siteSwitcher = page.getByTestId('site-switcher-trigger');
  await expect(siteSwitcher).toBeVisible();
  if (!((await siteSwitcher.textContent()) ?? '').includes('Site A')) {
    await siteSwitcher.click();
    await page.getByRole('menuitem', { name: /Site A \(Assigned\)/ }).click();
    await expect(siteSwitcher).toContainText('Site A');
  }
}

test('filters by action, machine, level, and custom date; reset restores rows', async ({ page }) => {
  await gotoSiteALogs(page);
  await expect(page.getByText('TouchDesigner', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: /show filters/i }).click();

  await page.getByTestId('logs-filter-level').click();
  await page.getByRole('option', { name: 'warning' }).click();
  await expect(page.getByText(/deployment failed/i)).toBeVisible();
  await expect(page.getByText('agent started', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: /reset filters/i }).click();
  await expect(page.getByText('agent started', { exact: true })).toBeVisible();

  await page.getByTestId('logs-filter-machine').click();
  await page.getByRole('option', { name: 'e2e-logs-alt' }).click();
  await expect(page.getByText('agent started', { exact: true })).toBeVisible();
  await expect(page.getByText('TouchDesigner', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: /reset filters/i }).click();
  await page.getByTestId('logs-filter-action').click();
  // 50 actions deep: the search field is how you reach one of them.
  await page.getByTestId('logs-filter-action-search').fill('scheduled restart completed');
  await page.getByRole('checkbox', { name: 'scheduled restart completed' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/no logs found for this site/i)).toBeVisible();

  await page.getByRole('button', { name: /reset filters/i }).click();
  await page.getByTestId('logs-filter-date').click();
  await page.getByRole('option', { name: /custom range/i }).click();
  // Native <input type="date"> was replaced by the themed DatePicker (text input
  // + calendar popover); assert the two typed-entry fields by their placeholders.
  await expect(page.getByPlaceholder('start date')).toBeVisible();
  await expect(page.getByPlaceholder('end date')).toBeVisible();
});

test('expands rows, expands all, and opens the screenshot modal', async ({ page }) => {
  await gotoSiteALogs(page);
  await expect(page.getByTestId('log-row-e2e-log-crash')).toBeVisible();

  await page.getByTestId('log-row-e2e-log-crash').click();
  await expect(page.getByText(/TouchDesigner crashed with exit code 1/i)).toBeVisible();
  await page.getByAltText(/crash screenshot/i).first().click();
  await expect(page.getByAltText(/crash screenshot/i).last()).toBeVisible();
  await page.mouse.click(10, 10);

  await page.getByTestId('logs-expand-all').click();
  await expect(page.getByText(/Installer returned retryable warning/i)).toBeVisible();
  await page.getByTestId('logs-expand-all').click();
  await expect(page.getByText(/Installer returned retryable warning/i)).toHaveCount(1);
});

test('clear filtered logs removes only matching rows', async ({ page }) => {
  await gotoSiteALogs(page);
  await page.getByRole('button', { name: /show filters/i }).click();
  await page.getByTestId('logs-filter-level').click();
  await page.getByRole('option', { name: 'warning' }).click();

  await page.getByRole('button', { name: /clear logs/i }).click();
  await page.getByRole('dialog').getByRole('button', { name: /clear logs/i }).click();

  await expect(page.getByText(/no logs found for this site/i)).toBeVisible();
  const remaining = await getAdminDb()
    .collection('sites')
    .doc('site-A')
    .collection('logs')
    .get();
  expect(remaining.docs.map((doc) => doc.id).sort()).toEqual(['e2e-log-crash', 'e2e-log-info']);
});

test('the process column reveals a clipped name, and stays quiet when it fits', async ({ page }) => {
  // jsdom can't prove this one — it needs real layout in a 116px column.
  await seedLogEvents('site-A', [
    {
      id: 'e2e-log-long-proc',
      action: 'process_crash',
      level: 'error',
      machineId: 'e2e-logs-machine',
      processName: 'constellation renderer node 07 (primary)',
      timestamp: new Date(),
    },
    {
      id: 'e2e-log-short-proc',
      action: 'agent_started',
      level: 'info',
      machineId: 'e2e-logs-machine',
      processName: 'td',
      timestamp: new Date(Date.now() - 60_000),
    },
  ]);
  await gotoSiteALogs(page);

  // The quiet case goes FIRST, while no tooltip exists anywhere: an open tooltip
  // renders over the row beneath it, so hovering the second cell would land on
  // the first cell's tooltip and Radix would keep it open.
  const whole = page.getByTestId('log-row-e2e-log-short-proc').getByTestId('log-process');
  await expect(whole).toBeVisible();
  // Radix stamps `data-state` on the trigger it wraps; a cell that fits is a
  // bare span with no trigger at all.
  await expect(whole).not.toHaveAttribute('data-state');
  await whole.hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  const clipped = page.getByTestId('log-row-e2e-log-long-proc').getByTestId('log-process');
  await expect(clipped).toHaveAttribute('data-state', 'closed');
  await clipped.hover();
  await expect(page.getByRole('tooltip')).toContainText('constellation renderer node 07 (primary)');
});

test('the action filter selects several types at once, and resets', async ({ page }) => {
  await gotoSiteALogs(page);
  await page.getByRole('button', { name: /show filters/i }).click();

  const actionFilter = page.getByTestId('logs-filter-action');
  await expect(actionFilter).toHaveText(/all actions/);

  await actionFilter.click();
  await page.getByRole('checkbox', { name: 'process crashed' }).click();
  await page.getByRole('checkbox', { name: 'agent started' }).click();
  await page.keyboard.press('Escape');

  // Two picks read as a count, not a truncated list of labels.
  await expect(actionFilter).toHaveText(/2 actions/);

  // Both selected kinds survive; the third seeded row (deployment failed) does not.
  await expect(page.getByTestId('log-row-e2e-log-crash')).toBeVisible();
  await expect(page.getByTestId('log-row-e2e-log-info')).toBeVisible();
  await expect(page.getByTestId('log-row-e2e-log-warning')).toHaveCount(0);

  await page.getByRole('button', { name: /reset filters/i }).click();
  await expect(actionFilter).toHaveText(/all actions/);
  await expect(page.getByTestId('log-row-e2e-log-warning')).toBeVisible();
});

test("a swoop row reads as plain words, with the machine's own detail a click away", async ({ page }) => {
  const detail =
    'nvenc: driver too old (nvenc api 11.0, needs 12.1: driver 531.61 or newer); display \\\\.\\DISPLAY1 5120x1440@60 on NVIDIA RTX A6000, driver 472.12';
  await seedLogEvents('site-A', [
    {
      id: 'e2e-log-swoop-end',
      action: 'swoop_session_end',
      level: 'info',
      machineId: 'e2e-logs-machine',
      details: `sid=ed98b96f2c4a4f0e reason=no_encoder exit=13 ${detail}`,
      timestamp: new Date(),
    },
  ]);
  await gotoSiteALogs(page);

  const row = page.getByTestId('log-row-e2e-log-swoop-end');
  await expect(row.getByTestId('log-details')).toHaveText(
    "ended: no video encoder: nvidia driver 472.12 is too old for swoop's encoder; it needs 531.61 or newer",
  );
  await expect(row).not.toContainText('sid=');

  await row.click();
  await expect(row).toContainText('ed98b96f');
  await expect(row).toContainText(detail);
});
