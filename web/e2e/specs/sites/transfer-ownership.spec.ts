/**
 * sites — transferring ownership from the members section of a site's settings.
 *
 * the owner of a site that has another member is refused a self-delete
 * (`needs_successor`). the refusal in the delete dialog links to that site's
 * members, where the owner hands the site to its admin and stays on as an admin.
 * the next delete from the same dialog goes through, and the site stays with its
 * new owner.
 *
 * the delete is live, so the site and both people are the spec's own. the control,
 * its confirm step and the refusal are shot at desktop and phone width, light and dark.
 *
 * a billed site's confirm says its billing stops at the end of the period (adr 0018);
 * that site is billed through the plans seam and nothing is transferred.
 */

import { test, expect, type Locator, type Page } from '../../helpers/test';
import { getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { CORE, clearPlanState, orgFor, siteEntitlements } from '../../helpers/plans';
import { seedSite, type TestUser } from '../../helpers/seed';
import { ACCOUNT_DELETE_SHARED } from '@/lib/accountDeletion';

test.use({ storageState: { cookies: [], origins: [] } });

const RUN = Date.now().toString();
const SITE_ID = `e2e-transfer-${RUN}`;
const SITE_NAME = 'e2e transfer venue';
const BILLING_LINE = 'its billing stops at the end of the period, and the new owner chooses its plan again.';

async function signIn(page: Page, user: TestUser) {
  await page.goto('/login');
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 15_000 });
}

async function askToDeleteAccount(page: Page, user: TestUser) {
  await page.getByTestId('user-menu-trigger').click();
  await page.getByRole('menuitem', { name: /account settings/i }).click();
  await page.getByRole('button', { name: /^danger zone$/i }).first().click();
  await page.getByRole('button', { name: 'delete account', exact: true }).click();
  await page.locator('#deletePassword').fill(user.password);
  await page.getByRole('button', { name: 'delete my account' }).click();
}

/** shoot the page at desktop and phone width, light and dark, once `show` has put up what is shot. */
async function shoot(page: Page, shot: string, show: () => Promise<void>, hide?: () => Promise<void>) {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 812 });
    await show();
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
        .toBe(colorScheme === 'dark');
      // with the menus' and dialogs' entrance animations finished
      await page.screenshot({ path: test.info().outputPath(`${shot}-${width}-${colorScheme}.png`), animations: 'disabled' });
    }
    await hide?.();
  }
}

/** a member's row, at any width: below md the table is laid out as blocks. */
const memberRow = (page: Page, email: string) => page.locator('tr').filter({ hasText: email });

const roleBadge = (row: Locator, role: 'owner' | 'admin') =>
  row.locator('[data-slot="badge"]').filter({ hasText: new RegExp(`^${role}$`) });

