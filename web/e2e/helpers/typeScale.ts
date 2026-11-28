/**
 * type hierarchy: a section's title renders larger than the settings under it.
 * jsdom has no stylesheet, so only a browser can measure this.
 */

import { expect, type Locator } from '@playwright/test';

const fontSize = (el: Locator) => el.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));

/**
 * the title's computed font size is larger than each setting's. polled: a page
 * that re-renders as its data lands can swap a node out between the two reads.
 */
export async function expectTitleLarger(title: Locator, ...settings: Locator[]): Promise<void> {
  for (const setting of settings) {
    await expect
      .poll(async () => (await fontSize(title)) - (await fontSize(setting)), {
        message: `${title} renders larger than ${setting}`,
      })
      .toBeGreaterThan(0);
  }
}
