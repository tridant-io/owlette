/**
 * sites — the site switcher's filter, past five sites.
 *
 * a superadmin sees every site, and this file seeds twelve of its own on top
 * of the baseline. the header's switcher opens on a filter, part of one name
 * narrows it to that site, and picking it switches the dashboard there; escape
 * clears the filter before it closes the switcher. owlette swoop's picker
 * (`/swoop`) has the same filter in its site list, where enter picks the first
 * match, and so does the admin panel's site picker (`/admin/hoot`, one of the
 * pages it is on). on each admin page that has one (alerts, hoot, schedules,
 * tokens and webhooks) a visible "site" label on the picker's left names it,
 * at desktop width and at 390px, where both stay on screen and the page does
 * not scroll sideways. a machine's move dialog picks its site in the same
 * picker: it opens on the filter, its list scrolls under the wheel, and its
 * first escape clears the filter and the next closes the list but not the
 * dialog. keys are pressed one at a time, as a person types them: a menu takes
 * a typed key as typeahead unless the filter keeps it. the filter is a search
 * row whose x clears it; the report keeps pictures of the open switcher, dark
 * and light, of swoop's and the admin panel's lists, of each labelled picker at
 * 390px and of the move dialog's list, because the look is the owner's to judge.
 *
 * the sites are released after the file and the superadmin's saved site put
 * back: the suite runs one worker, so either would carry into later specs.
 */

import crypto from 'crypto';
import { test, expect, type Page } from '../../helpers/test';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from '../../helpers/emulator';
import { assertNoHorizontalOverflow, expectFullyWithinViewport } from '../../helpers/mobile';
import { attachPicture } from '../../helpers/picture';
import { roleState } from '../../helpers/roles';
import { grantMembership, releaseFixtureSite, revokeMembership, seedMachine, seedSite, TEST_USERS } from '../../helpers/seed';
import { sitePickerLabel, sitePickerList, sitePickerRow, sitePickerTrigger } from '../../helpers/sitePicker';

test.use(roleState('superadmin'));

const SUFFIX = crypto.randomBytes(4).toString('hex');
const WORDS = ['amber', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'harbor', 'island', 'juniper', 'kestrel', 'lagoon'];
// the suffix keeps every name to this run, so a typed part of one matches nothing an earlier run left
const SITES = WORDS.map((word) => ({ id: `switcher-${word}-${SUFFIX}`, name: `Switcher ${word} ${SUFFIX}` }));
const KESTREL = SITES[WORDS.indexOf('kestrel')];
const LAGOON = SITES[WORDS.indexOf('lagoon')];
const OWNER = 'someone-else';

const userDoc = () => getAdminDb().collection('users').doc(TEST_USERS.superadmin.uid);
const savedSiteId = async () => (await userDoc().get()).get('lastSiteId') as string | undefined;
let savedBefore: string | undefined;

test.beforeAll(async () => {
  savedBefore = await savedSiteId();
  await Promise.all(SITES.map((site) => seedSite({ ...site, owner: OWNER, timezone: 'UTC' })));
});

test.afterAll(async () => {
  await userDoc().update({ lastSiteId: savedBefore ?? FieldValue.delete() });
  await Promise.all(SITES.map((site) => releaseFixtureSite(site.id, OWNER)));
});

// this run's sites, in the open switcher
const runSites = (page: Page) => page.getByRole('menu').getByRole('menuitem', { name: new RegExp(SUFFIX) });

async function openSwitcher(page: Page) {
  await page.goto('/dashboard');
  await page.getByTestId('site-switcher-trigger').click();
  const filter = page.getByRole('menu').getByRole('textbox', { name: 'filter sites', exact: true });
  await expect(filter).toBeFocused();
  await expect(runSites(page)).toHaveCount(SITES.length);
  return filter;
}

