/**
 * Account — deleting your own account (`DELETE /api/users/me`), its agent tokens.
 *
 * A machine someone paired on a site they don't own belongs to that site, so its token
 * keeps working after they delete their account: a fielded agent refused a refresh
 * unpairs. The tokens of a site the deletion takes with it go.
 *
 * The delete is live, so the sites and the user are the spec's own, never site-A, whose
 * token list admin/tokens.spec.ts reads. No refresh is sent: past the token lookup the
 * route mints through Google's real endpoint, which the rig cannot reach.
 */

import crypto from 'crypto';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { FieldValue } from 'firebase-admin/firestore';
import { AUTH_EMULATOR_URL, getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import { seedSite } from '../../helpers/seed';

test.use({ storageState: { cookies: [], origins: [] } });

const RUN = Date.now().toString();
const MEMBER_SITE = `e2e-selfdelete-member-${RUN}`;
const OWN_SITE = `e2e-selfdelete-own-${RUN}`;
const MACHINE_ID = 'e2e-selfdelete-machine';

/** a token doc in the shape pairing writes; only its hash names it. */
async function seedAgentToken(siteId: string, createdBy: string): Promise<string> {
  const hash = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
  await getAdminDb().collection('agent_refresh_tokens').doc(hash).set({
    siteId,
    machineId: MACHINE_ID,
    version: '4.2.8',
    createdBy,
    createdAt: FieldValue.serverTimestamp(),
    lastUsed: FieldValue.serverTimestamp(),
    agentUid: `agent_${siteId}_${MACHINE_ID}`.replace(/[^a-zA-Z0-9_]/g, '_'),
  });
  return hash;
}

async function passwordIdToken(request: APIRequestContext, email: string, password: string): Promise<string> {
  const res = await request.post(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`,
    { data: { email, password, returnSecureToken: true } },
  );
  expect(res.status(), 'password sign-in on the auth emulator').toBe(200);
  return ((await res.json()) as { idToken: string }).idToken;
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
    const idToken = await passwordIdToken(request, user.email, user.password);
    const res = await request.delete('/api/users/me', {
      headers: { Authorization: `Bearer ${idToken}`, 'Idempotency-Key': crypto.randomUUID() },
    });
    const body = await res.text();
    expect(res.status(), body).toBe(200);
    expect(JSON.parse(body).deletedCounts).toMatchObject({ sites: 1, agentRefreshTokens: 1 });

    expect((await tokens.doc(kept).get()).exists, "the token on the site they don't own").toBe(true);
    expect((await tokens.doc(gone).get()).exists, 'the token on the site the deletion took').toBe(false);
  } finally {
    await Promise.allSettled([
      tokens.doc(kept).delete(),
      tokens.doc(gone).delete(),
      db.recursiveDelete(db.collection('sites').doc(MEMBER_SITE)),
      db.recursiveDelete(db.collection('sites').doc(OWN_SITE)),
      db.collection('site_ids').doc(OWN_SITE).delete(),
      db.recursiveDelete(db.collection('users').doc(user.uid)),
      getAdminAuth().deleteUser(user.uid),
    ]);
  }
});
