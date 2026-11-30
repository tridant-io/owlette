/**
 * the agent's own writes to its machine doc, sent the way its rest client sends
 * them (agent/src/firestore_rest_client.py) to the firestore emulator, which runs
 * the repo's firestore.rules: a PATCH with an update mask for metrics, and a
 * `:commit` update with a server timestamp for presence. both are upserts, and an
 * agent writes only to a machine doc the site already has: the server makes it when
 * it hands the machine its credentials.
 */
import crypto from 'crypto';
import { test, expect } from '../../helpers/test';
import { mintApiKey, revokeApiKey, authHeaders, type MintedApiKey } from '../../helpers/apiKey';
import { agentHeartbeat, agentIdToken, EMULATOR_DOCUMENTS } from '../../helpers/agentToken';
import { FIRESTORE_EMULATOR_URL, getAdminDb } from '../../helpers/emulator';
import { seedMachine, seedMemberRow, releaseFixtureSite } from '../../helpers/seed';

const SUFFIX = crypto.randomBytes(4).toString('hex');
const SITE_ID = `e2e-agent-doc-${SUFFIX}`;
const MACHINE_ID = `mach-${SUFFIX}`;
const LEAVER_ID = `mach-leaver-${SUFFIX}`;

const machinePath = (machineId: string) => `sites/${SITE_ID}/machines/${machineId}`;
const machineDoc = (machineId: string) => getAdminDb().doc(machinePath(machineId)).get();

let key: MintedApiKey;

/** the presence write: a merge set with a server timestamp, sent through `:commit`. */
async function commitPresence(machineId: string): Promise<number> {
  const res = await fetch(`${FIRESTORE_EMULATOR_URL}/v1/${EMULATOR_DOCUMENTS}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await agentIdToken(SITE_ID, machineId)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [
        {
          update: { name: `${EMULATOR_DOCUMENTS}/${machinePath(machineId)}`, fields: { online: { booleanValue: true } } },
          updateMask: { fieldPaths: ['online', 'lastHeartbeat'] },
          updateTransforms: [{ fieldPath: 'lastHeartbeat', setToServerValue: 'REQUEST_TIME' }],
        },
      ],
    }),
  });
  return res.status;
}

test.beforeAll(async () => {
  await getAdminDb()
    .collection('sites')
    .doc(SITE_ID)
    .set({ name: SITE_ID, owner: 'admin-uid', timezone: 'UTC', createdAt: new Date() });
  await seedMemberRow(SITE_ID, 'admin-uid', 'owner');
  await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
  await seedMachine(SITE_ID, LEAVER_ID, { monitorCount: 0 });

  key = await mintApiKey({
    ownerUid: 'admin-uid',
    name: `e2e-agent-doc-${SUFFIX}`,
    scopes: [{ resource: 'machine', id: '*', permissions: ['read', 'write'] }],
  });
});

test.afterAll(async () => {
  if (key) await revokeApiKey(key);
  for (const machineId of [MACHINE_ID, LEAVER_ID]) await getAdminDb().doc(machinePath(machineId)).delete();
  await releaseFixtureSite(SITE_ID);
});

test('the agent writes only to a machine doc the site already has', async ({
  request,
}) => {
  expect(await agentHeartbeat(SITE_ID, MACHINE_ID)).toBe(200);
  expect(await commitPresence(MACHINE_ID)).toBe(200);
  expect((await machineDoc(MACHINE_ID)).data()).toMatchObject({ online: true, machineId: MACHINE_ID });

  const removed = await request.delete(`/api/sites/${SITE_ID}/machines/${MACHINE_ID}`, {
    headers: authHeaders(key),
  });
  expect(removed.status()).toBe(200);
  expect((await machineDoc(MACHINE_ID)).exists).toBe(false);

  // the site has no doc for the machine now: the same writes make none
  expect(await agentHeartbeat(SITE_ID, MACHINE_ID)).toBe(403);
  expect(await commitPresence(MACHINE_ID)).toBe(403);
  expect((await machineDoc(MACHINE_ID)).exists).toBe(false);
});

test('the agent deletes its own machine doc, as leaving the site does', async () => {
  const res = await fetch(`${FIRESTORE_EMULATOR_URL}/v1/${EMULATOR_DOCUMENTS}/${machinePath(LEAVER_ID)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${await agentIdToken(SITE_ID, LEAVER_ID)}` },
  });

  expect(res.status).toBe(200);
  expect((await machineDoc(LEAVER_ID)).exists).toBe(false);
});
