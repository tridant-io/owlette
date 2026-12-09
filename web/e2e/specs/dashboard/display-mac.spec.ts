/**
 * machine card — a mac's displays.
 *
 * from agent 4.2.16 a mac and a linux machine write the display profile a
 * windows machine writes, in the same shape (agent display_profile.py), so
 * their cards list their displays. only a windows agent stores, restores and
 * tests a layout, so the panel shows a mac its displays and none of those
 * controls.
 */

import { test, expect } from '../../helpers/test';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from '../../helpers/emulator';
import { roleState } from '../../helpers/roles';
import { TEST_SITES, TEST_USERS, seedMachine } from '../../helpers/seed';

const SITE_ID = TEST_SITES[0].id;
const MACHINE_ID = 'e2e-display-mac-machine';

// one retina panel as display_macos.profile_monitors writes it: pixels, no edid
const PROFILE = {
  schemaVersion: 1,
  signatureHash: 'e2e-mac',
  capturedAt: Math.floor(Date.now() / 1000),
  mosaicActive: false,
  enumerationFailed: false,
  monitors: [
    {
      id: '37D8832A-2D66-02CA-B9F7-8F30A301B230',
      edidHash: 'd4c9d89137df28a2',
      manufacturerId: '',
      productCode: '',
      serialNumber: '',
      friendlyName: 'Built-in Display',
      position: { x: 0, y: 0 },
      resolution: { width: 3420, height: 2214 },
      refreshHz: 60,
      rotation: 0,
      scalePct: 200,
      primary: true,
      connectionType: 'internal',
      builtin: true,
      adapterLuid: '',
      targetId: 0,
    },
  ],
};

const adminDoc = () => getAdminDb().collection('users').doc(TEST_USERS.admin.uid);
const machineDoc = () => getAdminDb().collection('sites').doc(SITE_ID).collection('machines').doc(MACHINE_ID);

let displaysExpandedBefore: unknown;

test.use(roleState('admin'));

test.beforeAll(async () => {
  await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
  await machineDoc().set({ osFamily: 'macos', osVersion: 'macOS 26.6' }, { merge: true });
  await machineDoc().collection('hardware').doc('display').set(PROFILE);
  displaysExpandedBefore = (await adminDoc().get()).data()?.preferences?.displaysExpanded;
  await adminDoc().set({ preferences: { displaysExpanded: true } }, { merge: true });
});

test.afterAll(async () => {
  // unset reads as open (AuthContext), so an unset preference goes back to unset
  await adminDoc().set(
    { preferences: { displaysExpanded: displaysExpandedBefore ?? FieldValue.delete() } },
    { merge: true },
  );
  await machineDoc().collection('hardware').doc('display').delete();
  await machineDoc().delete();
});

test("a mac's card lists its displays, and its panel shows them without the layout controls", async ({ page }) => {
  await page.goto('/dashboard');
  const card = page.getByTestId('machine-card').filter({ hasText: MACHINE_ID });
  await expect(card.getByText('Built-in Display')).toBeVisible();
  await expect(card).not.toContainText('no display data reported');

  await card.getByRole('button', { name: `open display layout for ${MACHINE_ID}` }).click();
  const panel = page.getByTestId('display-layout-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Built-in Display').first()).toBeVisible();
  // store, restore, test, edit and auto-restore are a windows agent's
  for (const id of [
    'display-store-button',
    'display-recall-button',
    'display-test-apply-button',
    'display-edit-button',
    'display-auto-restore-toggle',
  ]) {
    await expect(panel.getByTestId(id)).toHaveCount(0);
  }
  await expect(panel.getByText('stored', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('events', { exact: true })).toBeVisible();
  await test.info().attach("a mac's display panel", { body: await page.screenshot(), contentType: 'image/png' });
});
