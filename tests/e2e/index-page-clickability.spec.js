const { test, expect } = require('@playwright/test');
const { mockDashboardApis } = require('./helpers/mock-api');

test.describe('/ free and Pro conversion path', () => {
  test.beforeEach(async ({ page }) => {
    await mockDashboardApis(page);
  });

  test('renders self-serve Pro and preserves the free enforcement loop', async ({ page }) => {
    const price = '$' + (process.env.THUMBGATE_PRO_PRICE_DOLLARS || '19');
    await page.goto('/');
    await expect(page.locator('.hero h1')).toHaveText('Know when your AI makes a mistake. Know how to fix it.');
    await expect(page.locator('[data-cta-id="hero_pro_link"]')).toHaveAttribute('href', '#why-pro');
    await expect(page.locator('[data-cta-id="hero_pro_link"]')).toContainText(price);
    await expect(page.locator('[data-primary-checkout]')).toBeVisible();
    await expect(page.locator('[data-primary-checkout] a.button-primary')).toHaveAttribute('href', '/checkout/pro');
    await expect(page.locator('[data-primary-checkout] a.button-primary')).toContainText(price);
    await expect(page.locator('#how-it-works .loop-steps li')).toHaveCount(4);
    await expect(page.locator('#coverage table.compare')).toContainText('Denied');
    await expect(page.locator('body')).not.toContainText('$499');
    await expect(page.locator('form[action="/go/diagnostic-pay"]')).toHaveCount(0);
  });

  test('explains what happens before showing an optional demonstration on desktop and phone', async ({ page }) => {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/');
      const start = page.locator('.introduction a');
      await expect(start).toHaveCount(1);
      await expect(start).toBeVisible();
      await expect(start).toHaveText('Install free');
      await start.click();
      await expect(page).toHaveURL(/#choose-assistant$/);
      await expect(page.locator('[data-hero-agent="claude"]')).toBeVisible();
      await expect(page.locator('.hero a[href="/play"]')).toHaveCount(0);
      await expect(page.locator('#answers a[href="/play"]')).toHaveText('Show me how it works');
      await expect(page.locator('#answers .how-steps li')).toHaveCount(4);
      await page.locator('#answers summary').filter({ hasText: 'wrong action' }).click();
      await expect(page.locator('#answers details[open]')).toContainText('Turn off');
    }
  });

  test('how it works lists the four enforcement steps in order', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#how-it-works .loop-steps li strong')).toHaveText([
      'Capture feedback.',
      'Remember locally.',
      'Review the rule.',
      'Check the next command.',
    ]);
  });

  test('navigation and final Pro buttons use canonical checkout', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('nav [data-cta-id="nav_pro_checkout"]')).toHaveAttribute('href', '/checkout/pro');
    await expect(page.locator('.final [data-cta-id="final_pro_checkout"]')).toHaveAttribute('href', '/checkout/pro');
    await expect(page.locator('a[href="/install"]:visible').first()).toBeVisible();
  });

  test('sticky nav offers the free install next to Get Pro', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    const link = page.locator('nav [data-cta-id="nav_install_free"]');
    await expect(link).toHaveAttribute('href', '#install');
    await expect(link).toBeVisible();
    await expect(page.locator('#install')).toHaveCount(1);
  });

  // A real click goes straight to Stripe through POST /go/pro-direct (public/js/site-funnel.js). With no Stripe
  // configured that route lands on the /checkout/pro page; either way the attribution travels and no retired
  // offer (the $499 diagnostic) is ever requested.
  test('primary Pro button reaches Pro checkout with attribution and never a retired offer', async ({ page }) => {
    const navigations = [];
    page.on('request', (request) => {
      if (request.isNavigationRequest()) navigations.push(request.url());
    });
    await page.goto('/');
    await page.locator('[data-primary-checkout] a.button-primary').click();
    await expect(page).toHaveURL(/\/checkout\/pro(\?|$)/);
    const landed = new URL(page.url());
    expect(landed.searchParams.get('cta_id')).toBe('homepage_pro_checkout');
    expect(landed.searchParams.get('plan_id')).toBe('pro');
    expect(navigations.some((url) => /diagnostic-pay|setup-sprint/.test(url))).toBe(false);
  });

  test('hero coverage link lands on the honest default vs strict table', async ({ page }) => {
    await page.goto('/');
    await page.locator('.hero-lede a[href="#coverage"]').click();

    await expect(page).toHaveURL(/#coverage$/);
    await expect(page.locator('#coverage table.compare')).toBeVisible();
    await expect(page.locator('#coverage table.compare thead')).toContainText('Default install');
    await expect(page.locator('#coverage table.compare thead')).toContainText('Strict mode');
  });

  test('FAQ interaction updates both visibility and aria-expanded', async ({ page }) => {
    await page.goto('/#faq');
    const secondItem = page.locator('.faq-item').nth(1);
    const button = secondItem.locator('.faq-q');

    await expect(secondItem.locator('.faq-a')).not.toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await button.click();
    await expect(secondItem.locator('.faq-a')).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
  });
});
