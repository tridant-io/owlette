/**
 * Account — deleting your own account (`DELETE /api/users/me`): its agent tokens, and the
 * hoot share links it made, whose public page answers 404 afterwards.
 *
 * A machine someone paired on a site they don't own belongs to that site, so its token
 * keeps working after they delete their account: a fielded agent refused a refresh
 * unpairs. The tokens of a site the deletion takes with it go.
 *
 * The delete is live, so the sites and the user are the spec's own, never site-A, whose
 * token list admin/tokens.spec.ts reads. After it, each token is refreshed the way a
 * pre-rotation agent does (no version header, so nothing rotates): a token that is gone
 * answers 401, the answer an agent unpairs on. Past the lookup the route mints through
 * Google's real endpoint, which the rig cannot reach, so a kept token fails there instead.
 */

import crypto from 'crypto';
import { test, expect, type APIRequestContext } from '../../helpers/test';
import { FieldValue } from 'firebase-admin/firestore';
import { AUTH_EMULATOR_URL, getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedChatShare, seedDedicatedUser } from '../../helpers/coverageSeed';
import { seedSite } from '../../helpers/seed';

test.use({ storageState: { cookies: [], origins: [] } });

const RUN = Date.now().toString();
const MEMBER_SITE = `e2e-selfdelete-member-${RUN}`;
const OWN_SITE = `e2e-selfdelete-own-${RUN}`;
const MACHINE_ID = 'e2e-selfdelete-machine';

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

/** delete the account the way the dashboard does, with a fresh password sign-in. */
async function deleteAccount(request: APIRequestContext, email: string, password: string): Promise<Record<string, unknown>> {
  const idToken = await passwordIdToken(request, email, password);
  const res = await request.delete('/api/users/me', {
    headers: { Authorization: `Bearer ${idToken}`, 'Idempotency-Key': crypto.randomUUID() },
  });
  const body = await res.text();
  expect(res.status(), body).toBe(200);
  return JSON.parse(body) as Record<string, unknown>;
}

test("deleting your account keeps the machines you paired on a site you don't own", async ({ request }) => {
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

  try {
    const result = await deleteAccount(request, user.email, user.password);
    expect(result.deletedCounts).toMatchObject({ sites: 1, agentRefreshTokens: 1 });

    expect((await tokens.doc(kept.hash).get()).exists, "the token on the site they don't own").toBe(true);
    expect((await tokens.doc(gone.hash).get()).exists, 'the token on the site the deletion took').toBe(false);
    expect([401, 403], "the kept token's refresh gets past the lookup").not.toContain(await refreshStatus(request, kept.token));
    expect(await refreshStatus(request, gone.token), "the deleted token's refresh").toBe(401);
  } finally {
    await Promise.allSettled([
      tokens.doc(kept.hash).delete(),
      tokens.doc(gone.hash).delete(),
      db.recursiveDelete(db.collection('sites').doc(MEMBER_SITE)),
      db.recursiveDelete(db.collection('sites').doc(OWN_SITE)),
      db.collection('site_ids').doc(OWN_SITE).delete(),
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
