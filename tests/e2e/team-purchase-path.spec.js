const { test, expect } = require('@playwright/test');

// One Team purchase path (Dec 12, 2026), checked at five screen widths: home -> /pricing seat picker -> Team
// confirmation page, 5 seats ($120/month) by default, seat changes kept on Back, and a quote copied without Stripe.
const WIDTHS = [360, 414, 768, 1024, 1440];

for (const width of WIDTHS) {
  test.describe(`Team purchase path at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('home Team link lands on the seat picker with 5 seats and $120', async ({ page }) => {
      await page.goto('/');
      const link = page.locator('a[data-cta-id="home_team_seats"]');
      await expect(link).toHaveAttribute('href', '/pricing#team-seats');
      await page.goto('/pricing#team-seats');
      await expect(page.locator('#team-seat-count')).toHaveValue('5');
      await expect(page.locator('#team-seat-total')).toContainText('5 seats: $120/month');
      await expect(page.locator('#team-copy-quote')).toBeVisible();
      await page.locator('#team-seat-count').fill('4');
      await expect(page.locator('#team-copy-quote')).toBeDisabled();
      await expect(page.locator('#team-seats button[type="submit"]')).toBeDisabled();
      await page.locator('#team-seat-count').fill('100');
      await expect(page.locator('#team-seat-total')).toContainText('100 seats: $2400/month');
      await page.reload();
      await expect(page.locator('#team-seat-count')).toHaveValue('100');
    });

    test('confirmation page: change seats, copy the quote, go Back and keep the seats', async ({ page }) => {
      // Keep the copied quote inside the test page.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async text => { window.copiedQuote = text; } },
        });
      });
      await page.goto('/checkout/pro?plan_id=team');
      await expect(page.locator('#team-price')).toHaveText('$120');
      await expect(page.locator('#team-seat-count')).toBeVisible();
      // Nothing on the confirmation page is cut off at this width.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await page.locator('#team-seat-count').fill('6');
      await expect(page.locator('#team-price')).toHaveText('$144');
      await expect(page.locator('form.direct input[name="seat_count"]')).toHaveValue('6');
      await expect(page).toHaveURL(/seat_count=6/);
      await expect(page.locator('#checkout-cta')).toContainText('$144/mo');

      await page.locator('#team-copy-quote').click();
      await expect(page.locator('#team-copy-status')).toHaveText('Quote copied. Nothing was charged.');
      const copied = await page.evaluate(() => window.copiedQuote);
      expect(copied).toContain('6 seats x $24/user/month = $144/month');
      expect(page.url()).toContain('/checkout/pro');

      // Refresh keeps the choice.
      await page.reload();
      await expect(page.locator('#team-seat-count')).toHaveValue('6');

      await page.locator('#team-back').click();
      await page.waitForURL((url) => url.pathname === '/pricing');
      await expect(page.locator('#team-seat-count')).toHaveValue('6');
      await expect(page.locator('#team-seat-total')).toContainText('6 seats: $144/month');
    });
  });
}
