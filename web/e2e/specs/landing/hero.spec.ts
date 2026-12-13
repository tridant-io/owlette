/**
 * Landing — hero regression. Pins the marketing-critical copy and CTAs so an
 * accidental edit fails CI instead of shipping. Public page, so no storage state.
 */

import { test, expect } from '../../helpers/test';
import { HERO_HEADLINE, HERO_SUBHEADLINE } from '../../helpers/landing';

test.use({ storageState: { cookies: [], origins: [] } });

test.describe('landing — hero', () => {
  test('hero renders', async ({ page }) => {
    await page.goto('/');

    const hero = page.locator('section', {
      has: page.getByRole('heading', { name: HERO_HEADLINE }),
    }).first();

    // Whichever phrase this request rolled from HERO_HEADLINES.
    await expect(
      hero.getByRole('heading', { name: HERO_HEADLINE }),
    ).toBeVisible();

    await expect(
      hero.getByRole('link', { name: 'get started', exact: true }),
    ).toHaveAttribute('href', '/register');

    await expect(
      hero.getByRole('link', { name: 'see the live demo', exact: true }),
    ).toHaveAttribute('href', '/demo');

    // Substring matches, so punctuation tweaks around the middots don't
    // false-positive.
    const pillRow = hero.locator('p', { hasText: 'windows, macos and linux' });
    await expect(pillRow).toBeVisible();
    await expect(pillRow).toContainText('windows, macos and linux');
    await expect(pillRow).toContainText('free until 1 April 2027, then free for 1 machine');
    await expect(pillRow).toContainText('FSL-1.1');

    // Static copy, so a plain text match is deterministic.
    await expect(hero.getByText(HERO_SUBHEADLINE)).toBeVisible();
    const video = hero.locator('video');
    await expect(video).toHaveAccessibleName('Owlette in action');
    await expect(hero.getByRole('group', { name: 'preview chapters' }).getByRole('button')).toHaveCount(6);
    await expect(hero.getByRole('button', { name: 'skip to swoop' })).toHaveAttribute('aria-current', 'step');
  });

  test('the chapter bar seeks by keyboard and follows playback through the metrics cut', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const metrics = page.getByRole('button', { name: 'skip to live metrics' });
    await metrics.focus();
    await page.keyboard.press('Enter');
    await expect(metrics).toHaveAttribute('aria-current', 'step');
    const preview = page.locator('video[aria-label="Owlette in action"]');
    await expect(preview).toHaveJSProperty('duration', 19.5);
    await expect.poll(() => preview.evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(8.1);
    await expect(page.getByRole('button', { name: 'skip to app recovery' })).toHaveAttribute('aria-current', 'step');
    await page.getByRole('button', { name: 'pause preview', exact: true }).click();
    await expect(preview).toHaveJSProperty('paused', true);
    await expect(metrics.locator('span')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  });
});
