import { test, expect, type Locator } from '../../helpers/test';
import type { DocumentData } from 'firebase-admin/firestore';
import { getAdminDb } from '../../helpers/emulator';
import { roleState } from '../../helpers/roles';
import { seedInstallerLatest, seedLogEvents } from '../../helpers/coverageSeed';
import { seedMachine } from '../../helpers/seed';
import { attachPicture } from '../../helpers/picture';
import { expectSweepAtRest, expectSweepSize, sweepState, sweptContrast } from '../../helpers/sweep';

// Guards the button hover standard — hover once went dead on the logs toolbar
// when buttons overrode the shared style with a near-invisible `hover:bg-muted`.
// The sweep is asserted as geometry (see helpers/sweep.ts), without colour literals.
test.describe('button hover states', () => {
  test.use(roleState('admin'));

  test('outline toolbar buttons sweep their hover fill in on hover', async ({ page }) => {
    await seedLogEvents('site-A');
    await page.goto('/logs');
    await expect(page.getByRole('heading', { name: /^logs$/i })).toBeVisible();

    const buttons = [
      page.getByRole('button', { name: /search logs/i }),
      page.getByRole('button', { name: /show filters/i }),
    ];

    for (const button of buttons) {
      await expect(button).toBeVisible();
      await expectSweepAtRest(button, 'the toolbar button');

      await button.hover();
      await expectSweepSize(button, '100% 100%', 'sweep should cover the button on hover');

      // reset so the next button measures from its true resting state
      await page.mouse.move(0, 0);
      await expectSweepSize(button, '0% 100%', 'sweep should leave the button');
    }
  });
});

// a site's machine list: restart (row) and remove (row-destructive) sit in one
// cluster, so they hover alike: the same muted fill under the sweep, a glyph in
// the accent or the bright danger step. the report keeps pictures, dark and light
test.describe('row buttons hover alike', () => {
  test.use(roleState('admin'));

  const SITE_ID = 'site-A';
  const MACHINE_ID = 'e2e-row-buttons';

  test.beforeAll(() => seedMachine(SITE_ID, MACHINE_ID));
  test.afterAll(() => getAdminDb().collection('sites').doc(SITE_ID).collection('machines').doc(MACHINE_ID).delete());

  async function hovered(button: Locator, what: string) {
    await expectSweepAtRest(button, what);
    await button.hover();
    await expectSweepSize(button, '100% 100%', `${what} should sweep in`);
    return sweepState(button);
  }

  for (const scheme of ['dark', 'light'] as const) {
    test(`restart and remove share the muted fill under the sweep, ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/admin/sites/${SITE_ID}?section=machines`);
      const restart = page.getByRole('button', { name: `restart ${MACHINE_ID}`, exact: true });
      const remove = page.getByRole('button', { name: `remove ${MACHINE_ID}`, exact: true });
      await expect(remove).toBeVisible();
      const cluster = remove.locator('xpath=..');

      const restartHover = await hovered(restart, 'restart');
      await attachPicture(page, cluster, `row buttons, restart hovered, ${scheme}`);
      const removeHover = await hovered(remove, 'remove');
      expect(removeHover.color, 'remove takes the same fill as restart').toBe(restartHover.color);
      // a glyph, so the 3:1 of a graphic; danger-bright clears 4.5 here anyway
      await expect.poll(() => sweptContrast(remove), { message: 'the red glyph reads on the sweep' }).toBeGreaterThanOrEqual(3);
      await attachPicture(page, cluster, `row buttons, remove hovered, ${scheme}`);
    });
  }
});

