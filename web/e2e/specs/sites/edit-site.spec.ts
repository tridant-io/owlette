/**
 * sites: a site's settings page, its general section and the site's two switches
 *
 * superadmin opens /admin/sites/site-to-rename, renames the site in general and
 * saves: the toast, the new title, and an Admin SDK read of sites/site-to-rename.name.
 * an empty name toasts an error and writes nothing. the site is the spec's own,
 * re-seeded before every test, so the shared site-A / site-B baseline stays untouched.
 *
 * keep screens awake sits in the machines section (?section=machines), and the
 * swoop switch in the site's row on admin panel → swoop (/admin/swoop). both
 * act at once, with no save, so the spec flips each and reads back
 * sites/site-to-rename/settings/{display,swoop}.
 *
 * each section's title is measured against the settings under it, by computed
 * font size.
 */

import { test, expect, type Locator, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { getAdminDb } from '../../helpers/emulator';
import { grantMembership, releaseFixtureSite, revokeMembership, seedSite, TEST_USERS } from '../../helpers/seed';
import { expectTitleLarger } from '../../helpers/typeScale';

test.use(roleState('superadmin'));

const RENAMEABLE_SITE_ID = 'site-to-rename';
const ORIGINAL_NAME = 'Original Rename Target';

test.beforeEach(async () => {
  // setDoc overwrites, so a rename never leaks into the next test
  await seedSite({
    id: RENAMEABLE_SITE_ID,
    name: ORIGINAL_NAME,
    owner: 'someone-else',
    timezone: 'UTC',
  });
  // the superadmin changes a site only as its member (adr 0021)
  await grantMembership(RENAMEABLE_SITE_ID, TEST_USERS.superadmin.uid, 'admin');
});

// a superadmin's sites sort by name and this one sorts ahead of site-A, so left
// behind it becomes the current site of later superadmin specs
test.afterAll(async () => {
  await revokeMembership(RENAMEABLE_SITE_ID, TEST_USERS.superadmin.uid);
  await releaseFixtureSite(RENAMEABLE_SITE_ID, 'someone-else');
});

async function openGeneralSection(page: Page) {
  await page.goto(`/admin/sites/${RENAMEABLE_SITE_ID}`);
  await expect(page.getByRole('heading', { level: 1, name: ORIGINAL_NAME, exact: true })).toBeVisible();
  const nameInput = page.getByLabel('site name');
  await expect(nameInput).toHaveValue(ORIGINAL_NAME);
  return nameInput;
}

test('superadmin renames a site from its general section', async ({ page }) => {
  const newName = `Renamed ${Date.now()}`;
  const nameInput = await openGeneralSection(page);

  await nameInput.fill(newName);
  await page.getByRole('button', { name: 'save', exact: true }).click();

  await expect(page.getByText(/site updated/i)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: newName, exact: true })).toBeVisible();

  const snap = await getAdminDb().collection('sites').doc(RENAMEABLE_SITE_ID).get();
  expect(snap.exists).toBe(true);
  expect(snap.data()!.name).toBe(newName);
});

test('saving an empty name shows an error and writes nothing', async ({ page }) => {
  const nameInput = await openGeneralSection(page);

  // whitespace only, which the save trims to nothing
  await nameInput.fill('   ');
  await page.getByRole('button', { name: 'save', exact: true }).click();

  await expect(page.getByText(/site name cannot be empty/i)).toBeVisible();

  const snap = await getAdminDb().collection('sites').doc(RENAMEABLE_SITE_ID).get();
  expect(snap.data()!.name).toBe(ORIGINAL_NAME);
});

// owner review 2026-11-28: the machines title read at the size of keep screens awake under it.
// billing is measured in jest alone: it shows only where plans are enforced or the site is billed
const SECTION_SETTINGS: [section: string, title: string, settings: (panel: Locator) => Locator[]][] = [
  [
    'general',
    'general',
    (panel) => [panel.getByText('site name', { exact: true }), panel.getByText('timezone', { exact: true })],
  ],
  [
    'members',
    'members',
    (panel) => [
      panel.getByRole('columnheader', { name: 'member', exact: true }),
      panel
        .getByRole('row')
        .filter({ hasText: TEST_USERS.superadmin.email })
        .getByText(TEST_USERS.superadmin.displayName!, { exact: true }),
    ],
  ],
  ['machines', 'machines', (panel) => [panel.getByText('keep screens awake', { exact: true })]],
  ['danger', 'danger zone', (panel) => [panel.getByText('delete this site', { exact: true })]],
];

for (const [section, title, settings] of SECTION_SETTINGS) {
  test(`the ${title} section's title renders larger than its settings`, async ({ page }) => {
    await page.goto(`/admin/sites/${RENAMEABLE_SITE_ID}?section=${section}`);
    const panel = page.getByRole('region', { name: title, exact: true });
    await expectTitleLarger(panel.getByRole('heading', { level: 2, name: title, exact: true }), ...settings(panel));
  });
}

test.describe("the site's switches", () => {
  const settingsDoc = (name: 'swoop' | 'display') =>
    getAdminDb().collection('sites').doc(RENAMEABLE_SITE_ID).collection('settings').doc(name);

  // the seeded site has neither document, so restoring is removing what the test wrote.
  // seedSite's setDoc rewrites the site doc only, never its subcollections.
  test.afterEach(async () => {
    await settingsDoc('display').delete();
    await settingsDoc('swoop').delete();
  });

  test('keep screens awake, in the machines section, writes its document at once', async ({ page }) => {
    await page.goto(`/admin/sites/${RENAMEABLE_SITE_ID}?section=machines`);

    // one machines panel holds the switch and the list
    const machines = page.getByRole('region', { name: 'machines', exact: true });
    const keepAwake = machines.getByRole('switch', { name: 'keep screens awake', exact: true });
    await expect(machines).toContainText('machines on this site never sleep, blank or lock');
    // the swoop switch left the site's page
    await expect(page.getByRole('switch', { name: 'swoop', exact: true })).toHaveCount(0);

    // enabled means the snapshot has answered; with no document, keep screens awake is on.
    // the switch is controlled by its snapshot, so the flip on screen is the document
    // answering, not the click.
    await expect(keepAwake).toBeEnabled();
    await expect(keepAwake).toBeChecked();
    await keepAwake.click();
    await expect(keepAwake).not.toBeChecked();

    expect((await settingsDoc('display').get()).data()?.keepAwake).toBe(false);
    expect((await settingsDoc('swoop').get()).exists).toBe(false);
  });

  test("the site's row on the swoop page writes its switch at once", async ({ page }) => {
    await page.goto('/admin/swoop');
    await expect(page.getByRole('heading', { level: 1, name: 'swoop', exact: true })).toBeVisible({
      timeout: 10_000,
    });
    const swoop = page.getByRole('switch', { name: `swoop on ${ORIGINAL_NAME}`, exact: true });

    // with no document, swoop is off
    await expect(swoop).toBeEnabled();
    await expect(swoop).not.toBeChecked();
    await swoop.click();
    await expect(swoop).toBeChecked();

    expect((await settingsDoc('swoop').get()).data()?.enabled).toBe(true);
    expect((await settingsDoc('display').get()).exists).toBe(false);
  });
});
