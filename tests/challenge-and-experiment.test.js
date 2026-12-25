'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('landing page, full README, and social pack highlight both Local Experiment cards, honest scope notes, and 5 discovery questions', () => {
  const indexHtml = read('public/index.html');
  const readmeDetails = read('docs/README-DETAILS.md');
  const readme = read('README.md');
  const socialPack = read('docs/social/local-experiment-second-send-posts.md');

  for (const [name, content] of [['index.html', indexHtml], ['docs/README-DETAILS.md', readmeDetails], ['socialPack', socialPack]]) {
    assert.match(content, /Can a correction stop a second send\?/i, `${name} includes Card 3/4`);
    assert.match(content, /announce\.js --send/, `${name} includes --send DENY proof`);
    assert.match(content, /announce\.js --preview/, `${name} includes --preview ALLOW proof`);
    assert.match(content, /opt-in blocking/i, `${name} keeps opt-in blocking honesty note`);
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
  assert.match(indexHtml, /11\.3 ms p50 warm/, 'index.html states measured warm PreToolUse latency');
});

const vm = require('node:vm');

test('dashboard.html live refresh skips hidden tabs, remote metered API keys, and active inputs while refreshing localhost stats', () => {
  const dash = read('public/dashboard.html');
  const start = dash.indexOf('var __liveEventsController = null;');
  const end = dash.indexOf('async function subscribeToLiveEvents()');
  assert.ok(start > 0 && end > start, 'live refresh block exists');
  const snippet = dash.slice(start, end);

  let statsCalls = 0;
  let fullCalls = 0;
  const scheduledTimeouts = [];
  const scheduledIntervals = [];
  const ctx = {
    isDemo: false,
    API_KEY: '',
    window: { location: { hostname: '127.0.0.1' } },
    document: { hidden: false, activeElement: null },
    setTimeout: (fn, ms) => { scheduledTimeouts.push({ fn, ms }); return scheduledTimeouts.length; },
    setInterval: (fn, ms) => { scheduledIntervals.push({ fn, ms }); return scheduledIntervals.length; },
    refreshStatsOnly: () => { statsCalls += 1; },
    loadDashboardData: () => { fullCalls += 1; },
  };
  vm.runInNewContext(snippet, ctx);

  // 1. Localhost with visible tab and no active input refreshes stats without triggering a duplicate full rebuild.
  assert.equal(ctx.isAutoLiveRefreshAllowed(), true);
  ctx.scheduleLiveRefresh(150);
  assert.equal(scheduledTimeouts.length, 1);
  scheduledTimeouts.pop().fn();
  assert.equal(statsCalls, 1);
  assert.equal(fullCalls, 0);

  // 2. Hidden tab skips refresh.
  ctx.document.hidden = true;
  assert.equal(ctx.isAutoLiveRefreshAllowed(), false);
  ctx.scheduleLiveRefresh(150);
  scheduledTimeouts.pop().fn();
  assert.equal(statsCalls, 1);

  // 3. Active text input defers refresh so typing is never wiped.
  ctx.document.hidden = false;
  ctx.document.activeElement = { tagName: 'INPUT' };
  assert.equal(ctx.isEditingDashboardControl(), true);
  ctx.scheduleLiveRefresh(150);
  scheduledTimeouts.pop().fn();
  assert.equal(statsCalls, 1);

  // 4. Remote host with metered API_KEY disables background polling so idle tabs never drain credits.
  ctx.document.activeElement = null;
  ctx.window.location.hostname = 'thumbgate.ai';
  ctx.API_KEY = 'tg_metered_key';
  assert.equal(ctx.isAutoLiveRefreshAllowed(), false);
  ctx.startLiveFallbackPoll();
  assert.equal(scheduledIntervals.length, 0, 'metered remote API key must not register background poll');

  // 5. Localhost with API_KEY still allows fallback poll.
  ctx.window.location.hostname = '127.0.0.1';
  ctx.startLiveFallbackPoll();
  assert.equal(scheduledIntervals.length, 1);
  scheduledIntervals[0].fn();
  assert.equal(statsCalls, 2);
  assert.equal(fullCalls, 0);
});
