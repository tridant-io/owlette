/**
 * sites: a setting's switch sits right beside what it names
 *
 * owner, 2026-11-28: on a wide screen keep screens awake's switch sat at the far
 * right of the machines panel, away from its label. every switch now leads its row
 * (SwitchRow), so this measures the one the owner saw, at a laptop width and at a
 * phone width, and the other shapes a switch comes in: the swoop page's site rows,
 * the alert rule and webhook cards (switch on the name's line, buttons at the far
 * end), and the two compact toggles, show deleted accounts and auto-restore. no
 * switch is moved; the rule, the webhook and the superadmin's grants it adds go
 * again after.
 */

import { Timestamp } from 'firebase-admin/firestore';
import { test, expect, type Locator, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { expectFullyWithinViewport } from '../../helpers/mobile';
import { getAdminDb } from '../../helpers/emulator';
import { grantMembership, revokeMembership, seedMachine, seedSite, TEST_USERS } from '../../helpers/seed';
import { pickSite } from '../../helpers/sitePicker';

test.use(roleState('admin'));

// the row's gap is 16px from sm up and 8px below it; past twice that, the two read as apart
const MAX_GAP_PX = 32;
// a switch on its label's line shares its middle; a centred one in a two-line card is ~10px off
const MAX_MIDDLE_PX = 4;

/** the switch ends just before `named` starts, on the same line. */
async function expectBeside(toggle: Locator, named: Locator) {
  const box = (await toggle.boundingBox())!;
  const text = (await named.boundingBox())!;
  const gap = text.x - (box.x + box.width);
  expect(gap, 'what the switch names starts just after it').toBeGreaterThanOrEqual(0);
  expect(gap, 'what the switch names starts just after it').toBeLessThanOrEqual(MAX_GAP_PX);
  const middle = Math.abs(box.y + box.height / 2 - (text.y + text.height / 2));
  expect(middle, 'the switch sits on the line of what it names').toBeLessThanOrEqual(MAX_MIDDLE_PX);
}

async function openMachines(page: Page) {
  await page.goto('/admin/sites/site-A?section=machines');
  const machines = page.getByRole('region', { name: 'machines', exact: true });
  const toggle = machines.getByRole('switch', { name: 'keep screens awake', exact: true });
  // enabled means the display snapshot has answered, so the row is in its final layout
  await expect(toggle).toBeEnabled({ timeout: 15_000 });
  return { toggle, label: machines.locator('label', { hasText: 'keep screens awake' }) };
}

for (const width of [1280, 390]) {
  test(`at ${width}px keep screens awake's switch sits directly before its label`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { toggle, label } = await openMachines(page);
    await expectFullyWithinViewport(page, toggle, 'the keep screens awake switch');
    await expectFullyWithinViewport(page, label, 'its label');
    await expectBeside(toggle, label);
  });
}

test("at 1280px a site's swoop switch sits directly before the site's name", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/admin/swoop');
  const toggle = page.getByRole('switch', { name: 'swoop on Site A (Assigned)', exact: true });
  await expect(toggle).toBeEnabled({ timeout: 15_000 });
  const row = page.getByRole('row').filter({ has: toggle });
  await expectBeside(toggle, row.getByRole('cell', { name: 'Site A (Assigned)', exact: true }));
});

test('at 1280px the display panel leads with its auto-restore switch, then the word', async ({ page }) => {
  // the machine display-panel.spec.ts seeds; seeding again only rewrites it
  const machineId = 'e2e-display-machine';
  await seedMachine('site-A', machineId);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/dashboard');
  await page.getByTestId('view-toggle-list').click();
  await page.getByTestId('machine-row').filter({ hasText: machineId }).getByTestId('open-display-panel').click();
  const panel = page.getByTestId('display-layout-panel');
  const toggle = panel.getByTestId('display-auto-restore-toggle');
  await expect(toggle).toBeVisible();
  await expectBeside(toggle, toggle.locator('xpath=following-sibling::span[1]'));
  await expect(toggle.locator('xpath=following-sibling::span[1]')).toHaveText('auto-restore');
});