test("the header's switcher opens on a filter, and picking a match switches to that site", async ({ page }) => {
  const filter = await openSwitcher(page);

  await filter.pressSequentially(`kestrel ${SUFFIX}`);

  await expect(filter).toHaveValue(`kestrel ${SUFFIX}`);
  await expect(runSites(page)).toHaveCount(1);
  await expect(page.getByRole('menuitem', { name: 'Site A (Assigned)' })).toHaveCount(0);
  // anchored, not exact: the row's name runs on into its machine count
  const match = page.getByRole('menuitem', { name: new RegExp(`^${KESTREL.name}`) });
  await expect(match.locator('mark')).toHaveText(`kestrel ${SUFFIX}`);

  const menu = page.getByRole('menu');
  const clear = menu.getByRole('button', { name: 'clear filter' });
  await expect(clear).toBeVisible();
  await attachPicture(page, menu, 'switcher filter, dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
  await expect(clear).toBeVisible();
  await attachPicture(page, menu, 'switcher filter, light');

  await clear.click();

  await expect(runSites(page)).toHaveCount(SITES.length);

  await match.click();

  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByTestId('site-switcher-trigger')).toContainText(KESTREL.name);
  // the header saves the site from the browser, unawaited: wait for it, or it
  // could land after afterAll has put the old one back
  await expect.poll(savedSiteId).toBe(KESTREL.id);
});

test("escape clears the switcher's filter first, then closes the switcher", async ({ page }) => {
  const filter = await openSwitcher(page);
  await filter.pressSequentially('lagoon');
  await expect(runSites(page)).toHaveCount(1);

  await filter.press('Escape');

  await expect(filter).toHaveValue('');
  await expect(runSites(page)).toHaveCount(SITES.length);

  await filter.press('Escape');

  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByTestId('site-switcher-trigger')).toBeFocused();
});

test("owlette swoop's picker has the same filter in its site list, and enter picks the first match", async ({ page }) => {
  await page.goto('/swoop');
  const trigger = page.getByTestId('swoop-picker-site');
  await trigger.click();

  const list = page.getByRole('dialog', { name: 'sites', exact: true });
  const filter = list.getByRole('textbox', { name: 'filter sites', exact: true });
  await expect(filter).toBeFocused();
  await filter.pressSequentially(`lagoon ${SUFFIX}`);
  // this run's sites: the filter's x is a button in the list too
  await expect(list.getByRole('button', { name: new RegExp(SUFFIX) })).toHaveCount(1);
  await expect(list.getByRole('button', { name: new RegExp(`^${LAGOON.name}`) })).toBeVisible();
  await attachPicture(page, list, 'picker site list, dark');

  await filter.press('Enter');

  await expect(list).toHaveCount(0);
  await expect(trigger).toContainText(LAGOON.name);
  await expect(page.getByText('no machines in this site yet')).toBeVisible();
  await expect.poll(savedSiteId).toBe(LAGOON.id);
});

test("the admin panel's site picker has the same filter, and picking a match shows that site", async ({ page }) => {
  await page.goto('/admin/hoot');
  await sitePickerTrigger(page).click();

  const list = sitePickerList(page);
  const filter = list.getByRole('textbox', { name: 'filter sites', exact: true });
  await expect(filter).toBeFocused();
  await filter.pressSequentially(`kestrel ${SUFFIX}`);
  await expect(list.locator('[data-site-item]')).toHaveCount(1);
  await expect(sitePickerRow(page, KESTREL.name).locator('mark')).toHaveText(`kestrel ${SUFFIX}`);
  await attachPicture(page, list, 'admin site picker, dark');

  await sitePickerRow(page, KESTREL.name).click();

  await expect(list).toHaveCount(0);
  await expect(sitePickerTrigger(page)).toContainText(KESTREL.name);
  await expect.poll(savedSiteId).toBe(KESTREL.id);
});

const ADMIN_PICKER_PAGES = ['/admin/alerts', '/admin/hoot', '/admin/schedules', '/admin/tokens', '/admin/webhooks'];

/** the "site" label names the picker and sits on its left, on its row */
async function expectLabelledPicker(page: Page) {
  const trigger = sitePickerTrigger(page);
  const label = sitePickerLabel(page);
  await expect(label).toBeVisible();
  await expect(trigger).toBeVisible();
  await expect(label).toHaveAttribute('for', (await trigger.getAttribute('id')) ?? '');
  await expect(trigger).not.toHaveAttribute('aria-label');
  const l = (await label.boundingBox())!;
  const t = (await trigger.boundingBox())!;
  expect(l.x + l.width).toBeLessThanOrEqual(t.x);
  const middle = l.y + l.height / 2;
  expect(middle).toBeGreaterThan(t.y);
  expect(middle).toBeLessThan(t.y + t.height);
}