// the admin side menu sweeps as every other control does: a row on hover and on
// keyboard focus, with no flat fill under it. the open page keeps its cyan tint
// and does not sweep, since cyan ink on the swept tint misses aa by day
test.describe('admin side menu hover', () => {
  test.use(roleState('superadmin'));

  for (const scheme of ['dark', 'light'] as const) {
    test(`a row sweeps on hover and keyboard focus, the open page does not, ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/admin/sites');
      const aside = page.locator('#admin-sidebar');
      const active = aside.getByRole('link', { name: 'sites', exact: true });
      const row = aside.getByRole('link', { name: 'installers', exact: true });
      await expect(active).toHaveAttribute('aria-current', 'page');
      await page.mouse.move(1000, 700);

      const rest = await expectSweepAtRest(row, 'the side menu row');
      await row.hover();
      await expectSweepSize(row, '100% 100%', 'the row sweeps in on hover');
      expect((await sweepState(row)).color, 'no flat fill under the sweep').toBe(rest.color);
      await attachPicture(page, aside, `admin side menu, row hovered, ${scheme}`);

      await page.mouse.move(1000, 700);
      await expectSweepSize(row, '0% 100%', 'the row sweeps out');
      await active.focus();
      await page.keyboard.press('Tab');
      await expect(row).toBeFocused();
      await expectSweepSize(row, '100% 100%', 'the row sweeps in on keyboard focus');

      await active.hover();
      expect((await sweepState(active)).image, 'the open page carries no sweep').toBe('none');
    });
  }
});

// a tinted button is a button.tsx variant, not a call site's hover:bg and hover:text:
// it sweeps over its resting fill and keeps its tint, at its hover step, on the sweep.
// outline's dark:hover:text once turned every tinted outline label white by night
test.describe('tinted buttons keep their tint on the sweep', () => {
  test.use(roleState('admin'));

  const SITE_ID = 'site-A';
  const MACHINE_ID = 'e2e-tinted-buttons';
  // above seedMachine's agent_version 2.9.0, so the update button shows
  const LATEST = '9.9.9';
  const latestRef = () => getAdminDb().collection('installer_metadata').doc('latest');
  let saved: DocumentData | undefined;

  test.beforeAll(async () => {
    saved = (await latestRef().get()).data();
    await seedLogEvents(SITE_ID);
    await seedMachine(SITE_ID, MACHINE_ID, { monitorCount: 0 });
    await seedInstallerLatest(undefined, undefined, LATEST);
  });
  // a semver latest would put the update button on every later spec's pages
  test.afterAll(async () => {
    const db = getAdminDb();
    await db.collection('installer_metadata').doc('data').collection('versions').doc(LATEST).delete();
    await (saved ? latestRef().set(saved) : latestRef().delete());
    await db.collection('sites').doc(SITE_ID).collection('machines').doc(MACHINE_ID).delete();
  });

  /** hovers a tinted button beside a neutral one: same sweep, no flat fill, a different label */
  async function expectKeepsTint(tinted: Locator, neutral: Locator, what: string) {
    const rest = await expectSweepAtRest(tinted, what);
    await tinted.hover();
    await expectSweepSize(tinted, '100% 100%', `${what} should sweep in`);
    expect((await sweepState(tinted)).color, `${what}: no flat fill under the sweep`).toBe(rest.color);
    await expect.poll(() => sweptContrast(tinted), { message: `${what} reads at aa on the sweep` }).toBeGreaterThanOrEqual(4.5);
    const ink = await tinted.evaluate((el) => getComputedStyle(el).color);
    await neutral.hover();
    await expectSweepSize(neutral, '100% 100%', `the neutral button beside ${what} should sweep in`);
    expect(ink, `${what} keeps its tint, not the neutral hover label`).not.toBe(await neutral.evaluate((el) => getComputedStyle(el).color));
  }

  for (const scheme of ['dark', 'light'] as const) {
    test(`the logs page's clear button stays red on the sweep, ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/logs');
      const clear = page.getByTestId('logs-clear');
      await expect(clear).toBeEnabled();
      await expectKeepsTint(clear, page.getByRole('button', { name: /show filters/i }), 'clear logs');
    });

    test(`the update button stays warm on the sweep, ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/deployments');
      const update = page.getByRole('button', { name: /^update owlette/ });
      await expect(update).toBeVisible();
      // the page header's, and the empty list's when there are no deployments
      await expectKeepsTint(update, page.getByRole('button', { name: /^new deployment$/i }).first(), 'update owlette');
    });
  }
});

// firefox and safari have no showDirectoryPicker, so the roost dropzone's browse
// controls are labels there. they sweep as its chromium buttons do, with no flat
// fill or cyan border under the sweep. chromium without the picker renders them
test.describe('dropzone browse labels sweep as its buttons do', () => {
  test.use(roleState('admin'));

  test.beforeEach(({ page }) =>
    page.addInitScript(() => {
      delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    }),
  );

  for (const scheme of ['dark', 'light'] as const) {
    test(`browse folder and browse files sweep with no fill or border of their own, ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/roosts');
      await page.getByRole('button', { name: /^new roost$/i }).first().click();
      const zone = page.getByRole('dialog', { name: /^new roost$/i }).getByRole('region', { name: 'folder drop zone' });

      for (const name of ['browse folder', 'browse files']) {
        const label = zone.locator('label', { hasText: name });
        await page.mouse.move(0, 0);
        const rest = await expectSweepAtRest(label, name);
        const border = await label.evaluate((el) => getComputedStyle(el).borderColor);
        await label.hover();
        await expectSweepSize(label, '100% 100%', `${name} should sweep in`);
        expect((await sweepState(label)).color, `${name}: no flat fill under the sweep`).toBe(rest.color);
        expect(await label.evaluate((el) => getComputedStyle(el).borderColor), `${name}: no tinted border`).toBe(border);
        await attachPicture(page, zone, `dropzone, ${name} hovered, ${scheme}`);
      }
    });
  }
});
