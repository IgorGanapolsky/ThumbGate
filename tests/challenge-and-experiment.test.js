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

test('dashboard.html implements live SSE reconnect, full dashboard refresh, and visibility-aware fallback poll', () => {
  const dash = read('public/dashboard.html');
  assert.match(dash, /startLiveFallbackPoll/);
  assert.match(dash, /scheduleLiveRefresh/);
  assert.match(dash, /__liveReconnectDelayMs/);
  assert.match(dash, /loadDashboardData\(\)/);
});
