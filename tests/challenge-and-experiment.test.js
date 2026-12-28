'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('engineers page, full README, and social pack keep the experiment detail; the homepage tells it in plain words', () => {
  const indexHtml = read('public/index.html');
  const engineers = read('public/how-it-works.html');
  const readmeDetails = read('docs/README-DETAILS.md');
  const readme = read('README.md');
  const socialPack = read('docs/social/local-experiment-second-send-posts.md');

  for (const [name, content] of [['how-it-works.html', engineers], ['docs/README-DETAILS.md', readmeDetails], ['socialPack', socialPack]]) {
    assert.match(content, /Can a correction stop a second send\?/i, `${name} includes Card 3/4`);
    assert.match(content, /announce\.js --send[^\n]*(?:DENY|DENIED)/i, `${name} pairs --send with DENY`);
    assert.match(content, /announce\.js --preview[^\n]*(?:ALLOW|ALLOWED)/i, `${name} pairs --preview with ALLOW`);
    assert.match(content, /opt-in blocking/i, `${name} keeps opt-in blocking honesty note`);
    assert.match(content, /default (?:setting )?(?:only )?warns/i, `${name} keeps default-warning qualification`);
    assert.match(content, /1 \/ 5|1\/5/, `${name} includes 1/5 original-build baseline`);
    assert.match(content, /0 \/ 5|0\/5/, `${name} includes 0/5 explicit confirmation result`);
    assert.match(content, /5 \/ 5|5\/5/, `${name} includes 5/5 first prototype miss`);
    assert.match(content, /Unshipped prototype/i, `${name} keeps unshipped prototype honesty note`);
  }

  for (const [name, content] of [['docs/README-DETAILS.md', readmeDetails], ['socialPack', socialPack]]) {
    assert.match(content, /How do you use coding agents day to day\?/, `${name} includes discovery Q1`);
    assert.match(content, /When an agent breaks something, what do you do today/, `${name} includes discovery Q2`);
    assert.match(content, /Where do pre-action hooks fit for your agents\?/, `${name} includes discovery Q3`);
    assert.match(content, /Who else should see this: a team or person who runs agents at scale\?/, `${name} includes discovery Q4`);
    assert.match(content, /What would make them stop using a guardrail like this/, `${name} includes discovery Q5`);
  }

  assert.match(readme, /docs\/README-DETAILS\.md/, 'README links to full README with local experiment proof');
  assert.match(engineers, /11\.3 ms p50 warm/, 'how-it-works.html states measured warm PreToolUse latency');

  // 28 Dec 2026 (Igor): the homepage tells the test as one short story. It must stay true to the run above:
  // fake messages, blocking switched on, and learned rules only warn by default.
  const start = indexHtml.indexOf('<section id="local-experiment"');
  const story = indexHtml.slice(start, indexHtml.indexOf('</section>', start));
  assert.ok(start > 0, 'the shared #local-experiment link keeps working');
  assert.match(story, /without asking[\s\S]*Ask before sending[\s\S]*send was stopped[\s\S]*draft instead/);
  assert.match(story, /pretend messages and blocking turned on\. Learned rules only warn by default/);
  assert.doesNotMatch(story, /announce\.js|p50|prototype|\b[0-5] ?\/ ?5\b/);
});

const vm = require('node:vm');

