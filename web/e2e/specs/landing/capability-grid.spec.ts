import { test, expect } from '../../helpers/test';

test.use({ storageState: { cookies: [], origins: [] } });

test('each capability has a silent loop and its own controls', async ({ page }) => {
  await page.goto('/');
  for (const [section, clip, guide] of [
    ['swoop', 'swoop', 'swoop'],
    ['capabilities', 'monitor', null],
    ['recovery', 'control', 'process-management'],
    ['roost', 'roost', 'roost'],
    ['hoot', 'hoot', 'hoot'],
    ['talons', 'talons', 'talons'],
    ['displays', 'displays', 'displays'],
  ]) {
    const feature = page.locator(`#${section}`);
    await expect(feature.getByRole('heading')).toBeVisible();
    const video = feature.locator('video');
    await expect(video).toHaveAttribute('poster', `/landing-screens/loops/${clip}.jpg`);
    await expect(video).toHaveAttribute('loop');
    await expect(video).toHaveAttribute('playsinline');
    await expect(video).toHaveJSProperty('muted', true);
    await expect(feature.getByRole('button', { name: /^(play|pause) / })).toBeVisible();
    if (guide) await expect(feature.getByRole('link')).toHaveAttribute('href', `/docs/dashboard/${guide}`);
  }
});

test('the metrics loop stops offscreen and remembers a manual pause', async ({ page }) => {
  await page.goto('/');
  const metrics = page.locator('#capabilities video');
  const intro = page.locator('video[aria-label="Owlette in action"]');
  await metrics.scrollIntoViewIfNeeded();
  await expect(metrics).toHaveJSProperty('paused', false);
  await expect.poll(() => metrics.evaluate(v => (v as HTMLVideoElement).duration)).toBeCloseTo(7.467, 2);
  await expect(intro).toHaveJSProperty('paused', true);
  await intro.scrollIntoViewIfNeeded();
  await expect(metrics).toHaveJSProperty('paused', true);
  await metrics.scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: 'pause machine monitoring' }).click();
  await expect(metrics).toHaveJSProperty('paused', true);
  await intro.scrollIntoViewIfNeeded();
  await expect(intro).toHaveJSProperty('paused', false);
  await metrics.scrollIntoViewIfNeeded();
  await expect(intro).toHaveJSProperty('paused', true);
  await expect(metrics).toHaveJSProperty('paused', true);
  await page.getByRole('button', { name: 'play machine monitoring' }).click();
  await expect(metrics).toHaveJSProperty('paused', false);
});