test.describe('as a superadmin', () => {
  test.use(roleState('superadmin'));

  // the sites alerts.spec.ts and webhooks.spec.ts seed, so no new site joins the suite
  const ALERT_SITE = { id: 'site-alert-tests', name: 'Z Alert Test Site' };
  const WEBHOOK_SITE = { id: 'site-webhook-tests', name: 'Z Webhook Test Site' };
  const alerts = () => getAdminDb().doc(`sites/${ALERT_SITE.id}/settings/alerts`);
  const webhooks = () => getAdminDb().collection(`sites/${WEBHOOK_SITE.id}/webhooks`);

  test.beforeAll(async () => {
    for (const site of [ALERT_SITE, WEBHOOK_SITE]) {
      await seedSite({ ...site, owner: 'someone-else', timezone: 'UTC' });
      await grantMembership(site.id, TEST_USERS.superadmin.uid, 'admin');
    }
    await alerts().set(
      {
        rules: [
          {
            id: 'switch-rule',
            name: 'switch rule',
            metric: 'cpu_percent',
            operator: '>',
            value: 80,
            severity: 'warning',
            channels: ['email'],
            enabled: true,
            cooldownMinutes: 30,
          },
        ],
      },
      { merge: true },
    );
    await webhooks().doc('switch-webhook').set({
      description: 'switch webhook',
      url: 'https://example.com/switch-hook',
      events: ['machine.offline', 'deployment.failed'],
      paused: false,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      createdBy: 'super-uid',
      lastDeliveryAt: null,
      lastDeliveryStatus: null,
      failureCount: 0,
      deletedAt: null,
    });
  });

  test.afterAll(async () => {
    await alerts().set({ rules: [] }, { merge: true });
    await webhooks().doc('switch-webhook').delete();
    for (const site of [ALERT_SITE, WEBHOOK_SITE]) await revokeMembership(site.id, TEST_USERS.superadmin.uid);
  });

  for (const width of [1280, 390]) {
    test(`at ${width}px show deleted accounts leads with its switch, then its label`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/admin/users');
      const toggle = page.getByRole('switch', { name: 'show deleted accounts', exact: true });
      await expect(toggle).toBeVisible({ timeout: 15_000 });
      const label = page.locator('label', { hasText: 'show deleted accounts' });
      await expectFullyWithinViewport(page, toggle, 'the show deleted accounts switch');
      await expectFullyWithinViewport(page, label, 'its label');
      await expectBeside(toggle, label);
    });

    test(`at ${width}px an alert rule's switch sits on the rule's name, its buttons at the far end`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/admin/alerts');
      await expect(page.getByRole('heading', { name: 'alerts', exact: true })).toBeVisible({ timeout: 10_000 });
      await pickSite(page, ALERT_SITE.name);
      const toggle = page.getByRole('switch', { name: 'enable switch rule', exact: true });
      await expect(toggle).toBeVisible({ timeout: 10_000 });
      const card = toggle.locator('xpath=..');
      await expectBeside(toggle, card.getByText('switch rule', { exact: true }));
      // the buttons stay at the card's far end
      const remove = (await card.getByRole('button', { name: 'delete switch rule' }).boundingBox())!;
      const edge = (await card.boundingBox())!;
      expect(edge.x + edge.width - (remove.x + remove.width), 'delete sits at the far end').toBeLessThanOrEqual(24);
      await expectFullyWithinViewport(page, card.getByRole('button', { name: 'delete switch rule' }), 'delete');
    });

    test(`at ${width}px a webhook's switch sits on the webhook's name`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/admin/webhooks');
      await expect(page.getByRole('heading', { name: 'webhooks', exact: true })).toBeVisible({ timeout: 10_000 });
      await pickSite(page, WEBHOOK_SITE.name);
      const toggle = page.getByRole('switch', { name: 'enable switch webhook', exact: true });
      await expect(toggle).toBeVisible({ timeout: 10_000 });
      await expectBeside(toggle, toggle.locator('xpath=..').getByText('switch webhook', { exact: true }));
    });
  }
});