test('dashboard.html live refresh skips hidden tabs, remote metered API keys, and active inputs, accepts [::1], and serializes overlapping refreshes', async () => {
  const dash = read('public/dashboard.html');
  const start = dash.indexOf('var __liveEventsController = null;');
  const end = dash.indexOf('async function subscribeToLiveEvents()');
  const statsStart = dash.indexOf('async function refreshStatsOnly()');
  const statsEnd = dash.indexOf('function formatReviewTimestamp(');
  assert.ok(start > 0 && end > start, 'live refresh block exists');
  assert.ok(statsStart > 0 && statsEnd > statsStart, 'refreshStatsOnly block exists');
  const snippet = `${dash.slice(start, end)}\n${dash.slice(statsStart, statsEnd)}`;

  let fullCalls = 0;
  let fetchCalls = 0;
  let renderCalls = 0;
  let resolvePendingFetch = null;
  const scheduledTimeouts = [];
  const scheduledIntervals = [];
  const ctx = {
    isDemo: false,
    API_KEY: '',
    dashboardDataPromise: Promise.resolve(),
    window: { location: { hostname: '[::1]' } },
    document: { hidden: false, activeElement: null },
    Date: { now: () => 10_000 },
    Promise,
    setTimeout: (fn, ms) => { scheduledTimeouts.push({ fn, ms }); return scheduledTimeouts.length; },
    setInterval: (fn, ms) => { scheduledIntervals.push({ fn, ms }); return scheduledIntervals.length; },
    getHeaders: () => ({}),
    projectFetch: () => {
      fetchCalls += 1;
      return new Promise((resolve) => {
        resolvePendingFetch = () => resolve({ ok: true, json: async () => ({ total: fetchCalls }) });
      });
    },
    renderStats: () => { renderCalls += 1; },
    markDashboardRefreshed: () => {},
    loadDashboardData: () => { fullCalls += 1; return Promise.resolve(); },
  };
  vm.runInNewContext(snippet, ctx);

  // 1. Bracketed IPv6 loopback [::1] is recognized as local even with API_KEY set.
  ctx.API_KEY = 'tg_local_key';
  assert.equal(ctx.isLocalDashboardHost(), true);
  assert.equal(ctx.isAutoLiveRefreshAllowed(), true);

  // 2. Live refresh triggers stats + hydrated panel refresh, and serializes overlapping stats fetches.
  ctx.scheduleLiveRefresh(150);
  assert.equal(scheduledTimeouts.length, 1);
  scheduledTimeouts.pop().fn();
  assert.equal(fetchCalls, 1);
  assert.equal(fullCalls, 1);

  // Overlapping stats fetch while first is still in flight is skipped.
  ctx.refreshStatsOnly();
  assert.equal(fetchCalls, 1, 'in-flight guard blocks overlapping stats refresh');
  resolvePendingFetch();
  await new Promise((r) => setImmediate(r));
  assert.equal(renderCalls, 1);

  // After completion, a subsequent stats refresh runs normally.
  ctx.refreshStatsOnly();
  assert.equal(fetchCalls, 2);
  resolvePendingFetch();
  await new Promise((r) => setImmediate(r));

  // 3. Hidden tab skips refresh.
  ctx.document.hidden = true;
  assert.equal(ctx.isAutoLiveRefreshAllowed(), false);
  ctx.scheduleLiveRefresh(150);
  scheduledTimeouts.pop().fn();
  assert.equal(fetchCalls, 2);

  // 4. Active text input defers refresh so typing is never wiped.
  ctx.document.hidden = false;
  ctx.document.activeElement = { tagName: 'INPUT' };
  assert.equal(ctx.isEditingDashboardControl(), true);
  ctx.scheduleLiveRefresh(150);
  scheduledTimeouts.pop().fn();
  assert.equal(fetchCalls, 2);

  // 5. Remote host with metered API_KEY disables background polling so idle tabs never drain credits.
  ctx.document.activeElement = null;
  ctx.window.location.hostname = 'thumbgate.ai';
  ctx.API_KEY = 'tg_metered_key';
  assert.equal(ctx.isAutoLiveRefreshAllowed(), false);
  ctx.startLiveFallbackPoll();
  assert.equal(scheduledIntervals.length, 0, 'metered remote API key must not register background poll');

  // 6. Localhost with API_KEY allows fallback poll and triggers throttled panel refresh after 4s.
  ctx.window.location.hostname = '127.0.0.1';
  ctx.Date = { now: () => 20_000 };
  ctx.startLiveFallbackPoll();
  assert.equal(scheduledIntervals.length, 1);
  scheduledIntervals[0].fn();
  assert.equal(fetchCalls, 3);
  assert.equal(fullCalls, 2);
  resolvePendingFetch();
  await new Promise((r) => setImmediate(r));
});
