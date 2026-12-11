const fs = require('node:fs');
const { test, expect } = require('@playwright/test');
const { mockDashboardApis, loadFixture } = require('./helpers/mock-api');

test.use({ headless: true });

// Comprehensive clickability coverage for the NON-stat-card surfaces on
// /dashboard. The four stat tiles are already covered by
// dashboard-stat-cards.spec.js (PR #2242) — this spec covers everything else
// the CEO would actually click: Connect, Try Demo, the 8 tab headers, the
// search Source filters, Mark Reviewed, and the DPO export button.
//
// Out of scope (deferred — require dynamic fixtures we don't ship):
//   - per-gate-card actions inside the Gates tab
//   - per-template-card actions inside the Templates tab
//   - per-generated-view buttons under the Generated tab

// Helper: in the test server, the loopback-host bootstrap auto-connects the
// dashboard before the ?noauto branch runs (see public/dashboard.html
// DOMContentLoaded handler). Rewrite the rendered HTML to force bootstrap
// off so we can exercise the auth bar like a fresh visitor would.
async function disableDashboardBootstrap(page) {
  // Match ONLY the top-level /dashboard HTML route (not /v1/dashboard JSON)
  await page.route(/\/dashboard(\?[^/]*)?$/, async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    let body = await response.text();
    body = body
      .replace(/const BOOTSTRAP_API_KEY = .*?;/, 'const BOOTSTRAP_API_KEY = "";')
      .replace(/const LOCAL_PRO_BOOTSTRAP = .*?;/, 'const LOCAL_PRO_BOOTSTRAP = false;');
    return route.fulfill({
      status: response.status(),
      headers: response.headers(),
      contentType: 'text/html; charset=utf-8',
      body,
    });
  });
}

