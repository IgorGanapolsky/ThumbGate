'use strict';

// GET /v1/metrics/real must report people apart from bots and from visitors nothing is known about.

process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildRealMetrics } = require('../scripts/metrics-real');
const { classifyTelemetryAudience } = require('../scripts/telemetry-analytics');

const TRUNCATED = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CHROME = `${TRUNCATED} (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36`;
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
const isBot = (clientType, userAgent) => classifyTelemetryAudience({ clientType, userAgent, eventType: 'landing_page_view', visitorId: 'v1' }).isBot;

function web(days, visitorId, userAgent, extra = {}) {
  const { isBot: isBotTraffic, isInternal, isTest } = classifyTelemetryAudience({ clientType: 'web', userAgent, eventType: 'landing_page_view', visitorId });
  return { receivedAt: daysAgo(days), clientType: 'web', eventType: 'landing_page_view', visitorId, userAgent, isBotTraffic, isInternal, isTest, ...extra };
}

test('people, unknown and automated visitors are counted apart, and Node installs still count', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-people-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (days, installId, visitorType) => ({ receivedAt: daysAgo(days), clientType: 'cli', eventType: 'cli_init', installId, visitorType, userAgent: 'node' });
  const rows = [
    cli(20, 'i-old', 'real_user'), web(20, 'person-old', CHROME, { ingest: 'beacon' }), web(20, 'script-old', 'python-requests/2.32'),
    web(2, 'person', CHROME), web(2, 'person', CHROME, { ingest: 'beacon' }),
    web(2, 'no-script', CHROME),
    web(1, 'scanner', TRUNCATED), web(1, 'node-script', 'node'),
    cli(1, 'i-new', 'real_user'), cli(1, 'i-owner', 'owner'), cli(1, 'i-ci', 'ci'),
  ];
  fs.writeFileSync(path.join(dir, 'telemetry-pings.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const { people } = await buildRealMetrics({ feedbackDir: dir, paidOrders: null, currentVersion: '1.0.0' });
  assert.deepEqual(people.last7Days, { people: 1, unknown: 1, automated: 2, activeInstalls: 1 });
  assert.deepEqual(people.last30Days, { people: 2, unknown: 1, automated: 3, activeInstalls: 2 });
  assert.equal(people.partial, false);
  assert.deepEqual(Object.keys(people.definitions), ['people', 'unknown', 'automated', 'activeInstalls', 'partial']);
  assert.doesNotMatch(JSON.stringify(people), /person-old|no-script|scanner|i-new/, 'counts only, no visitor or install ids');
});

test('script clients and the truncated browser string are bots on web page events', () => {
  for (const agent of [TRUNCATED, 'python-requests/2.32.3', 'python-httpx/0.28', 'Python/3.12 aiohttp/3.11', 'Go-http-client/2.0', 'okhttp/4.12.0', 'axios/1.7.9', 'node-fetch/1.0', 'undici', 'node']) {
    assert.equal(isBot('web', agent), true, agent);
  }
});

test('full browser strings stay unflagged, and a CLI ping is not a bot because it comes from Node', () => {
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
  for (const agent of [CHROME, `${CHROME} Edg/143.0.0.0`, safari]) assert.equal(isBot('web', agent), false, agent);
  for (const agent of ['node', 'undici', 'axios/1.7.9']) assert.equal(isBot('cli', agent), false, agent);
});
