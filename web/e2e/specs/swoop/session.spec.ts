/**
 * swoop — the session api, the viewer page's gates and the media path, against
 * the emulators.
 *
 * what this can and cannot prove: the emulator has no streamer, so a minted
 * session left alone never gets a host and the page stays at "connecting".
 * most of this file stops at that line — who may start a session, what a
 * second factor buys, what the record says, how it ends, and how two viewers
 * share a machine. the specs under "through a host" go past it with the fake
 * host in `e2e/helpers/swoopHost.ts`: a real webrtc peer in a second page that
 * plays the signal room and the streamer, so signalling, the host's admission
 * and its check of the viewer jwt, the mac on its answer and a decoded h.264
 * picture are all real. capture, the machine's encoder, input and the rate
 * governor are not, and are proven on real machines.
 *
 * `storageState` is emptied and each test signs in itself: the fixture users
 * carry no second factor, and control needs one. a second factor passed at
 * sign-in under five minutes ago is itself the step-up, so the specs about the
 * step-up date the sign-in's back (`ageSignInCeremony`), and one spec keeps it
 * fresh.
 */

import crypto from 'crypto';
import { test, expect, devices, type Locator, type Page } from '../../helpers/test';
import type { WriteBatch } from 'firebase-admin/firestore';
import { authenticator } from 'otplib';
import { getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { dedicatedUser, seedDedicatedUser } from '../../helpers/coverageSeed';
import {
  grantMembership,
  heartbeatOnlineMachines,
  seedMachine,
  seedSite,
  seedUser,
  type TestUser,
} from '../../helpers/seed';
import { ageSignInCeremony } from '../../helpers/signInCeremony';
import { unspentTotp } from '../../helpers/totp';
import { mintApiKey, revokeApiKey } from '../../helpers/apiKey';
import {
  FakeSwoopHost,
  HOST_COLOUR,
  installFrameRecordPlayer,
  presentedPicture,
  type FrameRecordWindow,
} from '../../helpers/swoopHost';
import { WEBAUTHN_BASE_URL, addVirtualAuthenticator } from '../../helpers/webauthn';

authenticator.options = { step: 30, window: 1 };
test.use({ storageState: { cookies: [], origins: [] } });
// a step-up right after a sign-in waits for the next totp period: up to 31 s.
test.setTimeout(120_000);

const SUFFIX = crypto.randomBytes(4).toString('hex');
const SITE_ID = `site-swoop-${SUFFIX}`;
const MACHINE_ID = `mach-swoop-${SUFFIX}`;
const EXCLUDED_ID = `mach-excluded-${SUFFIX}`;
const OFFLINE_ID = `mach-offline-${SUFFIX}`;
const RETURNING_ID = `mach-returning-${SUFFIX}`;
const RELOAD_ID = `mach-reload-${SUFFIX}`;
const CODEC_ID = `mach-codec-${SUFFIX}`;
const FRESH_ID = `mach-fresh-${SUFFIX}`;
const LIVE_ID = `mach-live-${SUFFIX}`;
const FIRST_PICTURE_ID = `mach-first-picture-${SUFFIX}`;
const AWAY_ID = `mach-away-${SUFFIX}`;
const LIMITS_ID = `mach-limits-${SUFFIX}`;
const KILLED_ID = `mach-killed-${SUFFIX}`;
const CURSOR_ID = `mach-cursor-${SUFFIX}`;
const FIT_ID = `mach-fit-${SUFFIX}`;
const KEY_ROW_ID = `mach-key-row-${SUFFIX}`;
const PHONE_ID = `mach-phone-${SUFFIX}`;
const SHARED_ID = `mach-shared-${SUFFIX}`;
const MODE_CONTROL_ID = `mach-mode-control-${SUFFIX}`;
const MODE_VIEW_ID = `mach-mode-view-${SUFFIX}`;
const MODE_NONE_ID = `mach-mode-none-${SUFFIX}`;
const REVOKED_ID = `mach-revoked-${SUFFIX}`;
const DEMOTED_ID = `mach-demoted-${SUFFIX}`;
const LEFT_ID = `mach-left-${SUFFIX}`;
const APP_UA = `${devices['Desktop Chrome'].userAgent} owlette-swoop-viewer/0.0.0`;
/** a real png, so the drawn pointer is an image the page lays out. */
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SESSIONS = `/api/sites/${SITE_ID}/machines/${MACHINE_ID}/swoop/sessions`;
const KILL = `/api/sites/${SITE_ID}/machines/${MACHINE_ID}/swoop/kill`;

/** a browser dtls fingerprint, in the canonical shape the api checks. */
const fingerprint = (seed: number): string =>
  `sha-256 ${Array.from({ length: 32 }, (_, i) => ((seed * 31 + i * 7) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':')}`;

const CLIENT_CAPS = { codecs: ['h264'], hardware: [], playoutDelay: true, webCodecsHevc: false };

let operator: TestUser;
let operatorSecret = '';
let watcher: TestUser;
// an operator of its own, so its sign-in never spends a code another spec's just did.
let pointerOperator: TestUser;
let pointerOperatorSecret = '';
let fitOperator: TestUser;
let fitOperatorSecret = '';
let keyRowOperator: TestUser;
let keyRowOperatorSecret = '';
let phoneOperator: TestUser;
let phoneOperatorSecret = '';
let sharedOperator: TestUser;
let sharedOperatorSecret = '';
let modeOperator: TestUser;
let modeOperatorSecret = '';
let heldAdmin: TestUser;
let heldAdminSecret = '';
let offMember: TestUser;
let revokingOperator: TestUser;
let revokingOperatorSecret = '';
let leavingOperator: TestUser;
let leavingOperatorSecret = '';
let demotingOperator: TestUser;
let demotingOperatorSecret = '';
// an admin until the demotion spec makes them a member
let demotable: TestUser;
let demotableSecret = '';
// a member of the site only until the revocation spec removes them
let removable: TestUser;

/** a member of site-A with an authenticator; its firestore writes wait on `batch` */
async function seedTotpUser(suffix: string, batch: WriteBatch): Promise<{ user: TestUser; secret: string }> {
  const user = dedicatedUser('member', suffix);
  await seedUser(user, batch);
  const secret = authenticator.generateSecret();
  batch.set(
    getAdminDb().collection('users').doc(user.uid),
    {
      mfaEnrolled: true,
      requiresMfaSetup: false,
      mfaSecret: secret,
      mfaFactors: { totp: true, passkeys: 0 },
      backupCodes: [crypto.createHash('sha256').update('ABCDEF12').digest('hex')],
    },
    { merge: true },
  );
  return { user, secret };
}

/** the page's own refusal line, not next's route announcer. */
const alertLine = (page: Page) => page.locator('p[role="alert"]');

/**
 * signs in. a totp sign-in is dated ten minutes back unless `fresh`, so the
 * step-up still asks. it lands on the dashboard, or on `redirect`; `inApp` is
 * owlette swoop's sign-in page.
 */
async function signIn(
  page: Page,
  user: TestUser,
  secret?: string,
  { fresh = false, inApp = false, redirect }: { fresh?: boolean; inApp?: boolean; redirect?: string } = {},
): Promise<void> {
  await page.goto(redirect ? `/login?redirect=${encodeURIComponent(redirect)}` : '/login');
  // inside owlette swoop the email form waits behind its link
  if (inApp) await page.getByRole('button', { name: 'or use your email and password' }).click();
  await page.getByLabel(/email/i).fill(user.email);
  await page.getByLabel(/password/i).first().fill(user.password);
  await page.getByRole('button', { name: /sign in with email/i }).click();
  if (secret) {
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await page.getByPlaceholder('000000').fill(await unspentTotp(page, secret));
    await page.getByRole('button', { name: /^verify$/i }).click();
  }
  await expect(page).toHaveURL(redirect ? (url) => url.pathname === redirect : /\/dashboard/, { timeout: 20_000 });
  if (secret && !fresh) await ageSignInCeremony(page);
}

async function swoopSettings(patch: Record<string, unknown>): Promise<void> {
  await getAdminDb().doc(`sites/${SITE_ID}/settings/swoop`).set(patch, { merge: true });
}

interface ApiReply {
  status: number;
  body: Record<string, unknown>;
}

/**
 * an api call made from inside the page: same origin, same cookies, the same
 * fetch the app itself makes. a playwright request context on a second
 * browser context answered "no valid session" where the page's own fetch
 * did not, so the page's is the one used.
 */
async function apiCall(
  page: Page,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiReply> {
  return page.evaluate(
    async ([m, p, b, h]) => {
      const res = await fetch(p as string, {
        method: m as string,
        headers: { 'Content-Type': 'application/json', ...(h as Record<string, string>) },
        body: b === undefined ? undefined : JSON.stringify(b),
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
      return { status: res.status, body: parsed };
    },
    [method, path, body, headers] as const,
  );
}

async function readSession(page: Page, sid: string, machineId = MACHINE_ID): Promise<Record<string, unknown>> {
  const res = await apiCall(page, 'GET', `/api/sites/${SITE_ID}/machines/${machineId}/swoop/sessions/${sid}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as Record<string, unknown>;
}

/** every swoop api answer the page received, for the failure message. */
function recordSwoopResponses(page: Page): string[] {
  const seen: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/swoop/')) seen.push(`${r.request().method()} ${r.url().split('/api')[1]} ${r.status()}`);
  });
  return seen;
}

test.beforeEach(() => heartbeatOnlineMachines(SITE_ID));

test.beforeAll(async () => {
  await seedSite({ id: SITE_ID, name: `Swoop ${SUFFIX}`, owner: 'someone-else', timezone: 'UTC' });
  await seedMachine(SITE_ID, MACHINE_ID, { displayName: `swoop box ${SUFFIX}` });
  await seedMachine(SITE_ID, EXCLUDED_ID, { displayName: `excluded box ${SUFFIX}` });
  await seedMachine(SITE_ID, OFFLINE_ID, { displayName: `offline box ${SUFFIX}` });
  await getAdminDb().doc(`sites/${SITE_ID}/machines/${OFFLINE_ID}`).set({ online: false }, { merge: true });
  await seedMachine(SITE_ID, RETURNING_ID, { displayName: `returning box ${SUFFIX}` });
  await seedMachine(SITE_ID, RELOAD_ID, { displayName: `reload box ${SUFFIX}` });
  await seedMachine(SITE_ID, CODEC_ID, { displayName: `codec box ${SUFFIX}` });
  await seedMachine(SITE_ID, FRESH_ID, { displayName: `fresh box ${SUFFIX}` });
  await seedMachine(SITE_ID, LIVE_ID, { displayName: `live box ${SUFFIX}` });
  await seedMachine(SITE_ID, FIRST_PICTURE_ID, { displayName: `first picture box ${SUFFIX}` });
  await seedMachine(SITE_ID, AWAY_ID, { displayName: `away box ${SUFFIX}` });
  await seedMachine(SITE_ID, LIMITS_ID, { displayName: `limits box ${SUFFIX}` });
  await seedMachine(SITE_ID, KILLED_ID, { displayName: `killed box ${SUFFIX}` });
  await seedMachine(SITE_ID, CURSOR_ID, { displayName: `cursor box ${SUFFIX}` });
  await seedMachine(SITE_ID, FIT_ID, { displayName: `fit box ${SUFFIX}` });
  await seedMachine(SITE_ID, KEY_ROW_ID, { displayName: `key row box ${SUFFIX}` });
  await seedMachine(SITE_ID, PHONE_ID, { displayName: `phone box ${SUFFIX}` });
  await seedMachine(SITE_ID, SHARED_ID, { displayName: `shared box ${SUFFIX}` });
  await seedMachine(SITE_ID, REVOKED_ID, { displayName: `revoked box ${SUFFIX}` });
  await seedMachine(SITE_ID, DEMOTED_ID, { displayName: `demoted box ${SUFFIX}` });
  await seedMachine(SITE_ID, LEFT_ID, { displayName: `left box ${SUFFIX}` });
  await getAdminDb().doc(`sites/${SITE_ID}/machines/${RETURNING_ID}`).set({ online: false }, { merge: true });
  await swoopSettings({ enabled: true, excludedMachineIds: [EXCLUDED_ID], membersMayWatch: true, indicator: 'banner' });

  // the people go in one commit (helpers/seed.ts put()): by this file's place in a
  // full run, their ~80 writes one by one outlasted the hook's 30 s
  const people = getAdminDb().batch();
  const seeded = await seedTotpUser(`swoop-operator-${SUFFIX}`, people);
  operator = seeded.user;
  operatorSecret = seeded.secret;
  await grantMembership(SITE_ID, operator.uid, 'admin', undefined, people);

  const pointerSeeded = await seedTotpUser(`swoop-pointer-${SUFFIX}`, people);
  pointerOperator = pointerSeeded.user;
  pointerOperatorSecret = pointerSeeded.secret;
  await grantMembership(SITE_ID, pointerOperator.uid, 'admin', undefined, people);

  const fitSeeded = await seedTotpUser(`swoop-fit-${SUFFIX}`, people);
  fitOperator = fitSeeded.user;
  fitOperatorSecret = fitSeeded.secret;
  await grantMembership(SITE_ID, fitOperator.uid, 'admin', undefined, people);

  const keyRowSeeded = await seedTotpUser(`swoop-key-row-${SUFFIX}`, people);
  keyRowOperator = keyRowSeeded.user;
  keyRowOperatorSecret = keyRowSeeded.secret;
  await grantMembership(SITE_ID, keyRowOperator.uid, 'admin', undefined, people);

  const phoneSeeded = await seedTotpUser(`swoop-phone-${SUFFIX}`, people);
  phoneOperator = phoneSeeded.user;
  phoneOperatorSecret = phoneSeeded.secret;
  await grantMembership(SITE_ID, phoneOperator.uid, 'admin', undefined, people);

  const sharedSeeded = await seedTotpUser(`swoop-shared-${SUFFIX}`, people);
  sharedOperator = sharedSeeded.user;
  sharedOperatorSecret = sharedSeeded.secret;
  await grantMembership(SITE_ID, sharedOperator.uid, 'admin', undefined, people);

  const revokingSeeded = await seedTotpUser(`swoop-revoking-${SUFFIX}`, people);
  revokingOperator = revokingSeeded.user;
  revokingOperatorSecret = revokingSeeded.secret;
  await grantMembership(SITE_ID, revokingOperator.uid, 'admin', undefined, people);

  const leavingSeeded = await seedTotpUser(`swoop-leaving-${SUFFIX}`, people);
  leavingOperator = leavingSeeded.user;
  leavingOperatorSecret = leavingSeeded.secret;
  await grantMembership(SITE_ID, leavingOperator.uid, 'admin', undefined, people);

  const demotingSeeded = await seedTotpUser(`swoop-demoting-${SUFFIX}`, people);
  demotingOperator = demotingSeeded.user;
  demotingOperatorSecret = demotingSeeded.secret;
  await grantMembership(SITE_ID, demotingOperator.uid, 'admin', undefined, people);

  const demotableSeeded = await seedTotpUser(`swoop-demotable-${SUFFIX}`, people);
  demotable = demotableSeeded.user;
  demotableSecret = demotableSeeded.secret;
  await grantMembership(SITE_ID, demotable.uid, 'admin', undefined, people);

  // no second factor, as seedUser leaves them
  watcher = dedicatedUser('member', `swoop-watcher-${SUFFIX}`);
  removable = dedicatedUser('member', `swoop-removable-${SUFFIX}`);
  for (const member of [watcher, removable]) {
    await seedUser(member, people);
    await grantMembership(SITE_ID, member.uid, 'member', undefined, people);
  }

  await seedMachine(SITE_ID, MODE_CONTROL_ID, { displayName: `mode control box ${SUFFIX}` });
  await seedMachine(SITE_ID, MODE_VIEW_ID, { displayName: `mode view box ${SUFFIX}` });
  await seedMachine(SITE_ID, MODE_NONE_ID, { displayName: `mode none box ${SUFFIX}` });

  const modeSeeded = await seedTotpUser(`swoop-mode-control-${SUFFIX}`, people);
  modeOperator = modeSeeded.user;
  modeOperatorSecret = modeSeeded.secret;
  await grantMembership(SITE_ID, modeOperator.uid, 'member', { swoop: 'control' }, people);

  const heldSeeded = await seedTotpUser(`swoop-mode-view-${SUFFIX}`, people);
  heldAdmin = heldSeeded.user;
  heldAdminSecret = heldSeeded.secret;
  await grantMembership(SITE_ID, heldAdmin.uid, 'admin', { swoop: 'view' }, people);

  offMember = dedicatedUser('member', `swoop-mode-none-${SUFFIX}`);
  await seedUser(offMember, people);
  await grantMembership(SITE_ID, offMember.uid, 'member', { swoop: 'none' }, people);
  await people.commit();
});

test.describe('the viewer page', () => {
  test('control needs a live second factor: a code opens the session, and the record follows it to its end', async ({
    page,
  }) => {
    await signIn(page, operator, operatorSecret);
    const seen = recordSwoopResponses(page);
    await page.goto(`/swoop/${SITE_ID}/${MACHINE_ID}`);

    // the first mint is refused with step_up_required and the page asks.
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });

    const minted = page.waitForResponse(
      (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST' && r.status() === 201,
      { timeout: 45_000 },
    ).catch(() => null);
    await dialog.getByPlaceholder('6-digit code').fill(await unspentTotp(page, operatorSecret));
    await dialog.getByRole('button', { name: /^confirm$/i }).click();
    const mintResponse = await minted;
    expect(mintResponse, `swoop responses seen: ${seen.join(' | ')}`).not.toBeNull();
    const grant = ((await mintResponse!.json()) as { data: { sid: string; ctl: boolean } }).data;
    expect(grant.ctl).toBe(true);
    await expect(dialog).toBeHidden();

    // no streamer in the emulator: the page waits for the host, and says so.
    await expect(page.getByText(/connecting/i).first()).toBeVisible();

    const record = await readSession(page, grant.sid);
    expect(record.sid).toBe(grant.sid);
    expect(record.state).not.toBe('ended');
    expect((record.viewers as Array<{ uid: string; ctl: boolean }>).map((v) => [v.uid, v.ctl])).toEqual([
      [operator.uid, true],
    ]);

    // the machine was asked through the queued command, the fallback the
    // emulator always takes because no signal worker is configured here.
    const pending = await getAdminDb().doc(`sites/${SITE_ID}/machines/${MACHINE_ID}/commands/pending`).get();
    const queued = Object.values(pending.data() ?? {}) as Array<{ type?: string; sid?: string }>;
    expect(queued.some((cmd) => cmd.type === 'swoop_session_requested' && cmd.sid === grant.sid)).toBe(true);

    // the quality menu is one row per axis with what is chosen; the options
    // sit a level down.
    await page.getByRole('button', { name: 'quality and display' }).click();
    const quality = page.getByRole('menu');
    await expect(quality.getByRole('menuitem')).toHaveText([
      /^bandwidth\s*auto$/,
      /^resolution\s*native$/,
      /^frame rate\s*60 fps$/,
      /^codec\s*auto$/,
      /^size\s*fit$/,
    ]);
    await quality.getByRole('menuitem', { name: /^bandwidth/ }).click();
    await page.getByRole('menuitemradio', { name: '20 mbps' }).click();
    await page.getByRole('button', { name: 'quality and display' }).click();
    await expect(page.getByRole('menuitem', { name: /^bandwidth/ })).toHaveText(/^bandwidth\s*20 mbps$/);
    await page.keyboard.press('Escape');

    // ending it is one click, one DELETE, and the record says so.
    const ended = page.waitForResponse(
      (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: /end session/i }).click();
    expect((await ended).status()).toBe(200);
    const after = await readSession(page, grant.sid);
    expect(after.state).toBe('ended');
    expect(after.endReason).toBe('closed');
    await expect(page.getByRole('button', { name: /reconnect/i })).toBeVisible();
  });

  test('a reload keeps control after the 7-day window, without asking again', async ({ page }) => {
    await signIn(page, operator, operatorSecret);
    const sessions = `/api/sites/${SITE_ID}/machines/${RELOAD_ID}/swoop/sessions`;
    const minted = (r: { url(): string; request(): { method(): string }; status(): number }) =>
      r.url().endsWith(sessions) && r.request().method() === 'POST' && r.status() === 201;
    await page.goto(`/swoop/${SITE_ID}/${RELOAD_ID}`);

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    const first = page.waitForResponse(minted, { timeout: 45_000 });
    await dialog.getByPlaceholder('6-digit code').fill(await unspentTotp(page, operatorSecret));
    await dialog.getByRole('button', { name: /^confirm$/i }).click();
    expect(((await (await first).json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
    await expect(dialog).toBeHidden();

    // the 7 days since the ceremony have passed: only the tab's own
    // continuity can bring control back now.
    const windows = await getAdminDb().collection(`users/${operator.uid}/swoop_step_up`).get();
    const lapsed = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await Promise.all(windows.docs.map((d) => d.ref.set({ openedAt: lapsed, expiresAt: lapsed + 1 }, { merge: true })));

    const again = page.waitForResponse(minted, { timeout: 45_000 });
    await page.reload();
    const response = await again;
    expect((JSON.parse(response.request().postData() ?? '{}') as { continuity?: string }).continuity).toBeTruthy();
    expect(((await response.json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
    await expect(dialog).toBeHidden();
  });

  test('a second factor passed at sign-in moments ago is the step-up for the first machine', async ({ page }) => {
    await signIn(page, operator, operatorSecret, { fresh: true });
    const sessions = `/api/sites/${SITE_ID}/machines/${FRESH_ID}/swoop/sessions`;
    const minted = page.waitForResponse(
      (r) => r.url().endsWith(sessions) && r.request().method() === 'POST',
      { timeout: 45_000 },
    );
    await page.goto(`/swoop/${SITE_ID}/${FRESH_ID}`);

    const response = await minted;
    expect(response.status(), await response.text()).toBe(201);
    expect(response.request().postDataJSON()).not.toHaveProperty('mfaProof');
    expect(((await response.json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
    await expect(page.getByText(/connecting/i).first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // the window rests on the sign-in's own ceremony, and the trail says why it opened
    const rows = await getAdminDb().collection(`sites/${SITE_ID}/audit_log`).where('target.id', '==', FRESH_ID).get();
    const opened = rows.docs.map((d) => d.data()).filter((row) => row.metadata?.event === 'step_up_opened');
    expect(opened.map((row) => [row.actor?.userId, row.metadata?.reason])).toEqual([[operator.uid, 'fresh_sign_in']]);

    await page.getByRole('button', { name: /end session/i }).click();
  });

  test('a member is refused control and watches instead, with no ceremony', async ({ page }) => {
    await signIn(page, watcher);
    const minted = page.waitForResponse(
      (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST' && r.status() === 201,
      { timeout: 45_000 },
    );
    const seen = recordSwoopResponses(page);
    await page.goto(`/swoop/${SITE_ID}/${MACHINE_ID}`);
    const mintResponse = await minted;
    const body = (await mintResponse.json()) as { data?: { sid: string; ctl: boolean } };
    expect(body.data, `mint body: ${JSON.stringify(body).slice(0, 300)}; seen: ${seen.join(' | ')}`).toBeDefined();
    const grant = body.data!;
    expect(grant.ctl, `mint body: ${JSON.stringify(body).slice(0, 400)}; seen: ${seen.join(' | ')}`).toBe(false);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/view only/i)).toBeVisible();
    await expect(page.getByText(/connecting/i).first()).toBeVisible();

    // the letterbox follows the page: the night page at night, a neutral grey by day
    const stage = page.getByTestId('swoop-stage');
    const background = (target: Locator) => target.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(await background(stage)).toBe(await background(page.locator('body')));
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
    // zero chroma either way chrome writes it: lab(42 0 0) or oklch(0.5 0 0)
    expect(await background(stage)).toMatch(/^(?:lab|oklch)\([\d.]+ 0 0\)$/);

    await page.getByRole('button', { name: /end session/i }).click();
  });

  test('an empty display report warns while connecting and a confirmed missing output offers a retry', async ({ page }) => {
    const id = `mach-headless-${SUFFIX}`;
    const machine = getAdminDb().doc(`sites/${SITE_ID}/machines/${id}`);
    await seedMachine(SITE_ID, id, { monitorCount: 0 });
    await machine.collection('hardware').doc('display').set({ monitors: [], enumerationFailed: false });
    await signIn(page, watcher);
    const minted = page.waitForResponse(
      (r) => r.url().endsWith('/swoop/sessions') && r.request().method() === 'POST' && r.status() === 201,
    );
    await page.goto(`/swoop/${SITE_ID}/${id}?view=1`);
    const { data } = await (await minted).json();
    await expect(page.getByText('no monitor reported')).toBeVisible();

    // What the agent records for exit 12 after a successful, empty enumeration.
    await machine.collection('swoop_sessions').doc(data.sid).update({
      state: 'ended',
      endReason: 'no_capture_source',
      endDetail: 'capture: no attached output to duplicate',
    });
    await expect(alertLine(page)).toContainText('no active display detected');
    await expect(alertLine(page)).toContainText('connect or wake a monitor');
    await expect(alertLine(page)).not.toContainText('reconnecting');

    await machine.collection('hardware').doc('display').update({ monitors: [{ resolution: { width: 1920, height: 1080 } }] });
    await page.getByRole('button', { name: 'try again' }).click();
    await expect(page.getByText('connecting', { exact: true })).toBeVisible();
    await expect(page.getByText('no monitor reported')).toHaveCount(0);
  });

  test('a monitor still listed by Windows can be missing when capture starts', async ({ page }) => {
    const id = `mach-missing-output-${SUFFIX}`;
    const machine = getAdminDb().doc(`sites/${SITE_ID}/machines/${id}`);
    await seedMachine(SITE_ID, id, { monitorCount: 1 });
    await signIn(page, watcher);
    const granted = nextGrant(page, id);
    await page.goto(`/swoop/${SITE_ID}/${id}?view=1`);
    const { sid } = await granted;
    await expect(page.getByText('connecting', { exact: true })).toBeVisible();
    await expect(page.getByText(/monitor is connected and awake/)).toBeVisible({ timeout: 10_000 });

    // Windows listed DISPLAY1, but the streamer lost it before the first picture.
    await machine.collection('swoop_sessions').doc(sid).update({
      state: 'ended',
      endReason: 'no_capture_source',
      endDetail: String.raw`capture: capture of \\.\DISPLAY1 failed: no attached output named \\.\DISPLAY1 (0x887A0002)`,
    });
    await expect(alertLine(page)).toContainText("can't find the selected display", { timeout: 10_000 });
    await expect(alertLine(page)).toContainText('connect or wake a monitor');
    await expect(alertLine(page)).not.toContainText(/0x887A0002|reconnecting/);
    await expect(page.getByRole('button', { name: 'try again' })).toBeEnabled();
  });

  test('a codec choice is kept for the machine and starts a new session whose offer carries it', async ({ page }) => {
    // every offer the page makes, as it hands it to its own connection: the
    // emulator has no signalling worker to read one off.
    await page.addInitScript(() => {
      const offers: string[] = [];
      (window as unknown as { swoopOffers: string[] }).swoopOffers = offers;
      const setLocal = RTCPeerConnection.prototype.setLocalDescription;
      RTCPeerConnection.prototype.setLocalDescription = function (
        this: RTCPeerConnection,
        description?: RTCLocalSessionDescriptionInit,
      ) {
        if (description?.type === 'offer' && description.sdp) offers.push(description.sdp);
        return setLocal.call(this, description as RTCLocalSessionDescriptionInit);
      };
    });
    /** the codec names on an offer's video m-line. */
    const videoCodecs = (sdp: string): string[] => {
      const section = sdp.split(/\r?\n(?=m=)/).find((part) => part.startsWith('m=video')) ?? '';
      return [...new Set([...section.matchAll(/^a=rtpmap:\d+ ([^/]+)\//gm)].map((match) => match[1].toLowerCase()))];
    };
    const offers = () => page.evaluate(() => (window as unknown as { swoopOffers: string[] }).swoopOffers);

    // the watcher needs no ceremony, so both sessions are minted without one.
    await signIn(page, watcher);
    const sessions = `/api/sites/${SITE_ID}/machines/${CODEC_ID}/swoop/sessions`;
    const minted = (r: { url(): string; request(): { method(): string }; status(): number }) =>
      r.url().endsWith(sessions) && r.request().method() === 'POST' && r.status() === 201;
    const deletes: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().includes('/swoop/sessions/')) deletes.push(r.url());
    });

    const first = page.waitForResponse(minted, { timeout: 45_000 });
    await page.goto(`/swoop/${SITE_ID}/${CODEC_ID}`);
    await first;
    await expect.poll(async () => (await offers()).length).toBe(1);
    expect(videoCodecs((await offers())[0])).toContain('vp8');

    await page.getByRole('button', { name: 'quality and display' }).click();
    await page.getByRole('menuitem', { name: /^codec/ }).click();
    await expect(page.getByText('reconnects to apply.')).toBeVisible();
    const second = page.waitForResponse(minted, { timeout: 45_000 });
    await page.getByRole('menuitemradio', { name: 'h264' }).click();
    await second;

    // the new session's offer names h.264 and nothing else that carries a picture.
    await expect.poll(async () => (await offers()).length).toBe(2);
    const narrowed = videoCodecs((await offers())[1]);
    expect(narrowed).toContain('h264');
    expect(narrowed.filter((codec) => !['h264', 'rtx', 'red', 'ulpfec', 'flexfec-03'].includes(codec))).toEqual([]);

    const stored = await page.evaluate((key) => sessionStorage.getItem(key), `owlette.swoop.codec/${SITE_ID}/${CODEC_ID}`);
    expect(stored).toBe('h264');
    await page.getByRole('button', { name: 'quality and display' }).click();
    await expect(page.getByRole('menuitem', { name: /^codec/ })).toHaveText(/^codec\s*h264$/);
    await page.keyboard.press('Escape');
    // replaced, not ended: a DELETE would void the tab's continuity.
    expect(deletes).toEqual([]);
  });

  test('the site switch and the exclusion list refuse before any ceremony', async ({ page }) => {
    await signIn(page, operator, operatorSecret);

    // a policy refusal is the api's answer, so the page stops rather than retrying it.
    await swoopSettings({ enabled: false });
    await page.goto(`/swoop/${SITE_ID}/${MACHINE_ID}`);
    await expect(alertLine(page)).toContainText('swoop is not enabled for this site.');
    await expect(alertLine(page)).not.toContainText('reconnecting');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // said in the middle of the stage, with the way on (#323): never a spinner beside it.
    await expect(page.getByText(/connecting/i)).toHaveCount(0);
    await expect(alertLine(page).getByRole('link', { name: 'open swoop settings' })).toHaveAttribute(
      'href',
      '/admin/swoop',
    );
    await expect(alertLine(page).getByRole('link', { name: 'back to dashboard' })).toBeVisible();
    await expect(page.getByTestId('session-bar').getByRole('link')).toHaveCount(0);
    await swoopSettings({ enabled: true });

    await page.goto(`/swoop/${SITE_ID}/${EXCLUDED_ID}`);
    await expect(alertLine(page)).toContainText('swoop is excluded on this machine.');
    await expect(alertLine(page)).not.toContainText('reconnecting');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('an offline machine is retried on its own, and the session starts once it is back', async ({ page }) => {
    // the watcher needs no ceremony, so the only refusal on the way is the machine's state.
    await signIn(page, watcher);
    const seen = recordSwoopResponses(page);
    await page.goto(`/swoop/${SITE_ID}/${RETURNING_ID}`);

    await expect(alertLine(page)).toContainText('this machine is offline', { timeout: 20_000 });
    await expect(alertLine(page)).toContainText(/reconnecting in \d+ s/);

    const minted = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/machines/${RETURNING_ID}/swoop/sessions`) &&
        r.request().method() === 'POST' &&
        r.status() === 201,
      { timeout: 45_000 },
    ).catch(() => null);
    // as an agent comes back: the flag and a heartbeat together, or the machine still reads offline
    await getAdminDb()
      .doc(`sites/${SITE_ID}/machines/${RETURNING_ID}`)
      .set({ online: true, lastHeartbeat: Math.floor(Date.now() / 1000) }, { merge: true });
    expect(await minted, `swoop responses seen: ${seen.join(' | ')}`).not.toBeNull();

    // the next attempt got a session: the refusal line is gone and the page waits for the host.
    await expect(alertLine(page)).toHaveCount(0);
    await expect(page.getByText(/connecting/i).first()).toBeVisible();
    await page.getByRole('button', { name: /end session/i }).click();
  });
});

