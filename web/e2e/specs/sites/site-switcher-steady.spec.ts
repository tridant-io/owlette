/**
 * sites — the header's site switcher opens at the size it keeps. each site's
 * machine count is read from the server once the switcher is open, so the
 * counts land a moment after it shows, and a row that grew as its count landed
 * grew the menu with it. here the counts are held back until well after the
 * switcher shows, and the menu is sampled every frame from the first one it is
 * in until they have all landed: its width and height never change, and the
 * current site's check never moves. the size is the layout box (offsetWidth
 * and offsetHeight) on every frame, and the bounding rect only on the frames at
 * rest: every menu zooms in from 95% as it opens, which a bounding rect counts.
 * the switcher has a filter, as past five sites, and one site has ten machines,
 * so a two-digit count lands beside the check. the report keeps the trace and
 * pictures of the switcher before and after its counts land, because the look
 * is the owner's to judge.
 */

import crypto from 'crypto';
import { test, expect } from '../../helpers/test';
import { dedicatedUser, seedDedicatedUser, setLastSite } from '../../helpers/coverageSeed';
import { getAdminAuth, getAdminDb } from '../../helpers/emulator';
import { isFirestore } from '../../helpers/firestoreOutage';
import { attachPicture } from '../../helpers/picture';
import { signIn } from '../../helpers/plans';
import { releaseFixtureSite, seedMachine, seedMemberRow, seedSite, type TestUser } from '../../helpers/seed';
import { twoFrames } from '../../helpers/slide';

const SUFFIX = crypto.randomBytes(4).toString('hex');
const OWNER = 'someone-else';
const WORDS = ['amber', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'harbor', 'island', 'juniper', 'kestrel'];
const SITES = WORDS.map((word) => ({ id: `steady-${word}-${SUFFIX}`, name: `steady ${word} ${SUFFIX}` }));
const CURRENT = SITES[0];
const MACHINES = Array.from({ length: 10 }, (_, i) => `mach-steady-${i}-${SUFFIX}`);
// long past the menu's entrance, so every count lands on a menu already at rest
const COUNT_DELAY_MS = 1_500;

type Sample = {
  ms: number;
  width: number;
  height: number;
  rectWidth: number;
  rectHeight: number;
  firstRow: number;
  checkX: number | null;
  animating: boolean;
  landed: number;
};

let member: TestUser;

test.beforeAll(async () => {
  for (const site of SITES) await seedSite({ ...site, owner: OWNER, timezone: 'UTC' });
  // no monitors: a hardware subdoc would outlive the machine doc's delete
  for (const machineId of MACHINES) await seedMachine(CURRENT.id, machineId, { monitorCount: 0 });
  // `sites: []`: dedicatedUser puts everyone on site-A
  member = await seedDedicatedUser({ ...dedicatedUser('member', `steady-${SUFFIX}`), sites: [] });
  for (const site of SITES) await seedMemberRow(site.id, member.uid, 'member');
  await setLastSite(member.uid, CURRENT.id);
});

test.afterAll(async () => {
  const db = getAdminDb();
  for (const machineId of MACHINES) await db.doc(`sites/${CURRENT.id}/machines/${machineId}`).delete();
  for (const site of SITES) {
    await db.doc(`sites/${site.id}/members/${member.uid}`).delete();
    await releaseFixtureSite(site.id, OWNER);
  }
  await db.doc(`users/${member.uid}`).delete();
  await getAdminAuth().deleteUser(member.uid);
});

test.use({ storageState: { cookies: [], origins: [] } });
// signing in through /login, which a cold emulator can stretch past the default
test.setTimeout(60_000);

test('the switcher opens at its final size and keeps it as the machine counts land', async ({ page }) => {
  await signIn(page, member);
  await expect(page.getByTestId('site-switcher-trigger')).toContainText(CURRENT.name);

  let held = 0;
  await page.route(
    (url) => isFirestore(url) && url.pathname.endsWith(':runAggregationQuery'),
    async (route) => {
      held += 1;
      await new Promise((resolve) => setTimeout(resolve, COUNT_DELAY_MS));
      // the page may be gone by the time a late count is let through
      await route.continue().catch(() => undefined);
    },
  );

  // every frame from before the click, so the menu's first frame is in the trace
  await page.evaluate(() => {
    const trace: Sample[] = [];
    const w = window as unknown as { __switcherTrace: Sample[]; __switcherStop: boolean };
    w.__switcherTrace = trace;
    w.__switcherStop = false;
    const start = performance.now();
    const sample = () => {
      const menu = document.querySelector<HTMLElement>('[role="menu"]');
      if (menu && menu.offsetHeight > 0) {
        const rect = menu.getBoundingClientRect();
        // the check's offset in the menu, with the entrance's scale taken back out
        const scale = rect.width / menu.offsetWidth;
        const check = menu.querySelector('[aria-current] .lucide-check');
        const rows = Array.from(menu.querySelectorAll<HTMLElement>('[data-site-item]'));
        trace.push({
          ms: Math.round(performance.now() - start),
          width: menu.offsetWidth,
          height: menu.offsetHeight,
          rectWidth: Math.round(rect.width * 10) / 10,
          rectHeight: Math.round(rect.height * 10) / 10,
          firstRow: rows[0]?.offsetHeight ?? 0,
          checkX: check ? Math.round((check.getBoundingClientRect().left - rect.left) / scale) : null,
          animating: menu.getAnimations().length > 0,
          landed: rows.filter((row) => /\d machines?$/.test(row.textContent?.trim() ?? '')).length,
        });
      }
      if (!w.__switcherStop && performance.now() - start < 15_000) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  await page.getByTestId('site-switcher-trigger').click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await menu.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await attachPicture(page, menu, 'switcher before its counts land, dark');

  await expect(menu.getByRole('menuitem', { name: /\d machines?$/ })).toHaveCount(SITES.length);
  await expect(menu.getByRole('menuitem', { name: `${CURRENT.name} 10 machines`, exact: true })).toHaveCount(1);
  await twoFrames(page);
  await attachPicture(page, menu, 'switcher after its counts land, dark');

  const trace = await page.evaluate(() => {
    const w = window as unknown as { __switcherTrace: Sample[]; __switcherStop: boolean };
    w.__switcherStop = true;
    return w.__switcherTrace;
  });
  await test.info().attach('switcher size, every frame', {
    body: JSON.stringify(trace, null, 1),
    contentType: 'application/json',
  });

  // the counts were held back, so the trace runs from no count to every count
  expect(held).toBeGreaterThan(0);
  expect(trace[0].landed).toBe(0);
  expect(trace[trace.length - 1].landed).toBe(SITES.length);

  const boxes = [...new Set(trace.map((s) => `${s.width}x${s.height}`))];
  expect(boxes, 'the menu, every frame from its first until its counts landed').toEqual([boxes[0]]);
  const rows = [...new Set(trace.map((s) => s.firstRow))];
  expect(rows, "a site's row, every frame").toEqual([rows[0]]);
  // at rest: mid-zoom the scale rounds the offset a pixel either way
  const atRest = trace.filter((s) => !s.animating);
  const rects = [...new Set(atRest.map((s) => `${s.rectWidth}x${s.rectHeight}`))];
  expect(rects, 'the menu on screen, every frame at rest').toEqual([rects[0]]);
  const checks = [...new Set(atRest.map((s) => s.checkX))];
  expect(checks, "the current site's check, every frame at rest").toEqual([checks[0]]);
  expect(checks[0]).not.toBeNull();
});
