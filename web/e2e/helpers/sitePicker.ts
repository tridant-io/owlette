/**
 * the site picker (components/SitePicker.tsx) the admin pages and owlette swoop
 * pick their site with: a combobox named "site" that opens a list named
 * "sites", where each site is a button named after it and then, once counted,
 * its machines ("Site A 2 machines"). on an admin page the name comes from a
 * visible "site" label on its left; swoop's has no room for one, so its name is
 * an aria-label. the move dialog's picker is labelled "move to" instead.
 */

import { expect, type Page } from '@playwright/test';

export const sitePickerTrigger = (page: Page) => page.getByRole('combobox', { name: 'site', exact: true });

/** an admin page's visible label, which names the trigger */
export const sitePickerLabel = (page: Page) => page.locator('label', { hasText: /^site$/ });

export const sitePickerList = (page: Page) => page.getByRole('dialog', { name: 'sites', exact: true });

/** a site's row in the open list, whether or not its count has landed */
export function sitePickerRow(page: Page, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return sitePickerList(page).getByRole('button', { name: new RegExp(`^${escaped}( \\d+ machines?)?$`) });
}

export async function pickSite(page: Page, name: string): Promise<void> {
  await sitePickerTrigger(page).click();
  await sitePickerRow(page, name).click();
  await expect(sitePickerTrigger(page)).toContainText(name);
}