test.describe('swoop mode', () => {
  test('a member whose swoop mode is control takes control after the step-up', async ({ page }) => {
    await signIn(page, modeOperator, modeOperatorSecret);
    const seen = recordSwoopResponses(page);
    await page.goto(`/swoop/${SITE_ID}/${MODE_CONTROL_ID}`);

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });

    const minted = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/machines/${MODE_CONTROL_ID}/swoop/sessions`) &&
        r.request().method() === 'POST' &&
        r.status() === 201,
      { timeout: 45_000 },
    ).catch(() => null);
    await dialog.getByPlaceholder('6-digit code').fill(await unspentTotp(page, modeOperatorSecret));
    await dialog.getByRole('button', { name: /^confirm$/i }).click();
    const mintResponse = await minted;
    expect(mintResponse, `swoop responses seen: ${seen.join(' | ')}`).not.toBeNull();
    const grant = ((await mintResponse!.json()) as { data: { sid: string; ctl: boolean } }).data;
    expect(grant.ctl).toBe(true);
    await expect(dialog).toBeHidden();

    const record = await readSession(page, grant.sid, MODE_CONTROL_ID);
    expect((record.viewers as Array<{ uid: string; ctl: boolean }>).map((v) => [v.uid, v.ctl])).toEqual([
      [modeOperator.uid, true],
    ]);

    const ended = page.waitForResponse(
      (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: /end session/i }).click();
    expect((await ended).status()).toBe(200);
  });

  test('an admin held to watch gets view only in one ask, with no ceremony', async ({ page }) => {
    // the sign-in is dated back, so a dialog would mean the control ask got as far as the step-up
    await signIn(page, heldAdmin, heldAdminSecret);
    const seen = recordSwoopResponses(page);
    const asks: Array<{ control: unknown; status: number }> = [];
    page.on('response', (r) => {
      if (r.request().method() === 'POST' && r.url().endsWith(`/machines/${MODE_VIEW_ID}/swoop/sessions`)) {
        asks.push({ control: (r.request().postDataJSON() as { control?: unknown } | null)?.control, status: r.status() });
      }
    });
    const minted = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/machines/${MODE_VIEW_ID}/swoop/sessions`) &&
        r.request().method() === 'POST' &&
        r.status() === 201,
      { timeout: 45_000 },
    ).catch(() => null);
    await page.goto(`/swoop/${SITE_ID}/${MODE_VIEW_ID}`);
    const mintResponse = await minted;
    expect(mintResponse, `swoop responses seen: ${seen.join(' | ')}`).not.toBeNull();
    const grant = ((await mintResponse!.json()) as { data: { sid: string; ctl: boolean } }).data;
    expect(grant.ctl).toBe(false);
    // the page asks for control and the api answers with the watch: no 403 first, no second ask
    expect(asks, `swoop responses seen: ${seen.join(' | ')}`).toEqual([{ control: true, status: 201 }]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/view only/i)).toBeVisible();

    const ended = page.waitForResponse(
      (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: /end session/i }).click();
    expect((await ended).status()).toBe(200);
  });

  test('a member with no swoop is refused for good', async ({ page }) => {
    await signIn(page, offMember);
    const seen = recordSwoopResponses(page);
    const asksForControl: unknown[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith(`/machines/${MODE_NONE_ID}/swoop/sessions`)) {
        asksForControl.push((r.postDataJSON() as { control?: unknown } | null)?.control);
      }
    });
    await page.goto(`/swoop/${SITE_ID}/${MODE_NONE_ID}`);
    await expect(alertLine(page)).toContainText("you can't use swoop on this site", { timeout: 20_000 });

    // the retry ladder's first rungs fall inside this wait, so a refusal that was not final would have asked again
    await page.waitForTimeout(5_000);
    expect(asksForControl, `swoop responses seen: ${seen.join(' | ')}`).toEqual([true]);
    await expect(page.getByText(/reconnecting in/)).toHaveCount(0);
  });
});

