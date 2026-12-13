import { test, expect } from '../../helpers/test';

test.use({ storageState: { cookies: [], origins: [] } });

test('the hero plays first while offscreen movies wait for the viewport', async ({ page }) => {
  await page.goto('/');
  const hero = page.locator('video[aria-label="Owlette in action"]');
  await expect(hero).toHaveAttribute('poster', '/landing-screens/loops/action.jpg');
  await expect(hero).toHaveJSProperty('paused', false);
  await expect(page.locator('video[loop]')).toHaveCount(8);
  await expect(page.locator('video[loop][src]')).toHaveCount(1);
  await expect(page.locator('video[loop][preload="none"]')).toHaveCount(8);
});

test('reduced motion shows posters until the visitor chooses to play', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const video = page.locator('#capabilities video');
  await video.scrollIntoViewIfNeeded();
  await expect(page.locator('video[src]')).toHaveCount(0);
  await page.getByRole('button', { name: 'play machine monitoring' }).click();
  await expect(video).toHaveJSProperty('paused', false);
  await expect(page.locator('video[src]')).toHaveCount(1);
  await page.getByRole('button', { name: 'pause machine monitoring' }).click();
  await expect(video).toHaveJSProperty('paused', true);
});
