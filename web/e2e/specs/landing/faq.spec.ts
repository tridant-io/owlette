import { test, expect } from '../../helpers/test';
import { LICENSE_URL } from '@/lib/repoLinks';

// Public landing page — no auth required.
test.use({ storageState: { cookies: [], origins: [] } });

test.describe('landing faq + footer', () => {
  test('renders exactly nine faq items and excludes the cut mayonnaise question', async ({ page }) => {
    await page.goto('/');

    // FAQ heading anchors the section so we can scope all assertions to it.
    const faqHeading = page.getByRole('heading', { name: 'questions, answered.' });
    await expect(faqHeading).toBeVisible();

    const faqSection = page.locator('section').filter({ has: faqHeading });
    const questionButtons = faqSection.locator('button[aria-expanded]');
    await expect(questionButtons).toHaveCount(9);

    // Regression check — the joke FAQ was cut and must not come back.
    await expect(page.getByText(/is mayonnaise an instrument/i)).toHaveCount(0);
  });

  test('pricing answer dates the free period and states the model after it', async ({ page }) => {
    await page.goto('/');

    const question = page.getByRole('button', { name: /is it actually free/i });
    await question.click();
    const answer = page.locator(`#${await question.getAttribute('aria-controls')}`);
    await expect(answer).toBeVisible();
    await expect(answer).toHaveText(
      'yes. every feature is free until 1 April 2027, no credit card required. after that, the free plan covers 1 machine and 1 site. compare plans →',
    );
    await expect(answer.getByRole('link', { name: 'compare plans' })).toHaveAttribute('href', '#pricing');
    await question.click();
    await expect(answer).toHaveAttribute('inert');
    await expect(answer).toBeHidden();
  });

  test('swoop answer names the second factor for control and the platforms that host it', async ({ page }) => {
    await page.goto('/');

    const question = page.getByRole('button', { name: /what's swoop/i });
    await question.click();
    const answer = page.locator(`#${await question.getAttribute('aria-controls')}`);

    await expect(answer).toContainText("swoop is owlette's remote desktop");
    await expect(answer).toContainText('taking control asks for one');
    await expect(answer).toContainText("windows machines and macs host it; linux machines can't");
    await expect(answer).toContainText('included in core and pro');
  });

  test('self-host answer cites FSL-1.1-Apache-2.0, not agpl-3.0', async ({ page }) => {
    await page.goto('/');

    // Open the self-host accordion to reveal its answer.
    await page.getByRole('button', { name: /can i self-host it/i }).click();

    // Load-bearing assertions — wave 0.1 fixed an incorrect agpl-3.0 reference.
    await expect(page.getByText('FSL-1.1-Apache-2.0').first()).toBeVisible();
    await expect(page.getByText(/agpl-3\.0/i)).toHaveCount(0);
  });

  test('footer license link points at the github LICENSE file', async ({ page }) => {
    await page.goto('/');

    const licenseLink = page.locator('footer').getByRole('link', { name: 'FSL-1.1-Apache-2.0' });
    await expect(licenseLink).toBeVisible();
    await expect(licenseLink).toHaveAttribute('href', LICENSE_URL);
  });
});