/** close enough to the host's colour once h.264 has had its say on it. */
const nearHostColour = (pixel: [number, number, number]): boolean =>
  pixel.every((channel, i) => Math.abs(channel - HOST_COLOUR[i]) <= 30);

/**
 * waits for the page to present the host's picture: playing, at the host's
 * size, in its colour, and still moving.
 */
async function expectHostPicture(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const shown = await presentedPicture(page);
        return { playing: shown.playing, size: `${shown.width}x${shown.height}`, colour: nearHostColour(shown.pixel) };
      },
      { timeout: 30_000 },
    )
    .toEqual({ playing: true, size: '640x360', colour: true });
  const frames = (await presentedPicture(page)).frames;
  await expect.poll(async () => (await presentedPicture(page)).frames).toBeGreaterThan(frames);
}

/** the next successful mint for `machineId`, as the page makes it. */
function nextGrant(page: Page, machineId: string): Promise<{ sid: string; viewerId: string; ctl: boolean }> {
  return page
    .waitForResponse(
      (r) =>
        r.url().endsWith(`/machines/${machineId}/swoop/sessions`) &&
        r.request().method() === 'POST' &&
        r.status() === 201,
      { timeout: 45_000 },
    )
    .then(async (r) => ((await r.json()) as { data: { sid: string; viewerId: string; ctl: boolean } }).data);
}

/** what reached the host's input channel after a mark: the channel is ordered, so in the order it was sent. */
function hostInputs(host: FakeSwoopHost) {
  const lastSeq = () => Math.max(0, ...host.inputs.map((m) => m.seq));
  const after = (seq: number) => host.inputs.filter((m) => m.seq > seq);
  const buttons = (seq: number) => after(seq).filter((m) => m.t === 'b').map((m) => `${m.button}:${m.down ? 'down' : 'up'}`);
  // a release whose press came before the mark is not counted
  const keys = (seq: number) => {
    const down = new Set<string>();
    const out: string[] = [];
    for (const m of after(seq)) {
      if (m.t !== 'k') continue;
      const code = String(m.code);
      if (m.down) {
        down.add(code);
        out.push(`${code}:down`);
      } else if (down.delete(code)) out.push(`${code}:up`);
    }
    return out;
  };
  return { lastSeq, after, buttons, keys };
}

test.describe('through a host', () => {
  test('a session reaches a picture, from a host that checked who it streams to', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: LIVE_ID });
    try {
      await signIn(page, watcher);
      const granted = nextGrant(page, LIVE_ID);
      await page.goto(`/swoop/${SITE_ID}/${LIVE_ID}`);
      const grant = await granted;
      expect(grant.ctl).toBe(false);

      await expectHostPicture(page);
      await expect(page.getByText(/connecting/i)).toHaveCount(0);
      await expect(page.getByText(/view only/i)).toBeVisible();

      // the host let in the viewer its token names, bound to the certificate
      // the page offered with, and watch-only as the api decided. polled, here
      // and below: the page mints its lease before presenting it, so the host
      // can record it after the picture is up.
      await expect
        .poll(() => host.leases)
        .toEqual([{ viewer: grant.viewerId, sid: grant.sid, uid: watcher.uid, ctl: false }]);
      expect(await host.sentCodecs()).toEqual(['video/H264']);
      expect(host.problems).toEqual([]);

      const ended = page.waitForResponse(
        (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
      );
      await page.getByRole('button', { name: /end session/i }).click();
      expect((await ended).status()).toBe(200);
    } finally {
      await host.stop();
    }
  });

  // 2026-12-04: the link came up and the machine sent its frames, and the page never played one. the
  // first session's element is held from playing, as a decoder that never starts holds it, while the
  // machine's frame records reach it (the fake host sends none, so they are played in); the next
  // session plays as usual.
  test('a first picture that never shows is replaced on its own, and the next session shows it', async ({
    page,
    browser,
  }) => {
    await page.addInitScript(installFrameRecordPlayer);
    await page.addInitScript(() => {
      const play = HTMLVideoElement.prototype.play;
      let held = false;
      HTMLVideoElement.prototype.play = function (this: HTMLVideoElement) {
        if (held) return play.call(this);
        held = true;
        return new Promise<void>(() => undefined);
      };
      const create = RTCPeerConnection.prototype.createDataChannel;
      let played = false;
      RTCPeerConnection.prototype.createDataChannel = function (this: RTCPeerConnection, label: string, init?: RTCDataChannelInit) {
        const channel = create.call(this, label, init);
        if (label !== 'swoop-meta' || played) return channel;
        played = true;
        channel.addEventListener('open', () => (window as unknown as FrameRecordWindow).playFrameRecords(channel));
        return channel;
      };
    });
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: FIRST_PICTURE_ID });
    try {
      await signIn(page, watcher);
      const firstGrant = nextGrant(page, FIRST_PICTURE_ID);
      const reported = page.waitForRequest((r) => r.url().endsWith('/stall') && r.method() === 'POST', { timeout: 45_000 });
      await page.goto(`/swoop/${SITE_ID}/${FIRST_PICTURE_ID}`);
      await firstGrant;
      await expect(page.getByText('connecting', { exact: true })).toBeVisible();

      const secondGrant = nextGrant(page, FIRST_PICTURE_ID);
      // The machine is sending frames, so a stalled decoder should never suggest a missing monitor.
      await expect(page.getByText('starting video', { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(/monitor is connected and awake/)).toHaveCount(0);
      // gone in the ladder's one or two seconds, so waited for in the page rather than polled
      await page.getByText('picture stalled — reconnecting').waitFor({ timeout: 30_000 });
      const report = (await reported).postDataJSON() as { action: string; hostFrames: number; stalledMs: number };
      expect(report.action).toBe('reconnect');
      expect(report.hostFrames).toBeGreaterThan(0);
      expect(report.stalledMs).toBeGreaterThanOrEqual(10_000);

      await secondGrant;
      await expectHostPicture(page);
      await expect(page.getByText(/picture stalled|connecting/)).toHaveCount(0);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  // a drop used to put the picture back to auto, so a limit chosen for a phone's plan was gone with it.
  test('the bandwidth chosen for a machine is asked of its next session too', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({
      browser,
      viewer: page,
      siteId: SITE_ID,
      machineId: LIMITS_ID,
      displays: [{ index: 0, width: 640, height: 360, primary: true }],
    });
    const limits = () => host.controls.filter((message) => message.t === 'quality');
    const five = { t: 'quality', preset: 'native', maxBitrateKbps: 5_000, maxFps: 60 };
    try {
      await signIn(page, watcher);
      await page.goto(`/swoop/${SITE_ID}/${LIMITS_ID}`);
      await expectHostPicture(page);
      expect(limits()).toEqual([]);

      await page.getByRole('button', { name: 'quality and display' }).click();
      await page.getByRole('menuitem', { name: /^bandwidth/ }).click();
      await page.getByRole('menuitemradio', { name: '5 mbps', exact: true }).click();
      await expect.poll(limits).toEqual([five]);

      await page.reload();
      await expectHostPicture(page);
      await expect.poll(limits).toEqual([five, five]);
      await page.getByRole('button', { name: 'quality and display' }).click();
      await expect(page.getByRole('menuitem', { name: /^bandwidth/ })).toHaveText(/^bandwidth\s*5 mbps$/);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  // 2026-12-26, android chrome: the system freezes the page of an app that is left, the machine lets
  // the silent viewer go, and the page came back to a dead picture, then to "session ended" and a
  // countdown. headless chrome never hides a page, so its leaving is played in.
  test('coming back to a session the machine let go starts the next one at once, and one it still holds is kept', async ({
    page,
    browser,
  }) => {
    const leave = (state: 'hidden' | 'visible') =>
      page.evaluate((to) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => to });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: AWAY_ID });
    try {
      await host.answerPings();
      await signIn(page, watcher);
      let creates = 0;
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().endsWith(`/machines/${AWAY_ID}/swoop/sessions`)) creates += 1;
      });
      const firstGrant = nextGrant(page, AWAY_ID);
      await page.goto(`/swoop/${SITE_ID}/${AWAY_ID}`);
      const first = await firstGrant;
      await expectHostPicture(page);
      await expect.poll(() => host.pongs()).toBeGreaterThan(0);

      // a look at another app that the session outlives: longer back than the page waits for an answer
      await leave('hidden');
      await page.waitForTimeout(1_000);
      await leave('visible');
      await page.waitForTimeout(5_000);
      expect(creates).toBe(1);
      await expectHostPicture(page);

      // what the stage says from here on, however briefly
      await page.evaluate(() => {
        const said: string[] = [];
        (window as unknown as { said: string[] }).said = said;
        new MutationObserver(() => {
          const alert = document.querySelector('[data-testid="swoop-stage"] [role="alert"]')?.textContent;
          if (alert) said.push(alert);
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await leave('hidden');
      await host.letGo();
      const secondGrant = nextGrant(page, AWAY_ID);
      await leave('visible');
      const back = Date.now();
      const second = await secondGrant;
      // three seconds for an answer, then the record's read and the create
      expect(Date.now() - back).toBeLessThan(7_000);
      expect(second.sid).toBe(first.sid);
      expect(second.viewerId).not.toBe(first.viewerId);

      await expect(page.getByText(/connecting|starting video/)).toHaveCount(0);
      await expectHostPicture(page);
      expect(await page.evaluate(() => (window as unknown as { said: string[] }).said)).toEqual([]);
      expect(creates).toBe(2);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  test('a machine that reaches the room after the page offered still gets every candidate the page gathered', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: LIVE_ID, late: true });
    try {
      await signIn(page, watcher);
      await page.goto(`/swoop/${SITE_ID}/${LIVE_ID}`);
      await expectHostPicture(page);

      // the browser gathers once: what went into the empty room reaches the
      // machine only if the page sends it again with its offer.
      expect(host.droppedCandidates.length).toBeGreaterThan(0);
      expect(host.receivedCandidates).toEqual(expect.arrayContaining(host.droppedCandidates));
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  test('the kill switch ends a live session, and the page does not take it back', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: KILLED_ID });
    try {
      // a fresh sign-in is the step-up, so control comes without a dialog.
      await signIn(page, operator, operatorSecret, { fresh: true });
      const granted = nextGrant(page, KILLED_ID);
      await page.goto(`/swoop/${SITE_ID}/${KILLED_ID}`);
      const grant = await granted;
      expect(grant.ctl).toBe(true);
      await expectHostPicture(page);
      await expect
        .poll(() => host.leases)
        .toEqual([{ viewer: grant.viewerId, sid: grant.sid, uid: operator.uid, ctl: true }]);

      // no signal worker here, so the kill reaches the machine as its queued
      // command, which the host takes the way the agent does.
      const kill = await apiCall(page, 'POST', `/api/sites/${SITE_ID}/machines/${KILLED_ID}/swoop/kill`, {});
      expect(kill.status, JSON.stringify(kill.body)).toBe(200);
      expect((kill.body.data as { via: string }).via).toBe('command');

      await expect(page.getByText('this session was ended from elsewhere.')).toBeVisible({ timeout: 20_000 });
      // a kill is a decision: the page renders no countdown to a next session,
      // which it would in the same render as the line above, only the button.
      await expect(page.getByText(/reconnecting in/)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /reconnect/i })).toBeVisible();
      const record = await readSession(page, grant.sid, KILLED_ID);
      expect([record.state, record.endReason]).toEqual(['ended', 'killed']);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  test('a machine that says it is restarting is reported as that, and the page finds it back', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: LIVE_ID });
    try {
      await signIn(page, watcher);
      const first = nextGrant(page, LIVE_ID);
      await page.goto(`/swoop/${SITE_ID}/${LIVE_ID}`);
      await first;
      await expectHostPicture(page);

      const second = nextGrant(page, LIVE_ID);
      await host.restart();
      await expect(page.getByText('machine is restarting')).toBeVisible({ timeout: 20_000 });

      await second;
      await expectHostPicture(page);
      await expect(page.getByText('machine is restarting')).toHaveCount(0);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  // removing a machine unpairs its agent, whose service stops and byes its
  // viewers `restart`, as an update does: the page used to say the machine was
  // restarting, and then showed the api's bare "machine not found".
  test('a machine removed from the site says it has left, not that it is restarting', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: LEFT_ID });
    try {
      await signIn(page, leavingOperator, leavingOperatorSecret, { fresh: true });
      const granted = nextGrant(page, LEFT_ID);
      await page.goto(`/swoop/${SITE_ID}/${LEFT_ID}`);
      const grant = await granted;
      await expectHostPicture(page);

      const removed = await apiCall(page, 'DELETE', `/api/sites/${SITE_ID}/machines/${LEFT_ID}`, undefined, {
        'Idempotency-Key': `swoop-left-${SUFFIX}`,
      });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      await host.restart();

      await expect(page.getByText('this machine has left the site.')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('machine is restarting')).toHaveCount(0);
      await expect(page.getByText(/reconnecting in/)).toHaveCount(0);
      const record = await readSession(page, grant.sid, LEFT_ID);
      expect([record.state, record.endReason]).toEqual(['ended', 'machine_removed']);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  // the owner's bug (2026-11-04, TEC-B4A): a second person opening swoop on the
  // machine minted a session of its own, and the machine ended the first one's.
  test('a second person opening the machine joins the session there: both see it, and the first is not ended', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: SHARED_ID });
    const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const other = await otherContext.newPage();
      await host.addViewer(other);
      await signIn(page, sharedOperator, sharedOperatorSecret, { fresh: true });
      await signIn(other, watcher);

      const firstGrant = nextGrant(page, SHARED_ID);
      await page.goto(`/swoop/${SITE_ID}/${SHARED_ID}`);
      const first = await firstGrant;
      expect(first.ctl).toBe(true);
      await expectHostPicture(page);

      const joinGrant = nextGrant(other, SHARED_ID);
      await other.goto(`/swoop/${SITE_ID}/${SHARED_ID}`);
      const joined = await joinGrant;
      // the same session, with a viewer of its own
      expect(joined.sid).toBe(first.sid);
      expect(joined.viewerId).not.toBe(first.viewerId);
      await expectHostPicture(other);

      // nobody told the first viewer to go, and its picture still moves
      await expectHostPicture(page);
      await expect(page.getByText('this session was ended from elsewhere.')).toHaveCount(0);
      const record = await readSession(page, first.sid, SHARED_ID);
      expect(record.state).not.toBe('ended');
      expect((record.viewers as Array<{ viewerId: string }>).map((v) => v.viewerId).sort()).toEqual(
        [first.viewerId, joined.viewerId].sort(),
      );
      // the host verified each one's own token on the one sid
      await expect.poll(() => host.leases).toEqual(
        expect.arrayContaining([
          { viewer: first.viewerId, sid: first.sid, uid: sharedOperator.uid, ctl: true },
          { viewer: joined.viewerId, sid: first.sid, uid: watcher.uid, ctl: false },
        ]),
      );

      // the second ending theirs takes out only their own seat
      const left = other.waitForResponse(
        (r) => r.url().includes(`/swoop/sessions/${first.sid}`) && r.request().method() === 'DELETE',
      );
      await other.getByRole('button', { name: /end session/i }).click();
      expect((await left).status()).toBe(200);
      await expectHostPicture(page);
      const after = await readSession(page, first.sid, SHARED_ID);
      expect(after.state).not.toBe('ended');
      expect((after.viewers as Array<{ viewerId: string }>).map((v) => v.viewerId)).toEqual([first.viewerId]);
      expect(host.problems).toEqual([]);
    } finally {
      await otherContext.close();
      await host.stop();
    }
  });
});

