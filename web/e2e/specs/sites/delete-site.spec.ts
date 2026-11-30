/**
 * sites: delete from a site's danger zone (C2.3)
 *
 * superadmin opens /admin/sites/site-to-delete?section=danger and presses delete
 * site. the confirm dialog names the site; confirming deletes it, toasts, and lands
 * on /admin/sites, because a superadmin still administers other sites. cancelling
 * does none of that. the site is re-seeded before every test, so the shared baseline
 * is untouched and the cancel test does not depend on order.
 *
 * the site's hoot chat, its share link and its webhook delivery live in top-level
 * collections, outside the site document: the delete takes them too, and keeps a
 * neighbouring site's. the share's public page answers 404 once it is gone.
 */

import crypto from 'crypto';
import { test, expect, type Page } from '../../helpers/test';
import { roleState } from '../../helpers/roles';
import { getAdminDb } from '../../helpers/emulator';
import { seedChatShare } from '../../helpers/coverageSeed';
import { grantMembership, releaseFixtureSite, revokeMembership, seedSite, TEST_USERS } from '../../helpers/seed';

test.use(roleState('superadmin'));

const DELETEABLE_SITE_ID = 'site-to-delete';
const DELETEABLE_SITE_NAME = 'Original Delete Target';
// no site document: only the records that name it, to show the delete keeps them
const NEIGHBOUR_SITE_ID = 'site-to-delete-neighbour';
// `shr_` + 18 random bytes, the shape the public page accepts
const SHARE_TOKEN = `shr_${crypto.randomBytes(18).toString('base64url')}`;
const NEIGHBOUR_SHARE_TOKEN = `shr_${crypto.randomBytes(18).toString('base64url')}`;

/** a chat with its turn record under it, a share link and a webhook delivery that name `siteId`. */
async function seedSiteRecords(siteId: string, shareToken: string): Promise<string[]> {
  const db = getAdminDb();
  const chat = `chats/e2e-delete-site-chat-${siteId}`;
  const delivery = `webhook_deliveries/e2e-delete-site-${siteId}__wh`;
  await Promise.all([
    db.doc(chat).set({ siteId, userId: 'someone-else', title: 'e2e delete site', messages: [] }),
    db.doc(`${chat}/stream/current`).set({ siteId, status: 'complete' }),
    db.doc(delivery).set({ siteId, subscriptionId: 'wh', state: 'succeeded', attempt: 1 }),
    seedChatShare({ token: shareToken, chatId: chat.slice('chats/'.length), createdBy: 'someone-else', siteId }),
  ]);
  return [chat, `${chat}/stream/current`, delivery, `chat_shares/${shareToken}`];
}

/** the paths of `paths` whose document exists. */
async function existing(paths: string[]): Promise<string[]> {
  const snaps = await Promise.all(paths.map((path) => getAdminDb().doc(path).get()));
  return paths.filter((_, i) => snaps[i].exists);
}

let sitePaths: string[] = [];
let neighbourPaths: string[] = [];

test.beforeEach(async () => {
  // so a prior delete can't leak into the next test
  await seedSite({
    id: DELETEABLE_SITE_ID,
    name: DELETEABLE_SITE_NAME,
    owner: 'someone-else',
    timezone: 'UTC',
  });
  // the superadmin changes a site only as its member (adr 0021)
  await grantMembership(DELETEABLE_SITE_ID, TEST_USERS.superadmin.uid, 'admin');
  sitePaths = await seedSiteRecords(DELETEABLE_SITE_ID, SHARE_TOKEN);
  neighbourPaths = await seedSiteRecords(NEIGHBOUR_SITE_ID, NEIGHBOUR_SHARE_TOKEN);
});

// a superadmin's sites sort by name and this one sorts ahead of site-A, so the copy
// the cancel test keeps would become the current site of later superadmin specs
test.afterAll(async () => {
  await revokeMembership(DELETEABLE_SITE_ID, TEST_USERS.superadmin.uid);
  await releaseFixtureSite(DELETEABLE_SITE_ID, 'someone-else');
  const db = getAdminDb();
  await Promise.all([...sitePaths, ...neighbourPaths].map((path) => db.doc(path).delete()));
});

async function openDangerZone(page: Page) {
  await page.goto(`/admin/sites/${DELETEABLE_SITE_ID}?section=danger`);
  await expect(page.getByRole('heading', { level: 1, name: DELETEABLE_SITE_NAME, exact: true })).toBeVisible();
  return page.getByRole('region', { name: 'danger zone' }).getByRole('button', { name: 'delete site', exact: true });
}

test('superadmin deletes a site from its danger zone', async ({ page }) => {
  expect((await page.request.get(`/share/${SHARE_TOKEN}`)).status(), 'the share link before the delete').toBe(200);
  const deleteButton = await openDangerZone(page);
  await deleteButton.click();

  const confirmDialog = page.getByRole('dialog', { name: /^delete site$/ });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText(DELETEABLE_SITE_NAME);

  await confirmDialog.getByRole('button', { name: 'delete site', exact: true }).click();

  await expect(page.getByText(/site deleted/i)).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/sites$/);

  const snap = await getAdminDb().collection('sites').doc(DELETEABLE_SITE_ID).get();
  expect(snap.exists).toBe(false);

  expect(await existing(sitePaths), "what is left of the site's chat, share link and delivery").toEqual([]);
  expect(await existing(neighbourPaths), "the neighbouring site's").toEqual(neighbourPaths);
  expect((await page.request.get(`/share/${SHARE_TOKEN}`)).status(), 'the share link after the delete').toBe(404);
});

test('cancelling the delete keeps the site', async ({ page }) => {
  const deleteButton = await openDangerZone(page);
  await deleteButton.click();

  const confirmDialog = page.getByRole('dialog', { name: /^delete site$/ });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'cancel', exact: true }).click();

  await expect(confirmDialog).toBeHidden();
  await expect(deleteButton).toBeVisible();

  const snap = await getAdminDb().collection('sites').doc(DELETEABLE_SITE_ID).get();
  expect(snap.exists).toBe(true);
  expect(snap.data()!.name).toBe(DELETEABLE_SITE_NAME);
  expect(await existing(sitePaths), "the site's chat, share link and delivery").toEqual(sitePaths);
});