for (const path of ADMIN_PICKER_PAGES) {
  test(`${path}: a "site" label on the picker's left names it, and its list opens on the filter`, async ({ page }) => {
    await page.goto(path);
    await expectLabelledPicker(page);

    await sitePickerLabel(page).click();

    const filter = sitePickerList(page).getByRole('textbox', { name: 'filter sites', exact: true });
    await expect(filter).toBeFocused();
    await filter.press('Escape');
    await expect(sitePickerList(page)).toHaveCount(0);
  });
}

test.describe('at 390px', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const path of ADMIN_PICKER_PAGES) {
    test(`${path}: the label stays beside the picker, both on screen, with no sideways scroll`, async ({ page }) => {
      await page.goto(path);
      await expectLabelledPicker(page);
      await expectFullyWithinViewport(page, sitePickerLabel(page), 'the site label');
      await expectFullyWithinViewport(page, sitePickerTrigger(page), 'the site picker');
      await assertNoHorizontalOverflow(page);
      await attachPicture(page, sitePickerTrigger(page).locator('..'), `${path} site picker, 390px, dark`);
    });
  }

  test("/admin/alerts: a long site name doesn't push presets off the picker's row", async ({ page }) => {
    // presets is for the site's members: a superadmin who is not one gets the member lock
    await grantMembership(KESTREL.id, TEST_USERS.superadmin.uid, 'admin');
    try {
      await page.goto('/admin/alerts');
      await sitePickerTrigger(page).click();
      await sitePickerRow(page, KESTREL.name).click();
      await expect(sitePickerTrigger(page)).toContainText(KESTREL.name);

      const presets = page.getByRole('button', { name: 'presets', exact: true });
      await expect(presets).toBeVisible();
      const t = (await sitePickerTrigger(page).boundingBox())!;
      const p = (await presets.boundingBox())!;
      const middle = p.y + p.height / 2;
      expect(middle).toBeGreaterThan(t.y);
      expect(middle).toBeLessThan(t.y + t.height);
      await expectFullyWithinViewport(page, presets, 'presets');
    } finally {
      await revokeMembership(KESTREL.id, TEST_USERS.superadmin.uid);
    }
  });
});

test.describe("a machine's move dialog", () => {
  const MOVER = `e2e-switcher-mover-${SUFFIX}`;
  const machineDoc = () => getAdminDb().doc(`sites/${KESTREL.id}/machines/${MOVER}`);

  // a superadmin moves a machine only onto a site they are a member of (adr 0021), so
  // membership of the twelve puts eleven of them in the dialog's list. one commit: written
  // one at a time, the grants took most of the hook's 30s on a busy box
  test.beforeAll(async () => {
    const batch = getAdminDb().batch();
    for (const site of SITES) await grantMembership(site.id, TEST_USERS.superadmin.uid, 'admin', undefined, batch);
    await batch.commit();
    await seedMachine(KESTREL.id, MOVER, { siteMove: true, monitorCount: 0 });
  });

  test.afterAll(async () => {
    await machineDoc().delete();
    await Promise.all(SITES.map((site) => revokeMembership(site.id, TEST_USERS.superadmin.uid)));
  });

  test('picks its site with the same filter, and escape clears it before it closes the list', async ({ page }) => {
    await page.goto(`/admin/sites/${KESTREL.id}?section=machines`);
    await page.getByRole('button', { name: `move ${MOVER}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `move ${MOVER}`, exact: true });
    await dialog.getByRole('combobox', { name: 'move to', exact: true }).click();

    const list = sitePickerList(page);
    const filter = list.getByRole('textbox', { name: 'filter sites', exact: true });
    await expect(filter).toBeFocused();
    // the dialog locks the page's scroll; the list's own still turns under the wheel
    const rows = list.locator('[data-site-item]');
    await rows.first().hover();
    await page.mouse.wheel(0, 400);
    await expect.poll(() => rows.first().evaluate((row) => row.parentElement!.scrollTop)).toBeGreaterThan(0);
    await attachPicture(page, list, 'move dialog site list, dark');

    await filter.pressSequentially(`lagoon ${SUFFIX}`);
    await expect(rows).toHaveCount(1);
    await expect(sitePickerRow(page, LAGOON.name).locator('mark')).toHaveText(`lagoon ${SUFFIX}`);

    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    // every target is back: eleven of this run's, and any baseline site the superadmin belongs to
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(SITES.length - 1);

    await filter.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('combobox', { name: 'move to', exact: true })).toBeFocused();
  });
});
