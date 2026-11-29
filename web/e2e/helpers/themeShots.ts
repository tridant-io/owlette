import { expect, type Page, type TestInfo } from '@playwright/test';

/** the page as it is, in both themes, on a desktop and a 375 px phone; leaves the page as it found it. */
export async function shootBothThemesAndSizes(page: Page, testInfo: TestInfo, name: string) {
  const original = page.viewportSize();
  for (const colorScheme of ['dark', 'light'] as const) {
    for (const [size, viewport] of [['desktop', { width: 1280, height: 720 }], ['375', { width: 375, height: 812 }]] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize(viewport);
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));
      await page.screenshot({ path: testInfo.outputPath(`${name}-${colorScheme}-${size}.png`) });
    }
  }
  // the suite pins dark
  await page.emulateMedia({ colorScheme: 'dark' });
  if (original) await page.setViewportSize(original);
}
