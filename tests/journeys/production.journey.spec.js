// thumbgate.ai, walked the way a visitor walks it: land, read the install command, go to pricing, start checkout,
// and hit the signed-in pages. Nothing is mocked and nothing is paid: the walk stops at the checkout page's
// "Pay with Stripe" button and never submits it, so no Stripe session is created; the browser's user agent names
// Playwright so analytics counts none of these visits, clicks or checkout-start beacons.
// Every request carries ?probe=1 where the server supports it, which marks the visit as a synthetic probe.
// THUMBGATE_LIVE_URL points the walk at another deployment. THUMBGATE_EXPECT_VERSION makes /health match a version.
const { test, expect } = require('@playwright/test');

const BASE = (process.env.THUMBGATE_LIVE_URL || 'https://thumbgate.ai').replace(/\/$/, '');

// Page beacons (pricing_page_view, cta_click, checkout_start) do not carry ?probe=1, so the browser itself must say it
// is synthetic: scripts/bot-detection.js and scripts/telemetry-analytics.js drop user agents naming Playwright.
test.use({
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 '
    + 'ThumbGateJourney/1 (synthetic; Playwright)',
});

function isCloudflareSpeculationRefusal(res) {
  return res.status() === 503 && Boolean(res.headers()['cf-speculation-refused']);
}

function trackPageErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /Refused to (execute|apply|load)/.test(msg.text())) errors.push(`console: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.url().startsWith(BASE) && res.status() >= 500 && !isCloudflareSpeculationRefusal(res)) {
      errors.push(`${res.status()} ${res.url()}`);
    }
  });
  return errors;
}

test('/health is ok and reports the expected version', async ({ request }) => {
  const res = await request.get(`${BASE}/health`);
  expect(res.status()).toBe(200);
  const health = await res.json();
  expect(health.status).toBe('ok');
  expect(health.version).toMatch(/^\d+\.\d+\.\d+/);
  if (process.env.THUMBGATE_EXPECT_VERSION) expect(health.version).toBe(process.env.THUMBGATE_EXPECT_VERSION);
});

test('scripts and styles are served with their real content type', async ({ request }) => {
  // With nosniff, a script served as application/octet-stream never runs. That broke every dashboard on 2026-11-27.
  for (const asset of ['/project-switcher.js']) {
    const res = await request.get(`${BASE}${asset}`);
    expect(res.status(), asset).toBe(200);
    expect(res.headers()['content-type'], asset).toMatch(/javascript/);
  }
});

test('landing page shows the pitch, the install command and a working Pro button', async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(`${BASE}/?probe=1`);
  await expect(page.locator('h1').first()).toBeVisible();
  await expect(page.locator('body')).toContainText('install.sh');
  const pro = page.locator('a[href^="/checkout/pro"]').first();
  await expect(pro).toBeVisible();
  // Follow it: a renamed or broken destination must fail here, not only on the pricing page.
  const [checkoutRes] = await Promise.all([
    page.waitForResponse((res) => res.url().includes('/checkout/pro')
      && res.request().resourceType() === 'document'
      && !isCloudflareSpeculationRefusal(res)),
    pro.click(),
  ]);
  expect(checkoutRes.status()).toBe(200);
  await expect(page).toHaveURL(/\/checkout\/pro/);
  await expect(page.getByRole('button', { name: /Pay .* with Stripe|Start 14-day free trial, then/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('install page loads with the install command', async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(`${BASE}/install?probe=1`);
  await expect(page.locator('h1').first()).toBeVisible();
  // The install page leads with the install.sh route while npm is suspended (PR 6281 dropped npx).
  await expect(page.locator('body')).toContainText('install.sh');
  await expect(page.locator('body')).toContainText('thumbgate init');
  expect(errors).toEqual([]);
});

test('pricing > Pro opens the checkout page with the Stripe button ready (not submitted)', async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(`${BASE}/pricing?probe=1`);
  await expect(page.locator('h1').first()).toBeVisible();
  const [checkoutRes] = await Promise.all([
    page.waitForResponse((res) => res.url().includes('/checkout/pro')
      && res.request().resourceType() === 'document'
      && !isCloudflareSpeculationRefusal(res)),
    page.locator('a[href^="/checkout/pro"]').first().click(),
  ]);
  expect(checkoutRes.status()).toBe(200);
  await expect(page).toHaveURL(/\/checkout\/pro/);
  await expect(page.locator('h1')).toContainText(/Pro/);
  const pay = page.getByRole('button', { name: /Pay .* with Stripe|Start 14-day free trial, then/ });
  await expect(pay).toBeVisible();
  await expect(pay).toBeEnabled();
  await expect(page.locator('form').filter({ has: pay })).toHaveAttribute('action', /\/go\/|\/checkout\//);
  expect(errors).toEqual([]);
});

// Google Analytics on every funnel page, with the one ThumbGate measurement id (never the ApplyOps one). Requests to
// Google are aborted, so the walk reads the page's own gtag queue and sends nothing to GA. begin_checkout itself is
// held back for this synthetic user agent on the server, so it is covered by tests/ga4-second-property.test.js.
const GA_ID = 'G-QKENZBW1V8';
test('every funnel page loads one Google tag for the ThumbGate property', async ({ page }) => {
  await page.route(/google-analytics\.com|googletagmanager\.com/, (route) => route.abort());
  for (const path of ['/', '/pricing', '/guide', '/checkout/pro']) {
    await page.goto(`${BASE}${path}${path.includes('?') ? '&' : '?'}probe=1`);
    expect(await page.locator('script[src*="googletagmanager.com/gtag/js"]').count(), path).toBe(1);
    const configured = await page.evaluate(() => (window.dataLayer || [])
      .filter((entry) => entry && entry[0] === 'config').map((entry) => entry[1]));
    expect(configured, path).toEqual([GA_ID]);
  }
});

// Lovable, ChatGPT and Claude add ThumbGate by its address. These are the requests they make before anyone signs in.
test('the hosted connector offers sign-in and lists the lesson tools', async ({ request }) => {
  const resource = await request.get(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  expect(resource.status()).toBe(200);
  const protectedResource = await resource.json();
  // Exact addresses: a stale public origin would send sign-in to another deployment and still look well formed.
  expect(protectedResource.resource).toBe(`${BASE}/mcp`);
  expect(protectedResource.authorization_servers).toEqual([BASE]);
  const server = await request.get(`${BASE}/.well-known/oauth-authorization-server`);
  expect(server.status()).toBe(200);
  expect((await server.json()).registration_endpoint).toBe(`${BASE}/oauth/register`);
  const list = await request.post(`${BASE}/mcp`, {
    headers: { accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  expect(list.status()).toBe(200);
  const names = (await list.json()).result.tools.map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['recall', 'capture_feedback']));
});

test('/dashboard sends a signed-out visitor to sign in', async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(`${BASE}/dashboard`);
  await expect(page).toHaveURL(/\/signin\?next=%2Fdashboard/);
  await expect(page.locator('h1')).toHaveText(/Sign in to ThumbGate/);
  expect(errors).toEqual([]);
});

test('/admin sends a signed-out visitor to sign in', async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(`${BASE}/admin`);
  await expect(page).toHaveURL(/\/signin\?next=%2Fadmin/);
  await expect(page.locator('h1')).toHaveText(/Sign in to ThumbGate/);
  expect(errors).toEqual([]);
});