test('an owner hands their site to its admin, and can then delete their account', async ({ page }) => {
  const db = getAdminDb();
  const owner = dedicatedUser('member', `xfer-from-${RUN}`);
  owner.sites = [SITE_ID];
  owner.siteRoles = { [SITE_ID]: 'owner' };
  const heir = dedicatedUser('member', `xfer-to-${RUN}`);
  heir.sites = [SITE_ID];
  heir.siteRoles = { [SITE_ID]: 'admin' };
  await seedSite({ id: SITE_ID, name: SITE_NAME, owner: owner.uid });
  await seedDedicatedUser(owner);
  await seedDedicatedUser(heir);

  try {
    await signIn(page, owner);

    // refused: the dialog says why, and links to the site's members
    await askToDeleteAccount(page, owner);
    const refusal = page.locator('[data-sonner-toast]').filter({ hasText: ACCOUNT_DELETE_SHARED([SITE_NAME]) });
    await expect(refusal).toBeVisible();
    const toMembers = page.getByRole('dialog', { name: 'delete account' }).getByRole('link', { name: SITE_NAME });
    await expect(toMembers).toHaveAttribute('href', `/admin/sites/${SITE_ID}?section=members`);
    await shoot(page, 'delete-refused', async () => {
      await expect(toMembers).toBeVisible();
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await toMembers.click();
    await page.waitForURL(`**/admin/sites/${SITE_ID}?section=members`);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // the pointer off the toaster, whose hover holds a toast, so the refusal's toast leaves the shots below
    await page.mouse.move(0, 0);
    await expect(refusal).toBeHidden({ timeout: 20_000 });

    // the control: the heir's row menu
    await expect(roleBadge(memberRow(page, heir.email), 'admin')).toBeVisible();
    const options = page.getByRole('button', { name: `options for ${heir.email}`, exact: true });
    const transferItem = page.getByRole('menuitem', { name: 'transfer ownership...', exact: true });
    await shoot(
      page,
      'transfer-control',
      async () => {
        await options.click();
        await expect(transferItem).toBeVisible();
        // off the trigger, whose hover tooltip would cover the menu
        await page.mouse.move(0, 0);
      },
      () => page.keyboard.press('Escape'),
    );

    // the confirm step says who becomes owner and what the owner becomes
    const confirm = page.getByRole('dialog', { name: 'transfer ownership', exact: true });
    await shoot(page, 'transfer-confirm', async () => {
      if (await confirm.isVisible()) return;
      await options.click();
      await transferItem.click();
      await expect(confirm).toBeVisible();
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(confirm).toContainText(heir.email);
    await expect(confirm).toContainText('you stay on as an admin');
    // nobody pays for this site
    await expect(confirm).not.toContainText(BILLING_LINE);
    await confirm.getByRole('button', { name: 'transfer ownership', exact: true }).click();

    await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'ownership transferred' })).toBeVisible();
    await expect(confirm).toBeHidden();
    await expect(roleBadge(memberRow(page, heir.email), 'owner')).toBeVisible();
    await expect(roleBadge(memberRow(page, owner.email), 'admin')).toBeVisible();
    expect((await db.doc(`sites/${SITE_ID}`).get()).data()?.owner).toBe(heir.uid);
    expect((await db.doc(`sites/${SITE_ID}/members/${heir.uid}`).get()).data()).toMatchObject({ role: 'owner' });
    expect((await db.doc(`sites/${SITE_ID}/members/${owner.uid}`).get()).data()).toMatchObject({ role: 'admin' });

    // the same delete now goes through, and the site stays with its new owner
    await page.goto('/dashboard');
    await askToDeleteAccount(page, owner);
    // by the data, not the toast: the deleted account's sign-out may navigate it away
    await expect.poll(async () => (await db.doc(`users/${owner.uid}`).get()).exists).toBe(false);
    expect((await db.doc(`sites/${SITE_ID}`).get()).data()?.owner).toBe(heir.uid);
  } finally {
    await Promise.allSettled([
      db.recursiveDelete(db.collection('sites').doc(SITE_ID)),
      db.recursiveDelete(db.collection('users').doc(owner.uid)),
      db.recursiveDelete(db.collection('users').doc(heir.uid)),
      getAdminAuth().deleteUser(owner.uid),
      getAdminAuth().deleteUser(heir.uid),
    ]);
  }
});

test("a billed site's transfer confirm says its billing stops at the end of the period", async ({ page }) => {
  const db = getAdminDb();
  const site = `e2e-transfer-billed-${RUN}`;
  const owner = dedicatedUser('member', `xfer-billed-${RUN}`);
  owner.sites = [site];
  owner.siteRoles = { [site]: 'owner' };
  const heir = dedicatedUser('member', `xfer-billed-heir-${RUN}`);
  heir.sites = [site];
  heir.siteRoles = { [site]: 'admin' };
  await seedSite({ id: site, name: 'e2e billed venue', owner: owner.uid });
  await seedDedicatedUser(owner);
  await seedDedicatedUser(heir);
  // core, billed to the owner's organization for this month, as the billing fake leaves a bought site
  const now = new Date();
  await siteEntitlements(site).set({
    ...CORE,
    orgId: orgFor(owner.uid),
    billing: {
      periodStart: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      periodEnd: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
      endsAt: null,
      cancelAtPeriodEnd: false,
      productId: 'prd_owlette_core',
      founders: false,
    },
  });
  await db.doc(`sites/${site}`).update({ billing: { tier: 'core', founders: false, payerUid: owner.uid } });

  try {
    await signIn(page, owner);
    await page.goto(`/admin/sites/${site}?section=members`);
    const confirm = page.getByRole('dialog', { name: 'transfer ownership', exact: true });
    await shoot(page, 'transfer-confirm-billed', async () => {
      if (await confirm.isVisible()) return;
      await page.getByRole('button', { name: `options for ${heir.email}`, exact: true }).click();
      await page.getByRole('menuitem', { name: 'transfer ownership...', exact: true }).click();
      await expect(confirm).toContainText(BILLING_LINE);
    });

    await confirm.getByRole('button', { name: 'cancel', exact: true }).click();
    await expect(confirm).toBeHidden();
    expect((await db.doc(`sites/${site}`).get()).data()?.owner).toBe(owner.uid);
  } finally {
    await Promise.allSettled([
      clearPlanState([owner.uid, heir.uid], [site]),
      db.recursiveDelete(db.collection('sites').doc(site)),
      db.recursiveDelete(db.collection('users').doc(owner.uid)),
      db.recursiveDelete(db.collection('users').doc(heir.uid)),
      getAdminAuth().deleteUser(owner.uid),
      getAdminAuth().deleteUser(heir.uid),
    ]);
  }
});
