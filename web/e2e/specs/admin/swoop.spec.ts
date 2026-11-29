/**
 * Admin — swoop, one item under fleet: one page with a table of the sites the
 * caller may change, each with its owner (a site admin's role) and its swoop
 * switch, which writes `sites/{site}/settings/swoop` at once, the header's
 * filter over them, and the live sessions under it.
 *
 * Session records are server-only (`sites/{site}/machines/{m}/swoop_sessions/{sid}`,
 * no rule reaches them), so the page reads them through
 * `/api/sites/{siteId}/swoop/sessions` per site and kills through the machine's
 * own `swoop/kill` route with the row's sid. The emulator has no signal worker,
 * so every kill here takes the queued `swoop_kill` command path.
 *
 * The record is written straight through the Admin SDK with the store's shape:
 * minting one for real needs a totp step-up (`swoop/session.spec.ts`), and
 * nothing on this page depends on how the session started. It is rewritten
 * live before each test, so the absence check never passes on a record the
 * kill test already ended.
 */

import crypto from 'crypto';
import { test, expect, type Page } from '../../helpers/test';
import { getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { roleState } from '../../helpers/roles';
import { seedMachine, seedMemberRow, seedSite, TEST_USERS, type TestUser } from '../../helpers/seed';

const SUFFIX = crypto.randomBytes(4).toString('hex');
const SITE_ID = `site-admin-swoop-${SUFFIX}`;
const SITE_OWNER = 'someone-else';
const MACHINE_ID = `mach-admin-swoop-${SUFFIX}`;
const SID = `sid-admin-swoop-${SUFFIX}`;
const SITE_NAME = `Swoop admin ${SUFFIX}`;
const MACHINE_PATH = `sites/${SITE_ID}/machines/${MACHINE_ID}`;

let viewer: TestUser;

const sessionDoc = () => getAdminDb().doc(`${MACHINE_PATH}/swoop_sessions/${SID}`);

test.beforeAll(async () => {
  await seedSite({ id: SITE_ID, name: SITE_NAME, owner: SITE_OWNER, timezone: 'UTC' });
  // no monitors: a hardware subdoc would outlive the machine doc's delete.
  await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
  // a viewer of this site's machine is a member of this site, not of site-A.
  viewer = await seedDedicatedUser({ ...dedicatedUser('member', `swoop-admin-${SUFFIX}`), sites: [SITE_ID] });
});

test.beforeEach(async () => {
  const now = Date.now();
  await sessionDoc().set({
    sid: SID,
    siteId: SITE_ID,
    machineId: MACHINE_ID,
    state: 'live',
    createdBy: `user:${viewer.uid}`,
    startedAt: now,
    viewers: [
      { viewerId: `viewer-${SUFFIX}`, uid: viewer.uid, ctl: true, joinedAt: now, leaseExpiresAt: now + 300_000 },
    ],
  });
});

test.afterAll(async () => {
  const db = getAdminDb();
  await sessionDoc().delete();
  // the kill writes these two beside the session.
  await db.doc(`${MACHINE_PATH}/swoop_step_up_revocations/current`).delete();
  await db.doc(`${MACHINE_PATH}/commands/pending`).delete();
  await db.doc(MACHINE_PATH).delete();
  // the settings test's switch writes this one.
  await db.doc(`sites/${SITE_ID}/settings/swoop`).delete();
  await db.doc(`sites/${SITE_ID}/members/${SITE_OWNER}`).delete();
  await db.doc(`sites/${SITE_ID}/members/${viewer.uid}`).delete();
  await db.doc(`sites/${SITE_ID}/members/${TEST_USERS.superadmin.uid}`).delete();
  await db.doc(`sites/${SITE_ID}`).delete();
  await db.doc(`users/${viewer.uid}`).delete();
  await getAdminAuth().deleteUser(viewer.uid);
});

/** the sidebar's links in one of its sections, in order. */
function sidebarSection(page: Page, name: string) {
  return page.locator('#admin-sidebar').getByRole('group', { name, exact: true }).getByRole('link');
}

async function gotoSwoopSessions(page: Page) {
  await page.goto('/admin/swoop');
  // 10s: RequireAdminAccess shows a "verifying permissions..." gate while
  // AuthContext hydrates against the auth emulator, and the default 5s races
  // that on cold-emulator runs.
  await expect(page.getByRole('heading', { name: 'swoop', exact: true })).toBeVisible({ timeout: 10_000 });
  // one round over every site the user can see, then the table or the empty state.
  await expect(page.getByText('loading sessions...')).toHaveCount(0, { timeout: 15_000 });
}

test.describe('as a superadmin', () => {
  test.use(roleState('superadmin'));

  test('lists the live session with its viewer and ends it with a kill', async ({ page }) => {
    await gotoSwoopSessions(page);

    const row = page.getByRole('row', { name: new RegExp(MACHINE_ID) });
    await expect(row).toBeVisible();
    await expect(row).toContainText(viewer.email);
    await expect(row.getByText('control', { exact: true })).toBeVisible();
    await expect(row).toContainText('live');

    await row.getByRole('button', { name: 'kill', exact: true }).click();
    const confirmDialog = page.getByRole('dialog', { name: 'end this session?' });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(MACHINE_ID);
    await confirmDialog.getByRole('button', { name: 'end session', exact: true }).click();

    // no signal worker in the emulator: the kill is queued for the machine.
    await expect(page.getByText('session ended', { exact: true })).toBeVisible();
    await expect(page.getByText('queued for the machine', { exact: true })).toBeVisible();
    await expect(page.getByRole('row', { name: new RegExp(MACHINE_ID) })).toHaveCount(0);

    const record = (await sessionDoc().get()).data();
    expect(record?.state).toBe('ended');
    expect(record?.endReason).toBe('killed');

    const pending = await getAdminDb().doc(`${MACHINE_PATH}/commands/pending`).get();
    const queued = Object.values(pending.data() ?? {}) as Array<{ type?: string; sid?: string }>;
    expect(queued.some((cmd) => cmd.type === 'swoop_kill' && cmd.sid === SID)).toBe(true);
  });

  test('swoop and hoot are single items under fleet, with no sections of their own', async ({ page }) => {
    await gotoSwoopSessions(page);

    const sections = page.locator('#admin-sidebar').getByRole('group');
    await expect(sections).toHaveText([/^people/, /^fleet/, /^configuration/, /^support/]);
    const fleet = sidebarSection(page, 'fleet');
    await expect(fleet).toHaveText(['sites', 'installers', 'agent tokens', 'swoop', 'hoot']);
    await expect(fleet.nth(3)).toHaveAttribute('href', '/admin/swoop');
    await expect(fleet.nth(3)).toHaveAttribute('aria-current', 'page');
    await expect(fleet.nth(4)).toHaveAttribute('href', '/admin/hoot');
  });

  // the kill above needs no member row (adr 0021); the switch changes the site's settings, which does
  test("the swoop page lists the site, and its row's switch writes at once, once the superadmin is a member", async ({ page }) => {
    await gotoSwoopSessions(page);
    const locked = page.getByRole('switch', { name: `swoop on ${SITE_NAME}`, exact: true });
    await expect(locked).toBeDisabled();

    await seedMemberRow(SITE_ID, TEST_USERS.superadmin.uid, 'admin');
    await page.reload();
    const swoop = page.getByRole('switch', { name: `swoop on ${SITE_NAME}`, exact: true });
    // enabled means the snapshot has answered; with no document, swoop is off. the
    // switch follows its snapshot, so the flip on screen is the document answering.
    await expect(swoop).toBeEnabled();
    await expect(swoop).not.toBeChecked();
    await swoop.click();
    await expect(swoop).toBeChecked();
    expect((await getAdminDb().doc(`sites/${SITE_ID}/settings/swoop`).get()).data()?.enabled).toBe(true);

    // a reload reads it back
    await page.reload();
    await expect(page.getByRole('switch', { name: `swoop on ${SITE_NAME}`, exact: true })).toBeChecked();
  });

  // the column and filter admin panel → sites has (`sites/site-list.spec.ts`)
  test("each site's row names its owner, and the filter narrows the rows, says so, and escape clears it", async ({ page }) => {
    // a superadmin's list is every site, and a full run holds more than the baseline's three
    const { count: total } = (await getAdminDb().collection('sites').count().get()).data();
    await gotoSwoopSessions(page);
    const siteRows = page.getByRole('row').filter({ has: page.getByRole('switch', { name: /^swoop on / }) });
    await expect(siteRows).toHaveCount(total);
    await expect(page.getByRole('columnheader', { name: 'owner', exact: true })).toBeVisible();
    await expect(siteRows.filter({ hasText: 'Site C (Owned)' })).toContainText(TEST_USERS.owner.email);

    const filter = page.getByRole('textbox', { name: 'filter sites', exact: true });
    await filter.fill(SUFFIX);
    await expect(siteRows).toHaveCount(1);
    await expect(siteRows.first()).toContainText(SITE_NAME);
    await expect(page.getByText(`showing 1 of ${total} sites`, { exact: true })).toBeVisible();
    // the sessions are not the filter's: the live one stays listed
    await expect(page.getByRole('row', { name: new RegExp(MACHINE_ID) })).toBeVisible();

    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    await expect(siteRows).toHaveCount(total);
    await expect(page.getByText(/^showing \d+ of \d+ sites$/)).toHaveCount(0);
  });
});

test.describe('as a site admin of another site', () => {
  test.use(roleState('admin'));

  test('the page loads without the session on a site the admin does not hold', async ({ page }) => {
    // the record is live while the page looks, so its absence is the scoping and not the kill above.
    expect((await sessionDoc().get()).data()?.state).toBe('live');

    await gotoSwoopSessions(page);

    await expect(page.getByText(MACHINE_ID)).toHaveCount(0);
    await expect(page.getByText(viewer.email)).toHaveCount(0);
  });

  test('the swoop page never lists a site the admin does not run', async ({ page }) => {
    await gotoSwoopSessions(page);

    // the site the admin does run is listed
    await expect(page.getByRole('switch', { name: 'swoop on Site A (Assigned)', exact: true })).toBeVisible();
    await expect(page.getByRole('switch', { name: `swoop on ${SITE_NAME}`, exact: true })).toHaveCount(0);
  });

  test("the row reads the admin's role where a superadmin reads the owner", async ({ page }) => {
    await gotoSwoopSessions(page);

    await expect(page.getByRole('columnheader', { name: 'your role', exact: true })).toBeVisible();
    const row = page.getByRole('row').filter({
      has: page.getByRole('switch', { name: 'swoop on Site A (Assigned)', exact: true }),
    });
    // the switch, the site, then the role
    await expect(row.getByRole('cell').nth(2)).toHaveText('admin');
  });
});
