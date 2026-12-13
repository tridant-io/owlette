/**
 * Landing — display section. The negative assertion is the point: copy must
 * never claim owlette APPLIES mosaic topologies. We only detect and protect them.
 */
import { test, expect } from '../../helpers/test';

test.use({ storageState: { cookies: [], origins: [] } });

const DISPLAY_HEADLINE = 'displays that stay put.';

test.describe('landing — display section', () => {
  test('renders the Windows display layout preview and guide', async ({ page }) => {
    await page.goto('/');

    await expect(
      page.getByRole('heading', { name: DISPLAY_HEADLINE }),
    ).toBeVisible();

    const section = page.locator('#displays');
    await expect(section.locator('video')).toHaveAccessibleName('display layouts');
    await expect(section).toContainText('Windows video wall');
    await expect(section).not.toContainText('applies mosaic');
    await expect(section.getByRole('link', { name: 'explore display layouts' })).toHaveAttribute(
      'href', '/docs/dashboard/displays',
    );
  });
});