test.describe('through a host, a member removed mid-session', () => {
  // the machine has one streamer for the whole session and no way to drop one
  // viewer, so a member removed from the site ends it for everyone at once
  // rather than staying in it for a lease; everyone comes back on their own,
  // and the api decides what each may do now.
  test('ends the session for everyone at once: the member is told their access went, and the other comes back in control', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: REVOKED_ID });
    const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const other = await otherContext.newPage();
      await host.addViewer(other);
      await signIn(page, revokingOperator, revokingOperatorSecret, { fresh: true });
      await signIn(other, removable);

      const firstGrant = nextGrant(page, REVOKED_ID);
      await page.goto(`/swoop/${SITE_ID}/${REVOKED_ID}`);
      const first = await firstGrant;
      expect(first.ctl).toBe(true);
      await expectHostPicture(page);
      const joinGrant = nextGrant(other, REVOKED_ID);
      await other.goto(`/swoop/${SITE_ID}/${REVOKED_ID}`);
      expect((await joinGrant).sid).toBe(first.sid);
      await expectHostPicture(other);

      const rejoined = nextGrant(page, REVOKED_ID);
      // the removed member comes back on the ladder like everyone else, and the site turns them away
      const refused = other.waitForResponse(
        (r) => r.url().endsWith(`/machines/${REVOKED_ID}/swoop/sessions`) && r.request().method() === 'POST',
        { timeout: 45_000 },
      );
      const removed = await apiCall(page, 'DELETE', `/api/sites/${SITE_ID}/members/${removable.uid}`, undefined, {
        'Idempotency-Key': `swoop-revoke-${SUFFIX}`,
      });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);

      // no worker here, so the kill reaches the machine as its queued command
      expect((await refused).status()).toBe(404);
      await expect(other.getByText('your access to this machine was removed.')).toBeVisible({ timeout: 20_000 });
      const record = await readSession(page, first.sid, REVOKED_ID);
      expect([record.state, record.endReason, record.endedFor]).toEqual(['ended', 'revoked', removable.uid]);

      // the operator was not the one removed: a new session, control and all, with no dialog and no final notice
      const next = await rejoined;
      expect(next.sid).not.toBe(first.sid);
      expect(next.ctl).toBe(true);
      await expectHostPicture(page);
      await expect(page.getByText('this session was ended from elsewhere.')).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(other.getByText('your access to this machine was removed.')).toBeVisible();
    } finally {
      await otherContext.close();
      await host.stop();
    }
  });
});

test.describe('through a host, an admin demoted mid-session', () => {
  // taking someone's control ends the session for everyone in it, as a removal
  // does, and everyone comes back: the api decides what each may do now.
  test('ends it for everyone: the demoted one comes back watching with no notice, and the other keeps control', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: DEMOTED_ID });
    const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const other = await otherContext.newPage();
      await host.addViewer(other);
      await signIn(page, demotingOperator, demotingOperatorSecret, { fresh: true });
      await signIn(other, demotable, demotableSecret, { fresh: true });

      const firstGrant = nextGrant(page, DEMOTED_ID);
      await page.goto(`/swoop/${SITE_ID}/${DEMOTED_ID}`);
      const first = await firstGrant;
      expect(first.ctl).toBe(true);
      await expectHostPicture(page);
      const joinGrant = nextGrant(other, DEMOTED_ID);
      await other.goto(`/swoop/${SITE_ID}/${DEMOTED_ID}`);
      const joined = await joinGrant;
      expect([joined.sid, joined.ctl]).toEqual([first.sid, true]);
      await expectHostPicture(other);

      const operatorBack = nextGrant(page, DEMOTED_ID);
      const demotedBack = nextGrant(other, DEMOTED_ID);
      const demoted = await apiCall(
        page,
        'PATCH',
        `/api/sites/${SITE_ID}/members/${demotable.uid}`,
        { role: 'member' },
        { 'Idempotency-Key': `swoop-demote-${SUFFIX}` },
      );
      expect(demoted.status, JSON.stringify(demoted.body)).toBe(200);

      // both come back into one new session: the operator in control, the demoted one watching
      const [back, watching] = await Promise.all([operatorBack, demotedBack]);
      expect(back.sid).not.toBe(first.sid);
      expect(watching.sid).toBe(back.sid);
      expect([back.ctl, watching.ctl]).toEqual([true, false]);
      await expectHostPicture(other);
      await expect(other.getByText(/view only/i)).toBeVisible();
      await expect(other.getByText('your access to this machine was removed.')).toHaveCount(0);
      await expect(other.getByRole('dialog')).toHaveCount(0);
      await expectHostPicture(page);
      await expect(page.getByText('this session was ended from elsewhere.')).toHaveCount(0);
      const record = await readSession(page, first.sid, DEMOTED_ID);
      expect([record.state, record.endReason, record.endedFor]).toEqual(['ended', 'revoked', demotable.uid]);
    } finally {
      await otherContext.close();
      await host.stop();
    }
  });
});

