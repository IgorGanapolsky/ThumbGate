const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { mockDashboardApis, loadFixture } = require('./helpers/mock-api');

function watch(page) {
  const log = [];
  page.on('pageerror', (e) => log.push(`pageerror: ${e.message} @ ${(e.stack || '').split('\n')[1] || ''}`));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') log.push(`console.${m.type()}: ${m.text()}`); });
  page.on('requestfailed', (r) => log.push(`failed: ${r.url()} ${r.failure() && r.failure().errorText}`));
  page.on('response', (r) => { if (r.status() >= 400) log.push(`${r.status()} ${r.url()}`); });
  return log;
}

test('DIAG real server noauto', async ({ browser }) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'));
  Object.assign(process.env, { THUMBGATE_API_KEY: 'tg_admin_e2e_key_9001', THUMBGATE_OPERATOR_KEY: 'tg_op_e2e_key_9002', THUMBGATE_FEEDBACK_DIR: tmp, GOOGLE_CLIENT_ID: 'pw.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 's' });
  const mod = require('../../src/api/server');
  const h = await mod.startServer({ port: 0, host: '127.0.0.1' });
  const ctx = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.57' } });
  const page = await ctx.newPage();
  const log = watch(page);
  await page.goto(`http://127.0.0.1:${h.port}/dashboard?noauto`);
  await page.waitForTimeout(3000);
  const state = await page.evaluate(() => ({ auth: document.getElementById('authBar').getAttribute('data-auth-state'), sso: getComputedStyle(document.getElementById('dashboardSsoButtons')).display, tg: typeof window.ThumbGateProjects, status: document.getElementById('authStatus').textContent }));
  await new Promise((r) => h.server.close(r));
  expect(JSON.stringify({ state, log }, null, 1)).toBe('DIAG');
});

test('DIAG hosted mocked', async ({ page }) => {
  const log = watch(page);
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'dashboard.html'), 'utf8').replace('__DASHBOARD_BOOTSTRAP_KEY__', '""').replace('__DASHBOARD_BOOTSTRAP_ENABLED__', 'false');
  await page.route('https://dashboard.test/dashboard', (route) => route.fulfill({ contentType: 'text/html', body: html }));
  await page.route(/\/v1\/auth\/session$/, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: true, tier: 'Enterprise' }) }));
  await mockDashboardApis(page, { feedbackStats: { total: 0, totalPositive: 0, totalNegative: 0, activeGateCount: 43, tier: 'Enterprise' } });
  await page.goto('https://dashboard.test/dashboard');
  await page.waitForTimeout(3000);
  const state = await page.evaluate(() => ({ auth: document.getElementById('authBar').getAttribute('data-auth-state'), total: document.getElementById('statTotal').textContent, tg: typeof window.ThumbGateProjects }));
  expect(JSON.stringify({ state, log }, null, 1)).toBe('DIAG');
});

test('DIAG index and pricing', async ({ page }) => {
  await page.goto('/');
  const idx = await page.evaluate(() => ({
    primary: (document.querySelector('[data-primary-checkout]') || {}).outerHTML?.slice(0, 1500),
    loopSteps: document.querySelectorAll('.loop-step').length,
    dataLoop: [...document.querySelectorAll('[data-loop-step]')].map((e) => e.tagName + ':' + e.getAttribute('data-loop-step')).slice(0, 8),
    proofLinks: [...document.querySelectorAll('a[href="#proof"], .proof-link')].map((e) => e.outerHTML.slice(0, 200)),
    proofSection: !!document.getElementById('proof'),
    h1: document.querySelector('.hero h1')?.textContent,
  }));
  await page.goto('/pricing');
  const pr = await page.evaluate(() => [...document.querySelectorAll('a[data-pilot-link]')].map((e) => e.outerHTML.slice(0, 400)));
  expect(JSON.stringify({ idx, pr }, null, 1)).toBe('DIAG');
});
