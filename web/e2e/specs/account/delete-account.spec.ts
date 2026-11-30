/**
 * Account — deleting your own account (`DELETE /api/users/me`): the site it owns alone, its
 * agent tokens, and the hoot share links it made, whose public page answers 404 afterwards.
 * When the delete is refused, the dialog says why and names the site.
 *
 * A site the person owns alone goes whole, through the site delete: its members, webhooks,
 * settings and `config/{siteId}` as well as its machines, and outside it its fleet sessions,
 * hoot chats and follow-ups, chat api conversations, share links and webhook deliveries.
 * A site they only belong to keeps all of that, without the person: their member row goes, and
 * so do their own chat api conversations and follow-ups there.
 * While a machine is switching into the site, the
 * delete answers 409 `move_switching` and keeps everything. A machine someone paired on a site
 * they don't own belongs to that site, so its token keeps working after they delete their
 * account: a fielded agent refused a refresh unpairs. The tokens of a site the deletion takes
 * with it go.
 *
 * The delete is live, so the sites and the user are the spec's own, never site-A, whose
 * token list admin/tokens.spec.ts reads. After it, each token is refreshed the way a
 * pre-rotation agent does (no version header, so nothing rotates): a token that is gone
 * answers 401, the answer an agent unpairs on. Past the lookup the route mints through
 * Google's real endpoint, which the rig cannot reach, so a kept token fails there instead.
 */

import crypto from 'crypto';
import { test, expect, type APIRequestContext, type Page } from '../../helpers/test';
import { FieldValue } from 'firebase-admin/firestore';
import { AUTH_EMULATOR_URL, getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedChatShare, seedDedicatedUser } from '../../helpers/coverageSeed';
import { seedSite, type TestUser } from '../../helpers/seed';
import { ACCOUNT_DELETE_MOVING, ACCOUNT_DELETE_SHARED } from '@/lib/accountDeletion';

test.use({ storageState: { cookies: [], origins: [] } });

const RUN = Date.now().toString();
const MEMBER_SITE = `e2e-selfdelete-member-${RUN}`;
const OWN_SITE = `e2e-selfdelete-own-${RUN}`;
const MACHINE_ID = 'e2e-selfdelete-machine';

/** a machine switching into the site, as the move's credential fetch leaves it. */
async function seedSwitchingMove(targetSiteId: string, requestedBy: string) {
  const requestedAt = Date.now();
  const move = getAdminDb().doc(`machine_moves/e2e-selfdelete-source:${MACHINE_ID}`);
  await move.set({
    moveId: `e2e-selfdelete-source:${MACHINE_ID}`,
    sourceSiteId: 'e2e-selfdelete-source',
    targetSiteId,
    machineId: MACHINE_ID,
    status: 'switching',
    requestedBy,
    requestedAt,
    expiresAt: requestedAt + 7 * 86_400_000,
  });
  return move;
}

/**
 * sign in, ask for the delete from account settings, and expect the toast to say why it
 * was refused. then shoot it at desktop and phone width, light and dark.
 */
async function expectRefusalInTheDialog(page: Page, user: TestUser, why: string, shot: string) {
  await page.goto('/login');
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 15_000 });
  await page.getByTestId('user-menu-trigger').click();
  await page.getByRole('menuitem', { name: /account settings/i }).click();
  await page.getByRole('button', { name: /^danger zone$/i }).first().click();
  await page.getByRole('button', { name: 'delete account', exact: true }).click();
  await page.locator('#deletePassword').fill(user.password);
  await page.getByRole('button', { name: 'delete my account' }).click();

  const toast = page.locator('[data-sonner-toast]').filter({ hasText: why });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('could not delete your account');
  // the dialog stays open to try again
  await expect(page.getByRole('button', { name: 'delete my account' })).toBeEnabled();

  // a hovered toast holds still. the open dialog's overlay takes the pointer, so the hover
  // is sent to the toast itself
  await toast.dispatchEvent('mouseover');
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 812 });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
        .toBe(colorScheme === 'dark');
      await expect(toast).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`${shot}-${width}-${colorScheme}.png`) });
    }
  }
}