test.describe('/dashboard clickability — non-stat-card surfaces', () => {
  test.beforeEach(async ({ page }) => {
    await mockDashboardApis(page);
  });

  // --- auth bar (only visible when bootstrap is off + ?noauto skips demo) ---

  test('bootstrap off + ?noauto: auth bar is visible and dashboard content is hidden', async ({ page }) => {
    await disableDashboardBootstrap(page);
    await page.goto('/dashboard?noauto');
    await expect(page.locator('.auth-bar')).toBeVisible();
    await expect(page.locator('#dashboardContent')).toBeHidden();
  });

  test('clicking Try Demo: hides auth-bar, shows dashboard + demo badge + deterministic demo stats', async ({ page }) => {
    await disableDashboardBootstrap(page);
    await page.goto('/dashboard?noauto');
    await page.locator('#demoBtn').click();
    await expect(page.locator('.auth-bar')).toBeHidden();
    await expect(page.locator('#dashboardContent')).toBeVisible();
    await expect(page.locator('#demoBadge')).toBeVisible();
    // loadDemo() hard-codes these values — they are the contract.
    await expect(page.locator('#statTotal')).toHaveText('184');
    await expect(page.locator('#statPositive')).toHaveText('91');
    await expect(page.locator('#statNegative')).toHaveText('93');
    await expect(page.locator('#statGates')).toHaveText('14');
  });

  test('clicking Unlock with no API key after opening key box is a no-op (button stays enabled, dashboard stays hidden)', async ({ page }) => {
    await disableDashboardBootstrap(page);
    await page.goto('/dashboard?noauto');
    await expect(page.locator('#apiKey')).toBeHidden();
    await expect(page.locator('#connectBtn')).toBeHidden();
    await page.locator('#dashboardKeyToggle').click();
    await expect(page.locator('#apiKey')).toBeVisible();
    await page.locator('#connectBtn').click();
    // connect() bails when input is empty — content stays hidden
    await expect(page.locator('#dashboardContent')).toBeHidden();
    await expect(page.locator('#connectBtn')).toBeEnabled();
  });

  test('clicking Have a Pro license key? and Unlock with a typed key shows the dashboard content + ok status', async ({ page }) => {
    await disableDashboardBootstrap(page);
    await page.goto('/dashboard?noauto');
    await expect(page.locator('#apiKey')).toBeHidden();
    await page.locator('#dashboardKeyToggle').click();
    await page.locator('#apiKey').fill('test-key-123');
    await page.locator('#connectBtn').click();
    await expect(page.locator('#dashboardContent')).toBeVisible();
    await expect(page.locator('#authStatus')).toHaveClass(/ok/);
  });

  test('Disconnect cancels deferred hydration and reconnect can load dashboard data', async ({ page }) => {
    await disableDashboardBootstrap(page);
    const dashboardRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/v1/dashboard') dashboardRequests.push(request.url());
    });
    await page.goto('/dashboard?noauto');
    await page.locator('#dashboardKeyToggle').click();
    await page.locator('#apiKey').fill('test-key-123');
    await page.locator('#connectBtn').click();
    await expect(page.locator('#dashboardContent')).toBeVisible();
    expect(await page.evaluate(() => dashboardHydrationTimer !== null)).toBe(true);

    // Log Out posts /logout, which redirects to the landing page. Answer 204 so this page stays put and
    // the test can check that the deferred hydration was cancelled and that reconnecting still works.
    await page.route('**/logout', (route) => route.fulfill({ status: 204, body: '' }));
    await page.locator('#disconnectBtn').click();
    await expect(page.locator('#authStatus')).toHaveText('Disconnected');
    await expect(page.locator('#apiKey')).toBeHidden();
    expect(await page.evaluate(() => dashboardHydrationTimer === null && dashboardDataPromise === null)).toBe(true);
    expect(dashboardRequests).toHaveLength(0);
    await page.locator('#dashboardKeyToggle').click();
    await page.locator('#apiKey').fill('test-key-456');
    await page.locator('#connectBtn').click();
    await page.locator('.tab', { hasText: 'Active Gates' }).click();
    await expect.poll(() => dashboardRequests.length).toBe(1);
  });

  // --- 8 tab headers (demo auto-loads, so they're available immediately) ---

  for (const [label, tabId] of [
    ['🔍 Search Memories', 'search'],
    ['🛡️ Active Gates', 'gates'],
    ['👥 Team', 'team'],
    ['🧩 Generated Views', 'generated'],
    ['⚙️ Policy Origins', 'settings'],
    ['🧱 Gate Templates', 'templates'],
    ['📊 Insights', 'insights'],
    ['📦 Export', 'export'],
  ]) {
    test(`tab header "${label}" activates #tab-${tabId} + updates URL hash`, async ({ page }) => {
      await page.goto('/dashboard');
      await page.locator('.tabs .tab', { hasText: label }).click();
      await expect(page.locator(`#tab-${tabId}`)).toHaveClass(/(^|\s)active(\s|$)/);
      // switchTab() syncs the hash so deep-links stay shareable
      await expect(page).toHaveURL(new RegExp(`#${tabId}$`));
    });
  }

  // --- Search-tab source filters (4 buttons) ---

  for (const source of ['all', 'feedback', 'context', 'rules']) {
    test(`Search source filter "${source}" sets its own active state`, async ({ page }) => {
      await page.goto('/dashboard');
      const btn = page.locator(`.filter-btn[data-source="${source}"]`);
      await btn.click();
      await expect(btn).toHaveClass(/(^|\s)active(\s|$)/);
    });
  }

  test('search stays responsive while large insight totals render', async ({ page }) => {
    const dashboard = loadFixture('dashboard.json');
    dashboard.feedbackTimeSeries = {
      days: Array.from({ length: 365 }, (_, index) => ({
        dayKey: `2025-${String(Math.floor(index / 28) % 12 + 1).padStart(2, '0')}-${String(index % 28 + 1).padStart(2, '0')}`,
        up: index === 364 ? 1771 : 0,
        down: 0,
        lessons: index === 364 ? 1771 : 0,
      })),
    };
    await mockDashboardApis(page, { dashboard });
    await page.unroute(/\/v1\/search/);
    await page.route(/\/v1\/search/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [{
            id: 'fb_search_proof',
            signal: 'up',
            context: 'dashboard search proof',
            tags: ['search'],
          }],
        }),
      }),
    );
    const dashboardRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/v1/dashboard') dashboardRequests.push(request.url());
    });
    await page.goto('/dashboard');
    expect(await page.evaluate(() => feedbackChart === null && lessonChart === null && gateAuditChart === null)).toBe(true);
    await page.locator('#searchQuery').fill('dashboard search proof');
    await page.locator('button[onclick="search()"]').click();
    await expect(page.locator('#searchResults')).toContainText('dashboard search proof', { timeout: 2500 });
    expect(dashboardRequests).toHaveLength(0);
  });

  // --- Mark Current Dashboard Reviewed (review checkpoint button) ---

  test('clicking "Mark Current Dashboard Reviewed" disables the button while saving then re-enables', async ({ page }) => {
    // Intercept the POST so we can observe the disabled state mid-flight
    let resolveRequest;
    const requestPromise = new Promise((r) => { resolveRequest = r; });
    await page.route(/\/v1\/dashboard\/review-state/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      resolveRequest();
      // hold the response briefly so we can assert the disabled state
      await new Promise((r) => setTimeout(r, 200));
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ reviewDelta: { hasBaseline: true, feedbackAdded: 0, negativeAdded: 0, lessonsAdded: 0, blocksAdded: 0 } }),
      });
    });
    await page.goto('/dashboard');
    const btn = page.locator('#reviewCheckpointBtn');
    await btn.click();
    await requestPromise;
    await expect(btn).toHaveText('Saving...');
    await expect(btn).toBeDisabled();
    // After response, button re-enables. Its label is rewritten to reflect
    // post-baseline state (e.g. "Reset Review Baseline to Current State"); we
    // only assert that the loading state cleared.
    await expect(btn).toBeEnabled({ timeout: 5000 });
    await expect(btn).not.toHaveText('Saving...');
  });

  // --- DPO export button (lives inside the Export tab) ---

  test('clicking "Download training data" explains when nothing is recorded', async ({ page }) => {
    await page.unroute(/\/v1\/dpo\/export/);
    await page.route(/\/v1\/dpo\/export/, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ pairs: 0, records: [], ktoRecords: [], droppedByReason: { no_rejected_action_recorded: 1 } }),
    }));
    await page.goto('/dashboard#export');
    const exportBtn = page.locator('.export-btn', { hasText: /Download training data/ });
    await exportBtn.click();
    const status = page.locator('#exportStatus');
    await expect(status).toContainText('Nothing to download yet');
    await expect(status).toContainText('1 no agent command or reply recorded');
  });

  test('exportDpo POSTs for records and downloads the DPO pairs and KTO rows', async ({ page }) => {
    let exportRequest = null;
    await page.unroute(/\/v1\/dpo\/export/);
    await page.route(/\/v1\/dpo\/export/, (route) => {
      exportRequest = {
        method: route.request().method(),
        body: route.request().postDataJSON(),
      };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          pairCount: 2,
          records: [{ chosen: 'a', rejected: 'b' }, { chosen: 'c', rejected: 'd' }],
          ktoRecords: [{ prompt: 'p', completion: 'b', label: false }],
        }),
      });
    });
    await page.goto('/dashboard#export');
    const downloadPromise = page.waitForEvent('download');
    await page.locator('.export-btn', { hasText: /Download training data/ }).click();
    const download = await downloadPromise;
    await expect(page.locator('#exportStatus')).toHaveText('✓ Downloaded 2 DPO pairs and 1 labeled 👍/👎 example (KTO).');
    expect(exportRequest).toEqual({ method: 'POST', body: { includePairs: true } });
    const savedPath = await download.path();
    const saved = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
    expect(saved.format).toBe('thumbgate-training-data/v1');
    expect(saved.dpo).toEqual([{ chosen: 'a', rejected: 'b' }, { chosen: 'c', rejected: 'd' }]);
    expect(saved.kto).toEqual([{ prompt: 'p', completion: 'b', label: false }]);
  });

  // --- nav anchors ---

  test('nav: clicking Lessons navigates to /lessons', async ({ page }) => {
    await page.goto('/dashboard');
    await page.locator('nav a', { hasText: /^Lessons$/ }).click();
    await page.waitForURL(/\/lessons$/);
  });

  test('nav: omits Landing Page link and clicking ThumbGate logo navigates cleanly to /', async ({ page }) => {
    // Project keys are hashed ids now (KEY_RE in scripts/project-identity.js); a raw path is rejected with 400.
    await page.goto(`/dashboard?project=local_${'a'.repeat(64)}`);
    await expect(page.locator('nav a', { hasText: /Landing Page/i })).toHaveCount(0);
    await expect(page.locator('nav .nav-logo')).toHaveAttribute('href', '/');
    await page.locator('nav .nav-logo').click();
    await page.waitForURL((url) => url.pathname === '/' && !url.searchParams.has('project'));
  });

  // --- Gemini API Key (save button) ---

  test('clicking "Save" for Gemini API key shows success status', async ({ page }) => {
    await page.route(/\/v1\/settings\/gemini-key/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      // Emulate the actual fix I just shipped
      const postData = JSON.parse(route.request().postData() || '{}');
      if (postData.key === 'test-key') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, message: 'Key saved and validated.' }),
        });
      }
      return route.fulfill({ status: 400, body: JSON.stringify({ ok: false }) });
    });

    await page.goto('/dashboard');
    const input = page.locator('#geminiKeyInput');
    const btn = page.locator('button', { hasText: /^Save$/ });

    await input.fill('test-key');
    await btn.click();

    // Check success state
    await expect(input).toHaveAttribute('placeholder', '✓ Key saved to .env', { timeout: 3000 });
    await expect(page.locator('#chatHint')).toContainText(/Key validated|Gemini API key configured/);
  });
});
