const { test, expect } = require('@playwright/test');

// The $499 Setup Sprint (managed gate) was retired on 2026-11-25. /pricing sells Pro self-serve
// and sends teams to the request-only 14-day pilot.
test.describe('/pricing Pro and team pilot paths', () => {
  for (const width of [320, 375, 390]) {
    test(`plan comparison fits at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/pricing');
      const plans = page.locator('table.compare');
      await expect(plans).toBeVisible();
      const right = await plans.evaluate(table => table.getBoundingClientRect().right);
      expect(right).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }

  test('shows Pro self-serve and no retired managed-gate offer', async ({ page }) => {
    await page.goto('/pricing');
    await expect(page.locator('body')).not.toContainText('$499');
    await expect(page.locator('body')).not.toContainText('Setup Sprint');
    await expect(page.locator('form[action="/go/diagnostic-pay"]')).toHaveCount(0);
    await expect(page.locator('a[href="/checkout/pro"]').first()).toBeVisible();
  });

  test('the team pilot link navigates to /pilot', async ({ page }) => {
    await page.goto('/pricing');
    await page.locator('a[data-pilot-link="pricing"]').click();
    await page.waitForURL((url) => url.pathname === '/pilot');
    await expect(page.locator('form#pilot-form')).toBeVisible();
  });
});