test.describe('through a host, inside owlette swoop', () => {
  test.use({ userAgent: APP_UA });

  test('the local pointer stays until the host places its own, a 2x mac arrow keeps its size in points, the drawn one follows the mouse windowed and in fullscreen, and the local one is back when a program hides it', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: CURSOR_ID });
    try {
      // a fresh sign-in is the step-up, so control comes without a dialog.
      await signIn(page, pointerOperator, pointerOperatorSecret, { fresh: true, inApp: true, redirect: '/swoop' });
      const granted = nextGrant(page, CURSOR_ID);
      await page.goto(`/swoop/${SITE_ID}/${CURSOR_ID}`);
      const grant = await granted;
      expect(grant.ctl).toBe(true);
      await expectHostPicture(page);

      // a picture, and no word from the host on its pointer yet: the local one is the only one.
      const stage = page.getByTestId('swoop-stage');
      const drawn = page.getByTestId('machine-cursor');
      await expect(stage).not.toHaveCSS('cursor', 'none');
      await expect(drawn).toHaveCount(0);

      // the rig's arrow as its host sends it: 28x40 points, drawn at 56x80 pixels, halved for the wire.
      const arrow = JSON.stringify({ t: 'cshape', id: 1, hotX: 5, hotY: 5, w: 28, h: 40, scale: 2, dpi: 192, png: ONE_PIXEL_PNG });
      const centre = JSON.stringify({ t: 'cpos', x: 0.5, y: 0.5, visible: true, tsUs: 1 });
      // the cursor channel is unreliable, so the host says it again until the page has it.
      await expect(async () => {
        await host.cursor(grant.viewerId, arrow);
        await host.cursor(grant.viewerId, centre);
        await expect(drawn).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      const box = (await drawn.boundingBox())!;
      expect([box.width, box.height]).toEqual([28, 40]);
      await expect(stage).toHaveCSS('cursor', 'none');
      await test.info().attach('machine pointer', { body: await page.screenshot(), contentType: 'image/png' });

      // the mouse moves and the drawn pointer goes with it, with no word from the host: over a slow link
      // a pointer that waited for `cpos` lagged every move by a round trip.
      await page.mouse.move(box.x + 5 - 100, box.y + 5 - 50);
      await expect(async () => {
        const moved = (await drawn.boundingBox())!;
        expect(Math.abs(moved.x - (box.x - 100))).toBeLessThanOrEqual(1);
        expect(Math.abs(moved.y - (box.y - 50))).toBeLessThanOrEqual(1);
      }).toPass({ timeout: 2_000 });

      // fullscreen leaves the mouse free unless the bar's toggle says otherwise: the drawn pointer
      // follows the mouse there too, where a captured one was the machine's, a round trip late.
      await expect(page.getByRole('button', { name: 'capture the mouse in fullscreen' })).toHaveAttribute('aria-pressed', 'false');
      await page.getByRole('button', { name: 'fullscreen with keyboard capture' }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
      await stage.click({ position: { x: 200, y: 200 } });
      await expect(page.getByText('click to capture the mouse')).toHaveCount(0);
      expect(await page.evaluate(() => document.pointerLockElement)).toBeNull();
      await page.mouse.move(300, 260);
      await expect(async () => {
        const moved = (await drawn.boundingBox())!;
        // the arrow's hot spot, 5 css px in, sits on the mouse
        expect(Math.abs(moved.x + 5 - 300)).toBeLessThanOrEqual(2);
        expect(Math.abs(moved.y + 5 - 260)).toBeLessThanOrEqual(2);
      }).toPass({ timeout: 2_000 });
      await page.evaluate(() => document.exitFullscreen());
      await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

      // a program on the machine hides its pointer, with no drag under way: the local one comes back.
      const hidden = JSON.stringify({ t: 'cpos', x: 0.5, y: 0.5, visible: false, tsUs: 2 });
      await expect(async () => {
        await host.cursor(grant.viewerId, hidden);
        await expect(drawn).toHaveCount(0, { timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      await expect(stage).not.toHaveCSS('cursor', 'none');
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  test('a 16:9 machine fills the window to its edges at the sizes the app opens with', async ({ page, browser }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: FIT_ID });
    try {
      // control, so the bar holds every button it can
      await signIn(page, fitOperator, fitOperatorSecret, { fresh: true, inApp: true, redirect: '/swoop' });
      const granted = nextGrant(page, FIT_ID);
      await page.goto(`/swoop/${SITE_ID}/${FIT_ID}`);
      expect((await granted).ctl).toBe(true);
      await expectHostPicture(page);

      const bar = page.getByTestId('session-bar');
      const stage = page.getByTestId('swoop-stage');
      const video = page.locator('video[aria-label="remote screen"]');
      const size = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return [box.width, box.height];
      };
      // desktop/viewer/src/windows.rs: MAIN_SIZE, where the first session opens, and SWOOP_SIZE
      for (const [width, height] of [
        [1120, 678],
        [1280, 768],
      ]) {
        await page.setViewportSize({ width, height });
        // one row of bar, and under it a stage the host's 640x360 fills with no bars: the
        // video's own box is the picture's, so it fills the window, not just its element
        await expect.poll(async () => (await bar.boundingBox())?.height).toBe(48);
        await expect.poll(() => size(stage)).toEqual([width, height - 48]);
        await expect.poll(() => size(video)).toEqual([width, height - 48]);
      }
    } finally {
      await host.stop();
    }
  });

  test('alt-tab reaches the machine once the mouse is back over the picture, tab never opens the phone keyboard, the drawn pointer stays on the mouse as the key row comes and goes, and a drag arrives whole', async ({
    page,
    browser,
  }) => {
    // taller than the picture, which then has room above and below it, so the key row only moves it
    await page.setViewportSize({ width: 1280, height: 900 });
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: KEY_ROW_ID });
    try {
      // a fresh sign-in is the step-up, so control comes without a dialog.
      await signIn(page, keyRowOperator, keyRowOperatorSecret, { fresh: true, inApp: true, redirect: '/swoop' });
      const granted = nextGrant(page, KEY_ROW_ID);
      await page.goto(`/swoop/${SITE_ID}/${KEY_ROW_ID}`);
      const grant = await granted;
      expect(grant.ctl).toBe(true);
      await expectHostPicture(page);

      const bar = page.getByTestId('session-bar');
      const stage = page.getByTestId('swoop-stage');
      const video = page.locator('video[aria-label="remote screen"]');
      const row = page.getByTestId('swoop-key-row');
      const field = page.getByLabel('type on the machine');
      const drawn = page.getByTestId('machine-cursor');
      const { lastSeq, after, buttons, keys } = hostInputs(host);
      // each part is checked softly, so one red run names every part that broke
      const softly = expect.configure({ soft: true });
      const picture = async () => (await video.boundingBox())!;
      await expect.poll(async () => [(await picture()).width, (await picture()).height]).toEqual([1280, 720]);
      const resting = await picture();
      /** moves the mouse to a point of the picture, and says where in the window that is. */
      const mouseTo = async (x: number, y: number) => {
        const box = await picture();
        const point = { x: box.x + x * box.width, y: box.y + y * box.height };
        await page.mouse.move(point.x, point.y);
        return point;
      };

      // a click on the bar leaves the keyboard with the bar, and the mouse back over the picture
      // brings it back: alt-tab switches windows on the machine
      const stats = bar.getByRole('button', { name: 'latency stats' });
      await stats.click();
      await stats.click();
      await expect(stats).toBeFocused();
      let mark = lastSeq();
      await mouseTo(0.5, 0.5);
      await page.keyboard.press('Alt+Tab');
      await softly.poll(() => keys(mark)).toEqual(['AltLeft:down', 'Tab:down', 'Tab:up', 'AltLeft:up']);

      // escape twice hands the keyboard to the bar, where tab walks the controls. it never reaches
      // the phone keyboard's field, which opened the key row along the bottom and kept every key
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await expect(stage).not.toBeFocused();
      for (let presses = 0; presses < 30 && (await row.count()) === 0; presses += 1) await page.keyboard.press('Tab');
      await softly(row).toHaveCount(0, { timeout: 1_000 });

      // the host places its pointer, which the app draws over the picture, on the mouse
      const arrow = JSON.stringify({ t: 'cshape', id: 1, hotX: 5, hotY: 5, w: 28, h: 40, scale: 2, dpi: 192, png: ONE_PIXEL_PNG });
      const centre = JSON.stringify({ t: 'cpos', x: 0.5, y: 0.5, visible: true, tsUs: 1 });
      await expect(async () => {
        await host.cursor(grant.viewerId, arrow);
        await host.cursor(grant.viewerId, centre);
        await expect(drawn).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      /** how far the drawn arrow's hot spot, 5 css px in, is from the mouse. */
      const offMouse = async (mouse: { x: number; y: number }) => {
        const box = (await drawn.boundingBox())!;
        return Math.max(Math.abs(box.x + 5 - mouse.x), Math.abs(box.y + 5 - mouse.y));
      };
      let mouse = await mouseTo(0.3, 0.3);
      await softly.poll(() => offMouse(mouse), { timeout: 2_000 }).toBeLessThanOrEqual(2);

      // the key row comes up and the picture moves up to clear it, at the size it was: the drawn
      // pointer goes with the picture, where it used to stay behind by half the row's height
      await field.focus();
      await expect(row).toBeVisible();
      await expect.poll(async () => (await picture()).y).toBeLessThan(resting.y);
      expect((await picture()).height).toBe(resting.height);
      mouse = await mouseTo(0.6, 0.4);
      await softly.poll(() => offMouse(mouse), { timeout: 2_000 }).toBeLessThanOrEqual(2);
      await test.info().attach('key row on a desktop', { body: await page.screenshot(), contentType: 'image/png' });
      // and back down with it when the row goes
      await field.blur();
      await expect(row).toHaveCount(0);
      await expect.poll(async () => (await picture()).y).toBe(resting.y);
      mouse = await mouseTo(0.4, 0.6);
      await softly.poll(() => offMouse(mouse), { timeout: 2_000 }).toBeLessThanOrEqual(2);

      // a drag: the press where it started, the moves under it, and the release where it ended
      mark = lastSeq();
      await mouseTo(0.25, 0.25);
      await page.mouse.down();
      await page.mouse.move(resting.x + 0.75 * resting.width, resting.y + 0.5 * resting.height, { steps: 6 });
      await page.mouse.up();
      await expect.poll(() => buttons(mark)).toEqual(['0:down', '0:up']);
      const drag = after(mark);
      const pressed = drag.findIndex((m) => m.t === 'b');
      const released = drag.findIndex((m) => m.t === 'b' && !m.down);
      const lastMove = (inputs: typeof drag) => inputs.filter((m) => m.t === 'm').at(-1);
      const started = lastMove(drag.slice(0, pressed));
      const ended = lastMove(drag.slice(pressed, released));
      expect(Number(started?.x)).toBeCloseTo(0.25, 2);
      expect(Number(started?.y)).toBeCloseTo(0.25, 2);
      expect(Number(ended?.x)).toBeCloseTo(0.75, 2);
      expect(Number(ended?.y)).toBeCloseTo(0.5, 2);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });
});

test.describe('through a host, on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('one button holds the bar, a tap clicks where it lands, two fingers right-click, scroll, pinch and pan a zoomed picture, a hold magnifies, a tap and drag drags, and the phone keyboard types', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: PHONE_ID });
    try {
      // a fresh sign-in is the step-up, so control comes without a dialog.
      await signIn(page, phoneOperator, phoneOperatorSecret, { fresh: true });
      const granted = nextGrant(page, PHONE_ID);
      await page.goto(`/swoop/${SITE_ID}/${PHONE_ID}`);
      const grant = await granted;
      expect(grant.ctl).toBe(true);
      await expectHostPicture(page);

      // the bar is one row, its controls behind one button, each labelled there
      const bar = page.getByTestId('session-bar');
      await expect.poll(async () => (await bar.boundingBox())?.height).toBe(48);
      await expect(bar.getByRole('button', { name: 'latency stats' })).toHaveCount(0);
      await bar.getByRole('button', { name: 'session controls' }).tap();
      const menu = page.getByRole('dialog');
      await expect(menu.getByRole('button', { name: 'latency stats' })).toBeVisible();
      await expect(menu.getByRole('button', { name: 'end session' })).toBeVisible();
      await expect(menu.getByText('keys', { exact: true })).toBeVisible();
      await test.info().attach('phone menu', { body: await page.screenshot(), contentType: 'image/png' });
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);

      const video = page.locator('video[aria-label="remote screen"]');
      const picture = await video.evaluate((node) => {
        const element = node as HTMLVideoElement;
        const box = element.getBoundingClientRect();
        const scale = Math.min(box.width / element.videoWidth, box.height / element.videoHeight);
        const width = element.videoWidth * scale;
        const height = element.videoHeight * scale;
        return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
      });
      const at = (x: number, y: number) => ({ x: picture.left + x * picture.width, y: picture.top + y * picture.height });
      const middleX = () => picture.left + picture.width / 2;
      const { lastSeq, after, buttons, keys } = hostInputs(host);
      const cdp = await page.context().newCDPSession(page);
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number }[]) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });

      // the host places its pointer, and a phone draws it: there is no css cursor to wear its shape
      const drawn = page.getByTestId('machine-cursor');
      const centre = JSON.stringify({ t: 'cpos', x: 0.5, y: 0.5, visible: true, tsUs: 1 });
      await expect(async () => {
        await host.cursor(grant.viewerId, centre);
        await expect(drawn).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });

      // a tap moves the pointer to where it landed, then clicks there
      let mark = lastSeq();
      const quarter = at(0.25, 0.5);
      await page.touchscreen.tap(quarter.x, quarter.y);
      await expect.poll(() => buttons(mark)).toEqual(['0:down', '0:up']);
      const tapped = after(mark);
      const moved = tapped.slice(0, tapped.findIndex((m) => m.t === 'b')).filter((m) => m.t === 'm').at(-1);
      expect(Number(moved?.x)).toBeCloseTo(0.25, 2);
      expect(Number(moved?.y)).toBeCloseTo(0.5, 2);
      const pointer = (await drawn.boundingBox())!;
      expect(Math.abs(pointer.x - quarter.x)).toBeLessThanOrEqual(2);

      // a tap on the bars around the picture clicks nothing, as a mouse there does not
      mark = lastSeq();
      await page.touchscreen.tap(middleX(), picture.top - 40);
      await page.waitForTimeout(500);
      expect(after(mark)).toEqual([]);

      // stats closes the menu, so the menu never covers it, and the next tap elsewhere closes stats
      await bar.getByRole('button', { name: 'session controls' }).tap();
      await menu.getByRole('button', { name: 'latency stats' }).tap();
      await expect(menu).toHaveCount(0);
      const glance = page.getByRole('complementary', { name: 'latency breakdown' });
      await expect(glance).toBeVisible();
      await test.info().attach('stats', { body: await page.screenshot(), contentType: 'image/png' });
      mark = lastSeq();
      // on the bars under the picture, so the tap that closes it sends the machine nothing
      await page.touchscreen.tap(middleX(), picture.top + picture.height + 40);
      await expect(glance).toHaveCount(0);
      expect(after(mark)).toEqual([]);

      // two fingers tapped together are a right-click
      mark = lastSeq();
      await touch('touchStart', [at(0.3, 0.5), at(0.6, 0.5)]);
      await touch('touchEnd', []);
      await expect.poll(() => buttons(mark)).toEqual(['2:down', '2:up']);

      // two fingers moving up together scroll, and what is under them follows them
      mark = lastSeq();
      const [left, right] = [at(0.4, 0.7), at(0.6, 0.7)];
      await touch('touchStart', [left, right]);
      for (const rise of [10, 20, 30, 40]) {
        await touch('touchMove', [{ x: left.x, y: left.y - rise }, { x: right.x, y: right.y - rise }]);
      }
      await touch('touchEnd', []);
      await expect
        .poll(() => after(mark).filter((m) => m.t === 'w').reduce((sum, m) => sum + Number(m.dy), 0))
        .toBeGreaterThan(0);
      expect(buttons(mark)).toEqual([]);

      // a pinch zooms the picture here and sends the machine nothing; fit puts it back
      mark = lastSeq();
      const middle = at(0.5, 0.5);
      await touch('touchStart', [{ x: middle.x - 20, y: middle.y }, { x: middle.x + 20, y: middle.y }]);
      for (const spread of [30, 45, 60, 80]) {
        await touch('touchMove', [{ x: middle.x - spread, y: middle.y }, { x: middle.x + spread, y: middle.y }]);
      }
      await touch('touchEnd', []);
      await expect(video).toHaveCSS('transform', /^matrix\(4, 0, 0, 4,/);
      expect(after(mark).filter((m) => m.t !== 'm')).toEqual([]);
      await test.info().attach('pinched', { body: await page.screenshot(), contentType: 'image/png' });

      // zoomed in, two fingers moving together pan the picture and still send the machine nothing
      // the transform's last value: its vertical offset
      const panY = async () =>
        Number((await video.evaluate((node) => getComputedStyle(node).transform)).match(/[-\d.]+(?=\)$)/)?.[0]);
      const before = await panY();
      mark = lastSeq();
      await touch('touchStart', [{ x: middle.x - 30, y: middle.y }, { x: middle.x + 30, y: middle.y }]);
      // 20 px, well inside the ~40 px the 4x picture can move before its edge
      for (const drop of [5, 10, 15, 20]) {
        await touch('touchMove', [{ x: middle.x - 30, y: middle.y + drop }, { x: middle.x + 30, y: middle.y + drop }]);
      }
      await touch('touchEnd', []);
      await expect.poll(panY).toBeCloseTo(before + 20, 0);
      await expect(video).toHaveCSS('transform', /^matrix\(4, 0, 0, 4,/);
      expect(after(mark).filter((m) => m.t !== 'm')).toEqual([]);
      await page.getByRole('button', { name: 'fit', exact: true }).tap();
      await expect(video).toHaveCSS('transform', 'none');

      // the host's own pointer shape, hot spot at its corner, which the magnifier draws magnified
      const shape = JSON.stringify({ t: 'cshape', id: 1, hotX: 0, hotY: 0, w: 12, h: 18, scale: 1, dpi: 96, png: ONE_PIXEL_PNG });
      await expect(async () => {
        await host.cursor(grant.viewerId, shape);
        await expect(drawn).toHaveAttribute('src', /^data:image\/png/, { timeout: 1_000 });
      }).toPass({ timeout: 15_000 });

      // a hold brings the magnifier up; the lift clicks where the finger slid to
      mark = lastSeq();
      const aim = at(0.7, 0.4);
      await touch('touchStart', [aim]);
      const magnifier = page.getByTestId('swoop-magnifier');
      await expect(magnifier).toBeVisible();
      const loupePointer = (await magnifier.locator('img').boundingBox())!;
      expect([loupePointer.width, loupePointer.height]).toEqual([24, 36]);
      await touch('touchMove', [{ x: aim.x + 12, y: aim.y }]);
      await test.info().attach('magnifier', { body: await page.screenshot(), contentType: 'image/png' });
      await touch('touchEnd', []);
      await expect(magnifier).toHaveCount(0);
      await expect.poll(() => buttons(mark)).toEqual(['0:down', '0:up']);
      // drawn where the lift clicked, measured against the picture as it is after fit, not as it was zoomed
      const lifted = (await drawn.boundingBox())!;
      expect(Math.abs(lifted.x - (aim.x + 12))).toBeLessThanOrEqual(2);
      expect(Math.abs(lifted.y - aim.y)).toBeLessThanOrEqual(2);

      // a tap, then a second touch that drags: a press of its own, clear of the 4 px in which a
      // machine counts a double-click, held to the lift. the same whether the finger moves at once
      // or rests first
      for (const rest of [0, 600]) {
        // past the last tap's reach, so the first of these starts a pair of its own
        await page.waitForTimeout(500);
        mark = lastSeq();
        const header = at(0.3, 0.3);
        await touch('touchStart', [header]);
        await touch('touchEnd', []);
        await touch('touchStart', [header]);
        await page.waitForTimeout(rest);
        await expect(magnifier).toHaveCount(0);
        for (const travel of [20, 40, 60]) await touch('touchMove', [{ x: header.x + travel, y: header.y + travel / 2 }]);
        await touch('touchEnd', []);
        await expect.poll(() => buttons(mark)).toEqual(['0:down', '0:up', '0:down', '0:up']);

        const sent = after(mark);
        const [click, , press, lift] = sent.flatMap((m, i) => (m.t === 'b' ? [i] : []));
        const placed = (before: number) => {
          const { x, y } = sent.slice(0, before).filter((m) => m.t === 'm').at(-1)!;
          return { x: Number(x) * 640, y: Number(y) * 360 };
        };
        const [tapSpot, grip, drop] = [placed(click), placed(press), placed(lift)];
        expect(Math.abs(grip.x - tapSpot.x)).toBeGreaterThan(8);
        expect(Math.abs(grip.x - tapSpot.x)).toBeLessThan(16);
        expect(Math.abs(grip.y - tapSpot.y)).toBeLessThan(1);
        // what is held goes as far as the finger did
        expect(Math.abs(drop.x - grip.x - (60 / picture.width) * 640)).toBeLessThan(2);
        expect(Math.abs(drop.y - grip.y - (30 / picture.height) * 360)).toBeLessThan(2);
      }

      // the keys menu: a row a finger can hit for each combination, named for what it does
      mark = lastSeq();
      await bar.getByRole('button', { name: 'session controls' }).tap();
      await page.getByRole('dialog').getByRole('button', { name: 'send a key combination' }).tap();
      const combinations = page.getByRole('menu');
      await expect(combinations.getByRole('menuitem', { name: /^task manager/ })).toBeVisible();
      await test.info().attach('keys menu', { body: await page.screenshot(), contentType: 'image/png' });
      // polled: the menu zooms open
      for (const item of await combinations.getByRole('menuitem').all()) {
        await expect.poll(async () => (await item.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      await combinations.getByRole('menuitem', { name: /^task manager/ }).tap();
      await expect(combinations).toHaveCount(0);
      // the bar's menu goes too, off the picture the key just changed
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect
        .poll(() => keys(mark))
        .toEqual(['ControlLeft:down', 'ShiftLeft:down', 'Escape:down', 'Escape:up', 'ShiftLeft:up', 'ControlLeft:up']);

      // the phone keyboard, from the bar's menu, types on the machine as a us keyboard's keys
      await bar.getByRole('button', { name: 'session controls' }).tap();
      await page.getByRole('dialog').getByRole('button', { name: "type with this phone's keyboard" }).tap();
      const field = page.getByLabel('type on the machine');
      await expect(field).toBeFocused();
      const row = page.getByTestId('swoop-key-row');
      await expect(row).toBeVisible();
      // every key in reach at 390px, none scrolled away or cut off
      for (const key of await row.getByRole('button').all()) {
        const box = (await key.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
      }

      // the phone's keyboard comes up: chromium has none, so its visual viewport
      // shrinks the way a phone's does, the layout viewport staying as it was.
      // the picture moves up, centred between the bar and the key row, and the
      // field sits at the top, where no keyboard covers it. the window's own
      // height is another number again on some phones, and places nothing
      const keyboardPx = 300;
      const keyboardCovers = (px: number) =>
        page.evaluate((cover) => {
          const viewport = window.visualViewport!;
          const layout = document.documentElement.clientHeight;
          Object.defineProperty(viewport, 'height', { configurable: true, get: () => layout - cover });
          Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => layout + 56 });
          viewport.dispatchEvent(new Event('resize'));
        }, px);
      await keyboardCovers(keyboardPx);
      const barBox = (await bar.boundingBox())!;
      const barBottom = barBox.y + barBox.height;
      const rowEdges = async () => {
        const box = (await row.boundingBox())!;
        return { top: box.y, bottom: Math.round(box.y + box.height) };
      };
      await expect.poll(async () => (await rowEdges()).bottom).toBe(844 - keyboardPx);
      // no picture between the row and the keyboard, should the page be told it
      // ends higher than it does
      for (const below of [1, 56, 120]) {
        const y = 844 - keyboardPx + below;
        expect(await page.evaluate((at) => document.elementFromPoint(195, at)?.closest('[data-testid]')?.getAttribute('data-testid'), y)).toBe('swoop-key-row');
      }
      const rowTop = (await rowEdges()).top;
      // the video's box is the picture's, laid out in the middle of the area
      const pictureCentre = () =>
        video.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return box.top + box.height / 2;
        });
      await expect.poll(async () => Math.abs((await pictureCentre()) - (barBottom + rowTop) / 2)).toBeLessThanOrEqual(2);
      expect(Math.round((await field.boundingBox())!.y)).toBe(Math.round(barBottom));
      await test.info().attach('keyboard up', { body: await page.screenshot(), contentType: 'image/png' });

      // turned on its side and back with the keyboard up: the fit is worked out again each time
      await page.setViewportSize({ width: 844, height: 390 });
      await keyboardCovers(200);
      await page.setViewportSize({ width: 390, height: 844 });
      await keyboardCovers(keyboardPx);
      await expect.poll(async () => (await rowEdges()).bottom).toBe(844 - keyboardPx);
      await expect
        .poll(async () => Math.abs((await pictureCentre()) - (barBottom + (await rowEdges()).top) / 2))
        .toBeLessThanOrEqual(2);

      // chrome's own row of buttons, hidden for the keyboard and still taken off
      // the page's height: the key row sits on the keyboard, not that far above it
      await page.evaluate(() => {
        const brands = [{ brand: 'Chromium' }, { brand: 'Google Chrome' }];
        Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { mobile: true, brands } });
        // the page, the hidden row, and the strip with the site's name
        const between = document.documentElement.clientHeight + 48 + 29;
        Object.defineProperty(window.screen, 'availTop', { configurable: true, value: 0 });
        Object.defineProperty(window.screen, 'availHeight', { configurable: true, value: between });
      });
      await keyboardCovers(keyboardPx);
      await expect.poll(async () => (await rowEdges()).bottom).toBe(844 - keyboardPx + 48);
      await expect
        .poll(async () => Math.abs((await pictureCentre()) - (barBottom + (await rowEdges()).top) / 2))
        .toBeLessThanOrEqual(2);
      await test.info().attach('keyboard up, chrome buttons hidden', { body: await page.screenshot(), contentType: 'image/png' });

      await page.evaluate(() => {
        for (const held of [navigator, window.screen]) {
          for (const name of ['userAgentData', 'availTop', 'availHeight']) {
            delete (held as unknown as Record<string, unknown>)[name];
          }
        }
        const viewport = window.visualViewport!;
        delete (viewport as unknown as Record<string, unknown>).height;
        Object.defineProperty(window, 'innerHeight', {
          configurable: true,
          get: () => document.documentElement.clientHeight,
        });
        viewport.dispatchEvent(new Event('resize'));
      });
      mark = lastSeq();
      await page.keyboard.insertText('Hi!');
      await expect
        .poll(() => keys(mark))
        .toEqual([
          'ShiftLeft:down', 'KeyH:down', 'KeyH:up', 'ShiftLeft:up',
          'KeyI:down', 'KeyI:up',
          'ShiftLeft:down', 'Digit1:down', 'Digit1:up', 'ShiftLeft:up',
        ]);

      // the key row's ctrl stays down for the next key, lit until it goes
      mark = lastSeq();
      const ctrl = row.getByRole('button', { name: 'ctrl', exact: true });
      await ctrl.tap();
      await expect(ctrl).toHaveAttribute('aria-pressed', 'true');
      await expect(field).toBeFocused();
      await page.keyboard.insertText('c');
      await expect.poll(() => keys(mark)).toEqual(['ControlLeft:down', 'KeyC:down', 'KeyC:up', 'ControlLeft:up']);
      await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
      await test.info().attach('key row', { body: await page.screenshot(), contentType: 'image/png' });

      // two modifiers hold together for the next key, and a second tap lets one go
      mark = lastSeq();
      const alt = row.getByRole('button', { name: 'alt', exact: true });
      await ctrl.tap();
      await alt.tap();
      await page.keyboard.insertText('x');
      await expect
        .poll(() => keys(mark))
        .toEqual(['ControlLeft:down', 'AltLeft:down', 'KeyX:down', 'KeyX:up', 'ControlLeft:up', 'AltLeft:up']);
      mark = lastSeq();
      await alt.tap();
      await expect(alt).toHaveAttribute('aria-pressed', 'true');
      await alt.tap();
      await expect(alt).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(() => keys(mark)).toEqual(['AltLeft:down', 'AltLeft:up']);

      // one still lit when the keyboard goes, goes with it: nothing stays down on the machine
      mark = lastSeq();
      await ctrl.tap();
      await expect(ctrl).toHaveAttribute('aria-pressed', 'true');
      await row.getByRole('button', { name: 'hide the keyboard' }).tap();
      await expect(row).toHaveCount(0);
      await expect.poll(() => keys(mark)).toEqual(['ControlLeft:down', 'ControlLeft:up']);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }
  });
});

