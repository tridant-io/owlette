/**
 * sites: a setting's switch sits right beside what it names
 *
 * owner, 2026-11-28: on a wide screen keep screens awake's switch sat at the far
 * right of the machines panel, away from its label. every setting's switch now
 * leads its row (SwitchRow), so this measures the one the owner saw, at a laptop
 * width and at a phone width, and the swoop page's site rows, which lead with
 * theirs the same way. it only reads site-A: no switch is moved, so the
 * baseline's settings stay as seeded.
 */

import { test, expect, type Locator, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { expectFullyWithinViewport } from '../../helpers/mobile';

test.use(roleState('admin'));

// the row's gap is 16px from sm up and 8px below it; past twice that, the two read as apart
const MAX_GAP_PX = 32;

/** the switch ends just before `named` starts, on the same line. */
async function expectBeside(toggle: Locator, named: Locator) {
  const box = (await toggle.boundingBox())!;
  const text = (await named.boundingBox())!;
  const gap = text.x - (box.x + box.width);
  expect(gap, 'what the switch names starts just after it').toBeGreaterThanOrEqual(0);
  expect(gap, 'what the switch names starts just after it').toBeLessThanOrEqual(MAX_GAP_PX);
  expect(box.y, 'the switch shares its line').toBeLessThan(text.y + text.height);
  expect(box.y + box.height, 'the switch shares its line').toBeGreaterThan(text.y);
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
