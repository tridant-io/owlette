import { test, expect } from '../../helpers/test';

test.use({ storageState: { cookies: [], origins: [] } });

test('the tour loads only on request and returns focus when closed', async ({ page }) => {
  const media: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('.mp4')) media.push(request.url());
  });
  await page.goto('/');
  const play = page.getByRole('button', { name: /watch the tour 0:44/ });
  await expect(play).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
  expect(media).toEqual([]);

  await play.click();
  const player = page.getByRole('dialog', { name: 'owlette in 44 seconds' }).locator('video');
  await expect(player).toBeVisible();
  await expect(player).toHaveAttribute('controls');
  await expect(player.locator('track[kind="captions"]')).toHaveAttribute('src', '/landing-screens/owlette.vtt');
  await expect.poll(() => media.some(url => url.endsWith('/owlette.mp4'))).toBe(true);
  expect(media.some(url => url.includes('portrait'))).toBe(false);

  await page.keyboard.press('Escape');
  await expect(player).toHaveCount(0);
  await expect(play).toBeFocused();
});

test('the mobile menu leads to swoop and the portrait cut starts at its chapter', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'open menu' }).click();
  await page.getByRole('link', { name: 'swoop', exact: true }).click();
  const section = page.locator('#swoop');
  await expect(section.getByRole('heading')).toBeInViewport();
  await expect(section).toContainText('Windows PC or Mac');
  await expect(section.getByRole('link')).toHaveAttribute('href', '/docs/dashboard/swoop');

  await section.getByRole('button', { name: /starting at swoop/ }).click();
  const player = page.locator('video');
  await expect(player).toBeVisible();
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.currentSrc)).toMatch(
    /owlette-portrait\.mp4#t=4\.5$/,
  );
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(player).toHaveCount(0);
});