test.describe('two viewers on one machine, over the api', () => {

  test('the second joins the first one’s session, each holds a lease of its own, and one kill ends it', async ({
    page,
    browser,
  }) => {
    const operatorPage = page;
    const watcherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const watcherPage = await watcherContext.newPage();
    await signIn(operatorPage, operator, operatorSecret);
    await signIn(watcherPage, watcher);

    // the operator's mint carries the code as its proof; the watcher's needs none.
    const controlRes = await apiCall(operatorPage, 'POST', SESSIONS, {
      control: true,
      fp: fingerprint(1),
      clientCaps: CLIENT_CAPS,
      mfaProof: { code: await unspentTotp(operatorPage, operatorSecret) },
    });
    expect(controlRes.status, JSON.stringify(controlRes.body)).toBe(201);
    const control = controlRes.body.data as {
      sid: string;
      viewerId: string;
      ctl: boolean;
      expiresAt: number;
      continuity?: string;
    };
    expect(control.ctl).toBe(true);
    // a control grant carries the tab's continuity token, `<sid>.<secret>`;
    // it is what lets the same tab reconnect after hours without a new code.
    expect(control.continuity).toMatch(new RegExp(`^${control.sid}\\.[A-Za-z0-9_-]{43}$`));

    // one streamer serves every viewer of a machine: the watcher joins the
    // operator's session, with a viewer of its own, and the operator stays in it.
    const watchRes = await apiCall(watcherPage, 'POST', SESSIONS, {
      control: false,
      fp: fingerprint(2),
      clientCaps: CLIENT_CAPS,
    });
    expect(watchRes.status, JSON.stringify(watchRes.body)).toBe(201);
    const watch = watchRes.body.data as { sid: string; viewerId: string; ctl: boolean; joined: boolean };
    expect([watch.sid, watch.ctl, watch.joined]).toEqual([control.sid, false, true]);
    expect(watch.viewerId).not.toBe(control.viewerId);
    const shared = await readSession(operatorPage, control.sid);
    expect(shared.state).not.toBe('ended');
    expect((shared.viewers as Array<{ uid: string; ctl: boolean }>).map((v) => [v.uid, v.ctl])).toEqual([
      [operator.uid, true],
      [watcher.uid, false],
    ]);

    // an offline machine is refused once the gate and the ceremony have passed.
    const offline = await apiCall(operatorPage, 'POST', `/api/sites/${SITE_ID}/machines/${OFFLINE_ID}/swoop/sessions`, {
      control: true,
      fp: fingerprint(3),
      clientCaps: CLIENT_CAPS,
      // inside the step-up window a control mint needs no new code, but a
      // proof that is present is verified, so it is a fresh one.
      mfaProof: { code: await unspentTotp(operatorPage, operatorSecret) },
    });
    expect(offline.status, JSON.stringify(offline.body)).toBe(409);

    // a lease renews for its own viewer, bound to the fingerprint it was
    // minted with, and for nobody else's session.
    const renew = await apiCall(operatorPage, 'POST', `${SESSIONS}/${control.sid}/lease`, {
      viewerId: control.viewerId,
      fp: fingerprint(1),
    });
    expect(renew.status, JSON.stringify(renew.body)).toBe(200);
    const renewed = renew.body.data as { expiresAt: number; viewerJwt: string };
    expect(renewed.expiresAt).toBeGreaterThanOrEqual(control.expiresAt);
    expect(renewed.viewerJwt.split('.')).toHaveLength(3);

    // the token carries the fingerprint that was presented: the host is the
    // one that checks it against the peer's dtls certificate, so a renewal
    // with another browser's fingerprint mints a token that browser cannot use.
    const claims = (token: string) =>
      JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { fp: string; sid: string };
    expect(claims(renewed.viewerJwt).fp).toBe(fingerprint(1));
    const otherFp = await apiCall(operatorPage, 'POST', `${SESSIONS}/${control.sid}/lease`, {
      viewerId: control.viewerId,
      fp: fingerprint(9),
    });
    expect(otherFp.status, JSON.stringify(otherFp.body)).toBe(200);
    expect(claims((otherFp.body.data as { viewerJwt: string }).viewerJwt).fp).toBe(fingerprint(9));

    const notMine = await apiCall(watcherPage, 'POST', `${SESSIONS}/${control.sid}/lease`, {
      viewerId: control.viewerId,
      fp: fingerprint(1),
    });
    expect(notMine.status).toBeGreaterThanOrEqual(400);

    // a watcher cannot kill; the operator's kill ends the session for both.
    const watcherKill = await apiCall(watcherPage, 'POST', KILL, {});
    expect(watcherKill.status).toBe(403);
    const kill = await apiCall(operatorPage, 'POST', KILL, {});
    expect(kill.status, JSON.stringify(kill.body)).toBe(200);

    expect((await readSession(operatorPage, control.sid)).state).toBe('ended');
    for (const [viewerPage, viewerId, fp] of [
      [operatorPage, control.viewerId, fingerprint(1)],
      [watcherPage, watch.viewerId, fingerprint(2)],
    ] as const) {
      const afterKill = await apiCall(viewerPage, 'POST', `${SESSIONS}/${control.sid}/lease`, { viewerId, fp });
      expect(afterKill.status).toBeGreaterThanOrEqual(400);
    }

    await watcherContext.close();
  });

  test('an api key is refused a session and a kill, whatever its scope', async ({ request }) => {
    const key = await mintApiKey({
      ownerUid: operator.uid,
      name: `swoop-${SUFFIX}`,
      scopes: [
        { resource: 'site', id: SITE_ID, permissions: ['read', 'write', 'admin'] },
        { resource: 'machine', id: MACHINE_ID, permissions: ['read', 'write'] },
      ],
    });
    try {
      const headers = { Authorization: `Bearer ${key.rawKey}`, 'Content-Type': 'application/json' };
      for (const control of [true, false]) {
        const res = await request.post(SESSIONS, {
          headers,
          data: { control, fp: fingerprint(4), clientCaps: CLIENT_CAPS },
        });
        const body = (await res.json()) as { code?: string };
        expect([res.status(), body.code], JSON.stringify(body)).toEqual([403, 'api_key_not_permitted']);
      }
      const kill = await request.post(KILL, { headers, data: {} });
      const body = (await kill.json()) as { code?: string };
      expect([kill.status(), body.code], JSON.stringify(body)).toEqual([403, 'api_key_not_permitted']);
    } finally {
      await revokeApiKey(key);
    }
  });
});