/** a token doc in the shape pairing writes, named by the hash of the token an agent holds. */
async function seedAgentToken(siteId: string, createdBy: string): Promise<{ token: string; hash: string }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await getAdminDb().collection('agent_refresh_tokens').doc(hash).set({
    siteId,
    machineId: MACHINE_ID,
    version: '4.2.8',
    createdBy,
    createdAt: FieldValue.serverTimestamp(),
    lastUsed: FieldValue.serverTimestamp(),
    agentUid: `agent_${siteId}_${MACHINE_ID}`.replace(/[^a-zA-Z0-9_]/g, '_'),
  });
  return { token, hash };
}

async function refreshStatus(request: APIRequestContext, refreshToken: string): Promise<number> {
  const res = await request.post('/api/agent/auth/refresh', { data: { refreshToken, machineId: MACHINE_ID } });
  return res.status();
}

async function passwordIdToken(request: APIRequestContext, email: string, password: string): Promise<string> {
  const res = await request.post(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`,
    { data: { email, password, returnSecureToken: true } },
  );
  expect(res.status(), 'password sign-in on the auth emulator').toBe(200);
  return ((await res.json()) as { idToken: string }).idToken;
}

/** what a site keeps beside its machines, some of it outside the site doc. returns the paths. */
async function seedSiteRecords(siteId: string): Promise<string[]> {
  const db = getAdminDb();
  const paths = [
    `sites/${siteId}/webhooks/e2e-webhook`,
    `sites/${siteId}/webhook_secrets/e2e-webhook`,
    `sites/${siteId}/settings/fleet`,
    `config/${siteId}`,
    `config/${siteId}/machines/${MACHINE_ID}`,
    `fleet_sessions/e2e-selfdelete-${siteId}`,
    `chats/e2e-selfdelete-chat-${siteId}`,
    `chats/e2e-selfdelete-chat-${siteId}/stream/current`,
    `chat_conversations/e2e-selfdelete-conv-${siteId}`,
    `chat_conversations/e2e-selfdelete-conv-${siteId}/chat_messages/e2e-selfdelete-msg`,
    `cortex-followups/e2e-selfdelete-followup-${siteId}`,
    `chat_shares/e2e-selfdelete-share-${siteId}`,
    `webhook_deliveries/e2e-selfdelete-${siteId}__e2e-webhook`,
  ];
  await Promise.all(paths.map((path) => db.doc(path).set({ siteId, machineId: MACHINE_ID })));
  return paths;
}

/** the paths of `paths` whose document exists. */
async function existing(paths: string[]): Promise<string[]> {
  const snaps = await Promise.all(paths.map((path) => getAdminDb().doc(path).get()));
  return paths.filter((_, i) => snaps[i].exists);
}

/** ask for the delete the way the dashboard does, with a fresh password sign-in. */
async function requestAccountDelete(
  request: APIRequestContext,
  email: string,
  password: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const idToken = await passwordIdToken(request, email, password);
  const res = await request.delete('/api/users/me', {
    headers: { Authorization: `Bearer ${idToken}`, 'Idempotency-Key': crypto.randomUUID() },
  });
  return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
}

async function deleteAccount(request: APIRequestContext, email: string, password: string): Promise<Record<string, unknown>> {
  const { status, body } = await requestAccountDelete(request, email, password);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

test('deleting your account removes the site you own alone and keeps the one you belong to, without you', async ({ request }) => {
  const db = getAdminDb();
  const tokens = db.collection('agent_refresh_tokens');
  const user = dedicatedUser('member', `selfdelete-${RUN}`);
  user.sites = [MEMBER_SITE, OWN_SITE];
  user.siteRoles = { [MEMBER_SITE]: 'admin', [OWN_SITE]: 'owner' };
  await seedSite({ id: MEMBER_SITE, name: 'e2e self-delete member site', owner: 'e2e-selfdelete-owner' });
  await seedSite({ id: OWN_SITE, name: 'e2e self-delete own site', owner: user.uid });
  await seedDedicatedUser(user);
  const kept = await seedAgentToken(MEMBER_SITE, user.uid);
  const gone = await seedAgentToken(OWN_SITE, user.uid);
  const ownPaths = [`sites/${OWN_SITE}`, `sites/${OWN_SITE}/members/${user.uid}`, ...(await seedSiteRecords(OWN_SITE))];
  const memberPaths = [
    `sites/${MEMBER_SITE}`,
    `sites/${MEMBER_SITE}/members/e2e-selfdelete-owner`,
    ...(await seedSiteRecords(MEMBER_SITE)),
  ];
  const myMemberRow = `sites/${MEMBER_SITE}/members/${user.uid}`;
  // the person's own chat api conversation and follow-up on the site they only belong to
  const myChatPaths = [
    `chat_conversations/e2e-selfdelete-myconv-${RUN}`,
    `chat_conversations/e2e-selfdelete-myconv-${RUN}/chat_messages/e2e-selfdelete-msg`,
    `cortex-followups/e2e-selfdelete-myfollowup-${RUN}`,
  ];
  await db.doc(myChatPaths[0]).set({ siteId: MEMBER_SITE, ownerUid: user.uid });
  await db.doc(myChatPaths[1]).set({ role: 'user', content: 'restart the wall' });
  await db.doc(myChatPaths[2]).set({ siteId: MEMBER_SITE, userId: user.uid, status: 'scheduled' });
  const move = await seedSwitchingMove(OWN_SITE, user.uid);

  try {
    const all = [...ownPaths, ...memberPaths, myMemberRow, ...myChatPaths, `users/${user.uid}`];
    expect(await existing(all), 'seeded').toEqual(all);

    const refused = await requestAccountDelete(request, user.email, user.password);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({ code: 'move_switching', siteId: OWN_SITE });
    expect(await existing(all), 'after the refusal').toEqual(all);
    await move.delete();

    const result = await deleteAccount(request, user.email, user.password);
    expect(result.deletedCounts).toMatchObject({ sites: 1, agentRefreshTokens: 1 });

    expect(await existing(ownPaths), 'what is left of the site they owned alone').toEqual([]);
    expect(await existing(memberPaths), 'the site they belong to').toEqual(memberPaths);
    expect(await existing([myMemberRow]), 'their member row on the site they belong to').toEqual([]);
    expect(await existing(myChatPaths), 'their own conversation and follow-up there').toEqual([]);

    expect((await tokens.doc(kept.hash).get()).exists, "the token on the site they don't own").toBe(true);
    expect((await tokens.doc(gone.hash).get()).exists, 'the token on the site the deletion took').toBe(false);
    expect([401, 403], "the kept token's refresh gets past the lookup").not.toContain(await refreshStatus(request, kept.token));
    expect(await refreshStatus(request, gone.token), "the deleted token's refresh").toBe(401);
  } finally {
    await Promise.allSettled([
      tokens.doc(kept.hash).delete(),
      tokens.doc(gone.hash).delete(),
      move.delete(),
      db.recursiveDelete(db.collection('sites').doc(MEMBER_SITE)),
      db.recursiveDelete(db.collection('sites').doc(OWN_SITE)),
      db.recursiveDelete(db.collection('config').doc(MEMBER_SITE)),
      db.recursiveDelete(db.collection('config').doc(OWN_SITE)),
      ...[MEMBER_SITE, OWN_SITE].flatMap((site) => [
        db.doc(`fleet_sessions/e2e-selfdelete-${site}`).delete(),
        db.recursiveDelete(db.doc(`chats/e2e-selfdelete-chat-${site}`)),
        db.recursiveDelete(db.doc(`chat_conversations/e2e-selfdelete-conv-${site}`)),
        db.doc(`cortex-followups/e2e-selfdelete-followup-${site}`).delete(),
        db.doc(`chat_shares/e2e-selfdelete-share-${site}`).delete(),
        db.doc(`webhook_deliveries/e2e-selfdelete-${site}__e2e-webhook`).delete(),
      ]),
      db.recursiveDelete(db.doc(myChatPaths[0])),
      db.doc(myChatPaths[2]).delete(),
      db.collection('site_ids').doc(OWN_SITE).delete(),
      db.collection('deleted_sites').doc(OWN_SITE).delete(),
      db.recursiveDelete(db.collection('users').doc(user.uid)),
      getAdminAuth().deleteUser(user.uid),
    ]);
  }
});

test('deleting your account takes down the share links you made', async ({ request }) => {
  const db = getAdminDb();
  const user = dedicatedUser('member', `selfdelete-share-${RUN}`);
  user.sites = [];
  await seedDedicatedUser(user);
  // `shr_` + 18 random bytes, the shape the public page accepts
  const token = await seedChatShare({
    token: `shr_${crypto.randomBytes(18).toString('base64url')}`,
    chatId: `e2e-selfdelete-chat-${RUN}`,
    createdBy: user.uid,
  });

  try {
    expect((await request.get(`/share/${token}`)).status(), 'the link before the delete').toBe(200);

    const result = await deleteAccount(request, user.email, user.password);

    expect((await request.get(`/share/${token}`)).status(), 'the link after the delete').toBe(404);
    expect(result.deletedCounts).toMatchObject({ chatShares: 1 });
  } finally {
    await Promise.allSettled([
      db.collection('chat_shares').doc(token).delete(),
      db.recursiveDelete(db.collection('users').doc(user.uid)),
      getAdminAuth().deleteUser(user.uid),
    ]);
  }
});

test('a refused delete names the sites whose ownership has to move first', async ({ page }) => {
  const db = getAdminDb();
  const site = `e2e-selfdelete-shared-${RUN}`;
  const owner = dedicatedUser('member', `selfdelete-shared-${RUN}`);
  owner.sites = [site];
  owner.siteRoles = { [site]: 'owner' };
  const member = dedicatedUser('member', `selfdelete-sharedmember-${RUN}`);
  member.sites = [site];
  member.siteRoles = { [site]: 'member' };
  await seedSite({ id: site, name: 'e2e shared venue', owner: owner.uid });
  await seedDedicatedUser(owner);
  await seedDedicatedUser(member);

  try {
    await expectRefusalInTheDialog(page, owner, ACCOUNT_DELETE_SHARED(['e2e shared venue']), 'account-delete-shared');
    expect(await existing([`users/${owner.uid}`, `sites/${site}`]), 'after the refusal').toHaveLength(2);
  } finally {
    await Promise.allSettled([
      db.recursiveDelete(db.collection('sites').doc(site)),
      db.recursiveDelete(db.collection('users').doc(owner.uid)),
      db.recursiveDelete(db.collection('users').doc(member.uid)),
      getAdminAuth().deleteUser(owner.uid),
      getAdminAuth().deleteUser(member.uid),
    ]);
  }
});

test('a refused delete names the site a machine is moving into, and how to end the move', async ({ page }) => {
  const db = getAdminDb();
  const site = `e2e-selfdelete-moving-${RUN}`;
  const user = dedicatedUser('member', `selfdelete-moving-${RUN}`);
  user.sites = [site];
  user.siteRoles = { [site]: 'owner' };
  await seedSite({ id: site, name: 'e2e moving venue', owner: user.uid });
  await seedDedicatedUser(user);
  const move = await seedSwitchingMove(site, user.uid);

  try {
    await expectRefusalInTheDialog(page, user, ACCOUNT_DELETE_MOVING('into', 'e2e moving venue'), 'account-delete-moving');
    expect(await existing([`users/${user.uid}`, `sites/${site}`]), 'after the refusal').toHaveLength(2);
  } finally {
    await Promise.allSettled([
      move.delete(),
      db.recursiveDelete(db.collection('sites').doc(site)),
      db.recursiveDelete(db.collection('users').doc(user.uid)),
      getAdminAuth().deleteUser(user.uid),
    ]);
  }
});
