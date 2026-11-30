/**
 * @jest-environment node
 *
 * `sites/{siteId}/machines/{machineId}`: the server makes the doc when it hands a
 * machine its credentials (the device-code poll, a move's confirm), and the
 * agent's token only updates or deletes it. every agent write there is an upsert
 * (a merge set or an update mask), which on a missing doc is a create.
 */

import { assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import type { Firestore } from 'firebase/firestore';
import { asAgent, cleanupRulesHarness, clearFirestoreData, initRulesHarness, seedAsAdmin } from './harness';

const SITE = 'site-A';
const MACHINE = 'machine-X';

const heartbeat = { online: true, lastHeartbeat: 1, machineId: MACHINE, siteId: SITE };

function machine(db: Firestore) {
  return doc(db, 'sites', SITE, 'machines', MACHINE);
}

async function seedMachine() {
  await seedAsAdmin(async (db) => {
    await setDoc(machine(db), { pairedAt: 1 });
  });
}

async function machineExists(): Promise<boolean> {
  let exists = false;
  await seedAsAdmin(async (db) => {
    exists = (await getDoc(machine(db))).exists();
  });
  return exists;
}

beforeAll(async () => {
  await initRulesHarness();
});

afterAll(async () => {
  await cleanupRulesHarness();
});

beforeEach(async () => {
  await clearFirestoreData();
});

describe('an agent on its own machine doc', () => {
  const agent = () => asAgent(SITE, MACHINE);

  test('writes its heartbeat to the doc the site has', async () => {
    await seedMachine();

    await assertSucceeds(setDoc(machine(agent()), heartbeat, { merge: true }));
    await assertSucceeds(updateDoc(machine(agent()), { 'metrics.cpu': 12 }));
  });

  test('makes no doc the site does not have', async () => {
    await assertFails(setDoc(machine(agent()), heartbeat, { merge: true }));
    await assertFails(setDoc(machine(agent()), heartbeat));

    expect(await machineExists()).toBe(false);
  });

  test('deletes the doc, as leaving the site does', async () => {
    await seedMachine();

    await assertSucceeds(deleteDoc(machine(agent())));

    expect(await machineExists()).toBe(false);
  });

  test('still reads it', async () => {
    await seedMachine();

    await assertSucceeds(getDoc(machine(agent())));
  });
});