test.describe('machine scope', () => {
  const SCOPE_IN = `mach-scope-in-${SUFFIX}`;
  const SCOPE_OUT = `mach-scope-out-${SUFFIX}`;
  const SCOPE_NARROWED = `mach-scope-narrowed-${SUFFIX}`;
  const NO_ACCESS = 'machine not found or no access';

  let scopedController: TestUser;
  let scopedControllerSecret = '';
  let scopedAdmin: TestUser;
  let scopedAdminSecret = '';
  let narrowingOperator: TestUser;
  let narrowingOperatorSecret = '';
  let scopedWatcher: TestUser;
  let wholeAdmin: TestUser;

  const memberRow = (uid: string) => getAdminDb().doc(`sites/${SITE_ID}/members/${uid}`);

  /** `users/{uid}/swoop_step_up/{binding}`'s id, as `stepUpMachineBinding` in lib/swoop/policy.server.ts makes it. */
  const stepUpBinding = (uid: string, machineId: string): string =>
    crypto.createHash('sha256').update(`${uid}/${SITE_ID}/${machineId}`).digest('hex').slice(0, 32);

  /** the machine's menu on the dashboard: it portals out of the card, and opens by keyboard so a settling card picks nothing. */
  async function machineMenu(page: Page, machineId: string): Promise<Locator> {
    await page.goto('/dashboard');
    const card = page.getByTestId('machine-card').filter({ hasText: machineId });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByTestId('machine-context-menu-trigger').focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    return menu;
  }

  test.beforeAll(async () => {
    // no monitors, so no hardware subdoc outlives the cleanup
    for (const machineId of [SCOPE_IN, SCOPE_OUT, SCOPE_NARROWED]) {
      await seedMachine(SITE_ID, machineId, { monitorCount: 0 });
    }
    // seedMachine writes without merge, so the swoop field lands after it: the dashboard offers swoop only where it streams
    await getAdminDb().doc(`sites/${SITE_ID}/machines/${SCOPE_IN}`).set({ capabilities: { swoop: 1 } }, { merge: true });

    // one commit, as the seeding at the top of the file
    const people = getAdminDb().batch();
    const controller = await seedTotpUser(`scope-ctl-${SUFFIX}`, people);
    scopedController = controller.user;
    scopedControllerSecret = controller.secret;
    await grantMembership(SITE_ID, scopedController.uid, 'member', { swoop: 'control', machineIds: [SCOPE_IN] }, people);

    const admin = await seedTotpUser(`scope-admin-${SUFFIX}`, people);
    scopedAdmin = admin.user;
    scopedAdminSecret = admin.secret;
    await grantMembership(SITE_ID, scopedAdmin.uid, 'admin', { machineIds: [SCOPE_IN] }, people);

    const narrowing = await seedTotpUser(`scope-narrowing-${SUFFIX}`, people);
    narrowingOperator = narrowing.user;
    narrowingOperatorSecret = narrowing.secret;
    await grantMembership(SITE_ID, narrowingOperator.uid, 'admin', undefined, people);

    // no second factor. `sites: []`, so this site is their only one and the picker and the dashboard open on it
    scopedWatcher = { ...dedicatedUser('member', `scope-watcher-${SUFFIX}`), sites: [] };
    await seedUser(scopedWatcher, people);
    await grantMembership(SITE_ID, scopedWatcher.uid, 'member', { machineIds: [SCOPE_IN] }, people);
    wholeAdmin = { ...dedicatedUser('member', `scope-whole-${SUFFIX}`), sites: [] };
    await seedUser(wholeAdmin, people);
    await grantMembership(SITE_ID, wholeAdmin.uid, 'admin', undefined, people);
    await people.commit();
  });

  test.afterAll(async () => {
    const db = getAdminDb();
    for (const machineId of [SCOPE_IN, SCOPE_OUT, SCOPE_NARROWED]) {
      const machine = db.doc(`sites/${SITE_ID}/machines/${machineId}`);
      // the sessions, the queued commands, and the revocation a kill writes beside them
      for (const sub of ['swoop_sessions', 'commands', 'swoop_step_up_revocations']) {
        for (const doc of await machine.collection(sub).listDocuments()) await doc.delete();
      }
      await machine.delete();
    }
    for (const user of [scopedController, scopedAdmin, narrowingOperator, scopedWatcher, wholeAdmin]) {
      await memberRow(user.uid).delete();
      // seedTotpUser's people are members of site-A too
      await db.doc(`sites/site-A/members/${user.uid}`).delete();
      await db.doc(`users/${user.uid}`).delete();
      await getAdminAuth().deleteUser(user.uid);
    }
  });

  test('a scoped watcher sees only their machine, and is refused another before any ceremony', async ({ page }) => {
    await signIn(page, scopedWatcher);
    await page.goto('/swoop');
    await expect(page.getByTestId('swoop-picker-site')).toContainText(`Swoop ${SUFFIX}`);
    await expect(page.getByTestId(`swoop-picker-machine-${SCOPE_IN}`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('swoop-picker-grid').getByRole('listitem')).toHaveCount(1);
    await expect(page.getByTestId(`swoop-picker-machine-${SCOPE_OUT}`)).toHaveCount(0);

    const granted = nextGrant(page, SCOPE_IN);
    await page.goto(`/swoop/${SITE_ID}/${SCOPE_IN}`);
    const grant = await granted;
    expect(grant.ctl).toBe(false);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText(/view only/i)).toBeVisible();
    const ended = page.waitForResponse(
      (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: /end session/i }).click();
    expect((await ended).status()).toBe(200);

    // the wrapper's 404, the same as for a machine that does not exist: final, with the way back
    const seen = recordSwoopResponses(page);
    const asked = `POST /sites/${SITE_ID}/machines/${SCOPE_OUT}/swoop/sessions`;
    const refused = page.waitForResponse(
      (r) => r.url().endsWith(`/machines/${SCOPE_OUT}/swoop/sessions`) && r.request().method() === 'POST',
      { timeout: 45_000 },
    );
    await page.goto(`/swoop/${SITE_ID}/${SCOPE_OUT}`);
    const refusal = await refused;
    const problem = (await refusal.json()) as { code?: string; detail?: string };
    expect([refusal.status(), problem.code, problem.detail]).toEqual([404, 'not_found', NO_ACCESS]);
    await expect(alertLine(page)).toContainText(NO_ACCESS, { timeout: 20_000 });
    await expect(alertLine(page).getByRole('link', { name: 'back to dashboard' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('this machine has left the site.')).toHaveCount(0);

    // the retry ladder's first rungs fall inside this wait, so a refusal that was not final would have asked again
    await page.waitForTimeout(5_000);
    expect(seen.filter((line) => line.startsWith(`${asked} `))).toEqual([`${asked} 404`]);
    await expect(page.getByText(/reconnecting in/)).toHaveCount(0);
  });

  test('a scoped member set to control takes control of their machine, through a host, and nothing else', async ({
    page,
    browser,
  }) => {
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: SCOPE_IN });
    try {
      // a fresh sign-in is the step-up, so control comes without a dialog.
      await signIn(page, scopedController, scopedControllerSecret, { fresh: true });
      const granted = nextGrant(page, SCOPE_IN);
      await page.goto(`/swoop/${SITE_ID}/${SCOPE_IN}`);
      const grant = await granted;
      expect(grant.ctl).toBe(true);
      await expectHostPicture(page);
      await expect
        .poll(() => host.leases)
        .toEqual([{ viewer: grant.viewerId, sid: grant.sid, uid: scopedController.uid, ctl: true }]);
      await expect(page.getByText(/view only/i)).toHaveCount(0);

      // control is the machine's to give; the site's session list and the kill stay with the whole site
      const list = await apiCall(page, 'GET', `/api/sites/${SITE_ID}/swoop/sessions`);
      expect([list.status, list.body.code], JSON.stringify(list.body)).toEqual([403, 'capability_missing']);
      const killOut = await apiCall(page, 'POST', `/api/sites/${SITE_ID}/machines/${SCOPE_OUT}/swoop/kill`, {});
      expect([killOut.status, killOut.body.code, killOut.body.detail], JSON.stringify(killOut.body)).toEqual([
        404,
        'not_found',
        NO_ACCESS,
      ]);
      const killIn = await apiCall(page, 'POST', `/api/sites/${SITE_ID}/machines/${SCOPE_IN}/swoop/kill`, {});
      expect([killIn.status, killIn.body.code], JSON.stringify(killIn.body)).toEqual([403, 'capability_missing']);

      const ended = page.waitForResponse(
        (r) => r.url().includes(`/swoop/sessions/${grant.sid}`) && r.request().method() === 'DELETE',
      );
      await page.getByRole('button', { name: /end session/i }).click();
      expect((await ended).status()).toBe(200);
      expect(host.problems).toEqual([]);
    } finally {
      await host.stop();
    }

    // still inside the sign-in's five minutes, which would open a window on any machine that
    // reached the step-up: the one for their machine is there, and none for the other, so the
    // scope refused before the ceremony was looked at
    await page.goto(`/swoop/${SITE_ID}/${SCOPE_OUT}`);
    await expect(alertLine(page)).toContainText(NO_ACCESS, { timeout: 20_000 });
    const windows = getAdminDb().collection(`users/${scopedController.uid}/swoop_step_up`);
    expect((await windows.doc(stepUpBinding(scopedController.uid, SCOPE_IN)).get()).exists).toBe(true);
    expect((await windows.doc(stepUpBinding(scopedController.uid, SCOPE_OUT)).get()).exists).toBe(false);
  });

  test('a scoped admin takes control after the step-up dialog, sees names but no email, and holds nothing site-wide', async ({
    page,
    browser,
  }) => {
    // the sign-in is dated back, so the step-up asks
    await signIn(page, scopedAdmin, scopedAdminSecret);
    const seen = recordSwoopResponses(page);
    const minted = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/machines/${SCOPE_IN}/swoop/sessions`) &&
        r.request().method() === 'POST' &&
        r.status() === 201,
      { timeout: 45_000 },
    ).catch(() => null);
    await page.goto(`/swoop/${SITE_ID}/${SCOPE_IN}`);

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await dialog.getByPlaceholder('6-digit code').fill(await unspentTotp(page, scopedAdminSecret));
    await dialog.getByRole('button', { name: /^confirm$/i }).click();
    const mintResponse = await minted;
    expect(mintResponse, `swoop responses seen: ${seen.join(' | ')}`).not.toBeNull();
    const grant = ((await mintResponse!.json()) as { data: { sid: string; ctl: boolean } }).data;
    expect(grant.ctl).toBe(true);
    await expect(dialog).toBeHidden();
    const record = await readSession(page, grant.sid, SCOPE_IN);
    expect((record.viewers as Array<{ uid: string; ctl: boolean }>).map((v) => [v.uid, v.ctl])).toEqual([
      [scopedAdmin.uid, true],
    ]);

    // an admin of the whole site joins to watch, over the api, so the session has someone else in it
    const sessionsPath = `/api/sites/${SITE_ID}/machines/${SCOPE_IN}/swoop/sessions`;
    const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const other = await otherContext.newPage();
      await signIn(other, wholeAdmin);
      const joinRes = await apiCall(other, 'POST', sessionsPath, {
        control: false,
        fp: fingerprint(5),
        clientCaps: CLIENT_CAPS,
      });
      expect(joinRes.status, JSON.stringify(joinRes.body)).toBe(201);
      const joined = joinRes.body.data as { sid: string; viewerId: string };
      expect(joined.sid).toBe(grant.sid);

      // names go to everyone seated; an email only to a whole-site owner or admin, and kick with it
      type NamedViewer = { uid: string; displayName?: string; email?: string; kickable?: boolean };
      const asScoped = (await readSession(page, grant.sid, SCOPE_IN)).viewers as NamedViewer[];
      expect(asScoped.map((v) => [v.uid, v.displayName, v.email, v.kickable])).toEqual([
        [scopedAdmin.uid, scopedAdmin.displayName, undefined, false],
        [wholeAdmin.uid, wholeAdmin.displayName, undefined, false],
      ]);
      const asWhole = (await readSession(other, grant.sid, SCOPE_IN)).viewers as NamedViewer[];
      expect(asWhole.map((v) => [v.uid, v.email, v.kickable])).toEqual([
        [scopedAdmin.uid, scopedAdmin.email, true],
        [wholeAdmin.uid, wholeAdmin.email, false],
      ]);

      // the session list, kill and kick are the whole site's, which an admin limited to some machines is not
      for (const [method, path, body] of [
        ['GET', `/api/sites/${SITE_ID}/swoop/sessions`, undefined],
        ['POST', `/api/sites/${SITE_ID}/machines/${SCOPE_IN}/swoop/kill`, {}],
        ['POST', `${sessionsPath}/${grant.sid}/kick`, { viewerId: joined.viewerId }],
      ] as const) {
        const res = await apiCall(page, method, path, body);
        expect([res.status, res.body.code], `${method} ${path}: ${JSON.stringify(res.body)}`).toEqual([
          403,
          'capability_missing',
        ]);
      }
      const wholeList = await apiCall(other, 'GET', `/api/sites/${SITE_ID}/swoop/sessions`);
      expect(wholeList.status, JSON.stringify(wholeList.body)).toBe(200);
      const wholeKill = await apiCall(other, 'POST', `/api/sites/${SITE_ID}/machines/${SCOPE_IN}/swoop/kill`, {});
      expect(wholeKill.status, JSON.stringify(wholeKill.body)).toBe(200);
      expect((await readSession(page, grant.sid, SCOPE_IN)).state).toBe('ended');
    } finally {
      await otherContext.close();
    }
  });

  // a narrowing takes a machine out of someone's scope. the machine has one streamer and no way
  // to drop one viewer, so it ends the session for everyone in it, as a removal does, and
  // everyone comes back: the api decides what each may do now.
  test('narrowing a member ends the whole session on the machine that left their scope, and the other comes back in control', async ({
    page,
    browser,
  }) => {
    // the watcher reaches this machine until the narrowing below takes it away
    await memberRow(scopedWatcher.uid).set({ machineIds: [SCOPE_IN, SCOPE_NARROWED] }, { merge: true });
    const host = await FakeSwoopHost.start({ browser, viewer: page, siteId: SITE_ID, machineId: SCOPE_NARROWED });
    const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const other = await otherContext.newPage();
      await host.addViewer(other);
      await signIn(page, narrowingOperator, narrowingOperatorSecret, { fresh: true });
      await signIn(other, scopedWatcher);

      const firstGrant = nextGrant(page, SCOPE_NARROWED);
      await page.goto(`/swoop/${SITE_ID}/${SCOPE_NARROWED}`);
      const first = await firstGrant;
      expect(first.ctl).toBe(true);
      await expectHostPicture(page);
      const joinGrant = nextGrant(other, SCOPE_NARROWED);
      await other.goto(`/swoop/${SITE_ID}/${SCOPE_NARROWED}`);
      const joined = await joinGrant;
      expect([joined.sid, joined.ctl]).toEqual([first.sid, false]);
      await expectHostPicture(other);

      const rejoined = nextGrant(page, SCOPE_NARROWED);
      // the narrowed member comes back on the ladder like everyone else, and the scope turns them away
      const refused = other.waitForResponse(
        (r) => r.url().endsWith(`/machines/${SCOPE_NARROWED}/swoop/sessions`) && r.request().method() === 'POST',
        { timeout: 45_000 },
      );
      const narrowed = await apiCall(
        page,
        'PATCH',
        `/api/sites/${SITE_ID}/members/${scopedWatcher.uid}`,
        { machineIds: [SCOPE_IN] },
        { 'Idempotency-Key': `swoop-narrow-${SUFFIX}` },
      );
      expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);

      // the record ends at once, not one seat a lease later. the ~2 s to the viewers is the
      // signal worker's broadcast, which this rig lacks: here the queued kill reaches the host.
      await expect
        .poll(
          async () => {
            const record = await readSession(page, first.sid, SCOPE_NARROWED);
            return [record.state, record.endReason, record.endedFor];
          },
          { timeout: 5_000 },
        )
        .toEqual(['ended', 'revoked', scopedWatcher.uid]);

      const refusal = await refused;
      const problem = (await refusal.json()) as { code?: string; detail?: string };
      expect([refusal.status(), problem.code, problem.detail]).toEqual([404, 'not_found', NO_ACCESS]);
      await expect(other.getByText('your access to this machine was removed.')).toBeVisible({ timeout: 20_000 });
      await expect(other.getByText('this machine has left the site.')).toHaveCount(0);

      // the operator was not narrowed: a new session, control and all, with no dialog and no final notice
      const next = await rejoined;
      expect(next.sid).not.toBe(first.sid);
      expect(next.ctl).toBe(true);
      await expectHostPicture(page);
      await expect(page.getByText('this session was ended from elsewhere.')).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(host.problems).toEqual([]);
    } finally {
      await otherContext.close();
      await host.stop();
    }
  });

  test('a scoped member set to no swoop gets the screenshot on their machine, and swoop once they may watch', async ({
    page,
  }) => {
    // a heartbeat over five minutes old reads as offline, and an offline machine offers no screen
    await getAdminDb()
      .doc(`sites/${SITE_ID}/machines/${SCOPE_IN}`)
      .set({ lastHeartbeat: Math.floor(Date.now() / 1000) }, { merge: true });
    await memberRow(scopedWatcher.uid).set({ swoop: 'none' }, { merge: true });
    await signIn(page, scopedWatcher);

    const none = await machineMenu(page, SCOPE_IN);
    await expect(none.getByTestId('machine-context-menu-screenshot')).toBeVisible();
    await expect(none.getByTestId('machine-context-menu-swoop')).toHaveCount(0);
    await expect(none.getByTestId('machine-context-menu-swoop-off')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // the same person on the same machine, set to watch
    await memberRow(scopedWatcher.uid).set({ swoop: 'view' }, { merge: true });
    const watch = await machineMenu(page, SCOPE_IN);
    await expect(watch.getByTestId('machine-context-menu-swoop')).toBeVisible();
  });
});

/**
 * the step-up asks only for the factors the account holds, and a refused
 * answer is said in the dialog, which stays open for another: never a page
 * whose only way on is back to the dashboard. each account and machine is its
 * own, so no spec spends a code or a seat another needs.
 */
test.describe('the step-up asks only for what the account holds', () => {
  const TOTP_ID = `mach-factors-totp-${SUFFIX}`;
  const PASSKEY_ID = `mach-factors-passkey-${SUFFIX}`;
  const BOTH_ID = `mach-factors-both-${SUFFIX}`;
  const REAL_PASSKEY_ID = `mach-factors-real-passkey-${SUFFIX}`;
  const NONE_ID = `mach-factors-none-${SUFFIX}`;
  const SPENT_ID = `mach-factors-spent-${SUFFIX}`;
  const hash = (code: string) => crypto.createHash('sha256').update(code).digest('hex');

  test.beforeAll(async () => {
    for (const id of [TOTP_ID, PASSKEY_ID, BOTH_ID, REAL_PASSKEY_ID, NONE_ID, SPENT_ID]) {
      await seedMachine(SITE_ID, id, { displayName: `factors box ${id}` });
    }
  });

  /** an admin of the site holding exactly these factors and backup codes, and its authenticator secret. */
  async function seedAdmin(
    tag: string,
    factors: { totp: boolean; passkeys: number },
    codes = ['ABCDEF12', 'BCDEF123'],
  ) {
    const user = await seedDedicatedUser(dedicatedUser('member', `swoop-factors-${tag}-${SUFFIX}`));
    const secret = authenticator.generateSecret();
    await getAdminDb()
      .collection('users')
      .doc(user.uid)
      .set(
        {
          mfaEnrolled: true,
          requiresMfaSetup: false,
          ...(factors.totp ? { mfaSecret: secret } : {}),
          mfaFactors: { ...factors, backupCodes: codes.length },
          backupCodes: codes.map(hash),
        },
        { merge: true },
      );
    await grantMembership(SITE_ID, user.uid, 'admin');
    return { user, secret };
  }

  /** the dialog's own error line. */
  const dialogAlert = (dialog: Locator) => dialog.locator('p[role="alert"]');

  test('an authenticator-only account gets its code, no passkey; a wrong code is said in the dialog and the right one still works', async ({
    page,
  }) => {
    const { user, secret } = await seedAdmin('totp', { totp: true, passkeys: 0 });
    await signIn(page, user, secret);
    await page.goto(`/swoop/${SITE_ID}/${TOTP_ID}`);

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await expect(dialog.getByLabel('authenticator code')).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'use a backup code instead' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'use a passkey' })).toHaveCount(0);
    await expect(dialog.getByText('or enter a code')).toHaveCount(0);

    // a code one off the real one: the server refuses it, and the dialog says so in place
    const real = await unspentTotp(page, secret);
    const wrong = String((Number(real) + 1) % 1_000_000).padStart(6, '0');
    const refused = page.waitForResponse(
      (r) => r.url().endsWith(`/machines/${TOTP_ID}/swoop/sessions`) && r.request().method() === 'POST',
    );
    await dialog.getByLabel('authenticator code').fill(wrong);
    await dialog.getByRole('button', { name: 'confirm' }).click();
    expect((await refused).status()).toBe(400);
    await expect(dialogAlert(dialog)).toHaveText("that code didn't work. try again.");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('authenticator code')).toHaveValue('');
    await expect(dialog.getByLabel('authenticator code')).toBeFocused();
    // nothing settled behind it: no notice on the stage, so no dead end to land on
    await expect(page.locator('main p[role="alert"]')).toHaveCount(0);

    const minted = page.waitForResponse(
      (r) => r.url().endsWith(`/machines/${TOTP_ID}/swoop/sessions`) && r.request().method() === 'POST' && r.status() === 201,
      { timeout: 45_000 },
    );
    await dialog.getByLabel('authenticator code').fill(real);
    await dialog.getByRole('button', { name: 'confirm' }).click();
    expect(((await (await minted).json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: /end session/i }).click();
  });

  test('a passkey-only account is offered its passkey and a backup code, never an authenticator code, and a backup code takes control', async ({
    page,
  }) => {
    const { user } = await seedAdmin('passkey', { totp: false, passkeys: 1 });

    // the sign-in's second factor: the passkey, or a backup code behind its link
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await expect(page.getByPlaceholder('000000')).toHaveCount(0);
    await page.getByRole('button', { name: 'use a backup code instead' }).click();
    await page.getByPlaceholder('backup code').fill('ABCDEF12');
    await page.getByRole('button', { name: /^verify$/i }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
    await ageSignInCeremony(page);

    await page.goto(`/swoop/${SITE_ID}/${PASSKEY_ID}`);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await expect(dialog.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await expect(dialog.getByLabel('authenticator code')).toHaveCount(0);
    await expect(dialog.getByText('or enter a code')).toHaveCount(0);

    await dialog.getByRole('button', { name: 'use a backup code instead' }).click();
    await dialog.getByLabel('backup code').fill('ZZZZ9999');
    await dialog.getByRole('button', { name: 'confirm' }).click();
    await expect(dialogAlert(dialog)).toHaveText("that code didn't work. try again.");
    await expect(dialog).toBeVisible();

    const minted = page.waitForResponse(
      (r) => r.url().endsWith(`/machines/${PASSKEY_ID}/swoop/sessions`) && r.request().method() === 'POST' && r.status() === 201,
      { timeout: 45_000 },
    );
    await dialog.getByLabel('backup code').fill('BCDEF123');
    await dialog.getByRole('button', { name: 'confirm' }).click();
    expect(((await (await minted).json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: /end session/i }).click();
  });

  test('a passkey-only account takes control with its passkey', async ({ page }) => {
    // the credential comes from a real ceremony, as a seeded document has no private key,
    // and passkeys run only on WEBAUTHN_BASE_URL (helpers/webauthn.ts)
    const user = await seedDedicatedUser(dedicatedUser('member', `swoop-factors-real-passkey-${SUFFIX}`));
    await getAdminDb()
      .collection('users')
      .doc(user.uid)
      .set({ mfaEnrolled: false, requiresMfaSetup: true, mfaFactors: { totp: false, passkeys: 0 } }, { merge: true });
    await grantMembership(SITE_ID, user.uid, 'admin');
    // /login's autofill ceremony would answer itself from the authenticator
    await page.addInitScript(() => {
      const pkc = (globalThis as { PublicKeyCredential?: { isConditionalMediationAvailable?: () => Promise<boolean> } })
        .PublicKeyCredential;
      if (pkc) pkc.isConditionalMediationAvailable = () => Promise.resolve(false);
    });
    const virtual = await addVirtualAuthenticator(page);
    try {
      await page.goto(`${WEBAUTHN_BASE_URL}/login`);
      await page.getByLabel(/email/i).fill(user.email);
      await page.getByLabel(/password/i).first().fill(user.password);
      await page.getByRole('button', { name: /sign in with email/i }).click();
      await expect(page).toHaveURL(/\/setup-2fa/, { timeout: 20_000 });
      await page.getByRole('button', { name: /passkey/i }).first().click();
      await page.getByRole('button', { name: /^create passkey$/i }).click();
      await expect(page.getByText(/passkey added/i)).toBeVisible({ timeout: 20_000 });
      // the step has no skip: the footer's cancel leaves before the backup codes
      await page.getByRole('button', { name: /^cancel$/i }).click();
      await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
      await ageSignInCeremony(page, undefined, WEBAUTHN_BASE_URL);

      await page.goto(`${WEBAUTHN_BASE_URL}/swoop/${SITE_ID}/${REAL_PASSKEY_ID}`);
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
      await expect(dialog.getByLabel('authenticator code')).toHaveCount(0);
      // setup was left before its backup codes, so there are none to offer
      await expect(dialog.getByRole('button', { name: 'use a passkey' })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'use a backup code instead' })).toHaveCount(0);
      // the passkey is the only way in, so the dialog says what else there is
      await expect(dialog).toContainText(/create backup codes in account settings/i);

      const minted = page.waitForResponse(
        (r) => r.url().endsWith(`/machines/${REAL_PASSKEY_ID}/swoop/sessions`) && r.request().method() === 'POST' && r.status() === 201,
        { timeout: 45_000 },
      );
      await dialog.getByRole('button', { name: 'use a passkey' }).click();
      const grant = await minted;
      expect(grant.request().postDataJSON()).toHaveProperty('mfaProof.credential');
      expect(((await grant.json()) as { data: { ctl: boolean } }).data.ctl).toBe(true);
      await expect(dialog).toBeHidden();
      await page.getByRole('button', { name: /end session/i }).click();
    } finally {
      await virtual.remove().catch(() => undefined);
    }
  });

  test('an account with both gets the passkey and the code; cancelling offers the same confirmation again', async ({ page }) => {
    const { user, secret } = await seedAdmin('both', { totp: true, passkeys: 1 });
    await signIn(page, user, secret);
    await page.goto(`/swoop/${SITE_ID}/${BOTH_ID}`);

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await expect(dialog.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await expect(dialog.getByText('or enter a code')).toBeVisible();
    await expect(dialog.getByLabel('authenticator code')).toBeVisible();

    await dialog.getByRole('button', { name: 'cancel' }).click();
    await expect(dialog).toBeHidden();
    const notice = page.locator('p[role="alert"]').filter({ hasText: 'session ended' });
    await expect(notice.getByRole('button', { name: 'try again' })).toBeVisible();
    await notice.getByRole('button', { name: 'try again' }).click();
    await expect(page.getByRole('dialog')).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`/swoop/${SITE_ID}/${BOTH_ID}$`));
  });

  test('an authenticator account with no backup codes left is offered its code alone, at sign-in and at the step-up', async ({
    page,
  }) => {
    const { user, secret } = await seedAdmin('spent', { totp: true, passkeys: 0 }, []);

    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await expect(page.getByPlaceholder('000000')).toBeVisible();
    await expect(page.getByRole('button', { name: 'use backup code instead' })).toHaveCount(0);
    await page.getByPlaceholder('000000').fill(await unspentTotp(page, secret));
    await page.getByRole('button', { name: /^verify$/i }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
    await ageSignInCeremony(page);

    await page.goto(`/swoop/${SITE_ID}/${SPENT_ID}`);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(/confirm it.s you/i, { timeout: 20_000 });
    await expect(dialog.getByLabel('authenticator code')).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'use a backup code instead' })).toHaveCount(0);
  });

  test('a passkey-only account on the browser verify page gets its passkey and a backup code, never an authenticator code', async ({
    page,
  }) => {
    const { user } = await seedAdmin('verify-page', { totp: false, passkeys: 1 });
    await page.goto('/login');
    await page.getByLabel(/email/i).fill(user.email);
    await page.getByLabel(/password/i).first().fill(user.password);
    await page.getByRole('button', { name: /sign in with email/i }).click();
    await expect(page).toHaveURL(/\/verify-2fa/, { timeout: 20_000 });
    await page.getByRole('button', { name: 'use a backup code instead' }).click();
    await page.getByPlaceholder('backup code').fill('ABCDEF12');
    await page.getByRole('button', { name: /^verify$/i }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });

    await page.goto(`/swoop/${SITE_ID}/${PASSKEY_ID}/verify`);
    await expect(page.getByRole('heading', { name: `allow control of ${PASSKEY_ID}?` })).toBeVisible();
    await expect(page.getByRole('button', { name: 'use a passkey' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'enter a code instead' })).toHaveCount(0);
    await expect(page.getByLabel('authenticator code')).toHaveCount(0);
    await page.getByRole('button', { name: 'use a backup code instead' }).click();
    await expect(page.getByLabel('backup code')).toBeVisible();
  });

  test('an account with no second factor is sent to set one up, with nothing to enter', async ({ page }) => {
    const user = await seedDedicatedUser(dedicatedUser('member', `swoop-factors-none-${SUFFIX}`));
    await getAdminDb()
      .collection('users')
      .doc(user.uid)
      .set(
        { mfaEnrolled: false, requiresMfaSetup: false, mfaFactors: { totp: false, passkeys: 0, backupCodes: 0 } },
        { merge: true },
      );
    await grantMembership(SITE_ID, user.uid, 'admin');
    await signIn(page, user);

    await page.goto(`/swoop/${SITE_ID}/${NONE_ID}`);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('this account has none enrolled', { timeout: 20_000 });
    await expect(dialog.getByRole('link', { name: 'security settings' })).toHaveAttribute('href', '/setup-2fa');
    await expect(dialog.getByLabel(/code/)).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'use a passkey' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'confirm' })).toHaveCount(0);
  });
});
