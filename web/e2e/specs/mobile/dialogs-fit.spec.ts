/**
 * a dialog taller than the screen keeps its actions on it. the height is the
 * owner's phone with chrome's bars showing: update owlette ran under the
 * address bar there, and its button could not be reached (2026-12-30).
 */

import type { DocumentData } from 'firebase-admin/firestore';
import { test, expect } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { getAdminDb } from '../../helpers/emulator';
import { seedMachine } from '../../helpers/seed';
import { seedInstallerLatest } from '../../helpers/coverageSeed';
import { assertNoHorizontalOverflow, expectFullyWithinViewport } from '../../helpers/mobile';

test.use({ ...roleState('admin'), viewport: { width: 412, height: 728 } });

const SITE_ID = 'site-A';
const MACHINE_IDS = Array.from({ length: 9 }, (_, i) => `e2e-dialog-fit-${i + 1}`);
// above seedMachine's agent_version 2.9.0, so every machine is outdated
const LATEST = '9.9.9';

const latestRef = () => getAdminDb().collection('installer_metadata').doc('latest');
let saved: DocumentData | undefined;

test.beforeEach(async () => {
  saved = (await latestRef().get()).data();
  for (const id of MACHINE_IDS) await seedMachine(SITE_ID, id, { monitorCount: 0 });
  await seedInstallerLatest(undefined, undefined, LATEST);
});

test.afterEach(async () => {
  const db = getAdminDb();
  await db.collection('installer_metadata').doc('data').collection('versions').doc(LATEST).delete();
  await (saved ? latestRef().set(saved) : latestRef().delete());
  for (const id of MACHINE_IDS) await db.collection('sites').doc(SITE_ID).collection('machines').doc(id).delete();
});

test('update owlette, with more machines than fit', async ({ page }) => {
  await page.goto('/dashboard');
  await page.getByRole('button', { name: /^update owlette/ }).click();

  const dialog = page.getByRole('dialog', { name: 'update owlette agents' });
  await expect(dialog).toContainText(MACHINE_IDS[0]);
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(728);

  // on screen as it opens, not after a scroll: only the machines scroll
  const update = dialog.getByRole('button', { name: /^update \d+ machine/ });
  await expect(update).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'cancel' })).toBeInViewport({ ratio: 1 });
  await expectFullyWithinViewport(page, dialog.getByText(MACHINE_IDS.at(-1)!), 'the last machine');
  await expect(update).toBeInViewport({ ratio: 1 });
  await assertNoHorizontalOverflow(page);
  await test.info().attach('update owlette', { body: await page.screenshot(), contentType: 'image/png' });
});

for (const { path, open, action } of [
  { path: '/talons', open: 'create talon', action: 'create talon' },
  { path: '/deployments', open: 'new deployment', action: /^deploy to/ },
  { path: '/settings/webhooks', open: 'create webhook', action: 'create webhook' },
]) {
  test(`${open}: its buttons stay on screen and nothing runs off the side`, async ({ page }) => {
    await page.goto(path);
    await page.getByRole('button', { name: open, exact: true }).first().click();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: action })).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'cancel' })).toBeInViewport({ ratio: 1 });
    // what sticks out past the box it is in, hidden overflow included
    const cut = await dialog.evaluate((el) =>
      [el, ...el.querySelectorAll('[role="group"]')]
        .filter((box) => box.scrollWidth > box.clientWidth + 1)
        .map((box) => `${box.tagName} ${box.scrollWidth} in ${box.clientWidth}`),
    );
    expect(cut).toEqual([]);
    await test.info().attach(open, { body: await page.screenshot(), contentType: 'image/png' });
  });
}

test('the pinned buttons cover nothing in a window that fits', async ({ page }) => {
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'help' }).click();
  await page.getByRole('menuitem').nth(1).click();

  const dialog = page.getByRole('dialog');
  const last = dialog.getByText('up to 100 MB, or paste an image');
  await expect(last).toBeVisible();
  // one reading, once the window has zoomed open: each box mid-zoom has its own scale
  const at = await last.evaluate(async (line) => {
    const box = line.closest<HTMLElement>('[role="dialog"]')!;
    await Promise.all(box.getAnimations().map((animation) => animation.finished));
    const footer = box.querySelector('[data-slot="dialog-footer"]')!.getBoundingClientRect();
    return {
      lineEnds: line.getBoundingClientRect().bottom,
      buttonsStart: footer.top,
      under: box.getBoundingClientRect().bottom - footer.bottom,
    };
  });
  expect(at.lineEnds).toBeLessThanOrEqual(at.buttonsStart + 1);
  // and they reach the window's own edge, so nothing scrolls past under them
  expect(at.under).toBeLessThanOrEqual(2);
});

test('the process form keeps save and cancel on screen', async ({ page }) => {
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'add process' }).first().click();

  const dialog = page.getByRole('dialog', { name: 'add process' });
  await expect(dialog.getByRole('button', { name: 'create process' })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'cancel' })).toBeInViewport({ ratio: 1 });
  await test.info().attach('add process', { body: await page.screenshot(), contentType: 'image/png' });
});
