'use strict';

// Revenue-funnel measurement (docs/decisions/2026-11-24-revenue-funnel-activation.md):
// the first gate firing is ThumbGate's activation event. These tests pin down
// that (1) the public KPI counts the event name production CLIs actually send,
// and (2) a rejected account key never loses the activation or causes a retry storm.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tracker = require('../scripts/activation-tracker');

function startServer(handler) {
  return new Promise((resolve) => {
    const hits = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        hits.push({ path: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
        const status = handler(req);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, hits, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function tempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-first-block-'));
}

function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['THUMBGATE_NO_TELEMETRY', 'DO_NOT_TRACK', 'NODE_TEST_CONTEXT', 'NODE_ENV',
    'THUMBGATE_API_KEY', 'THUMBGATE_PRO_KEY', 'THUMBGATE_LICENSE', 'THUMBGATE_OPERATOR_KEY']) delete env[k];
  env.THUMBGATE_TELEMETRY = '1'; // pings are opt-in
  return env;
}

test('summarizeFirstBlockEvents counts production first_block events once per install', () => {
  const summary = tracker.summarizeFirstBlockEvents([
    { eventType: 'first_block', installId: 'a', visitorType: 'real_user' },
    { eventType: 'first_block', installId: 'a', visitorType: 'real_user' }, // retry duplicate
    { eventType: 'first_block', installId: 'b' },
    { eventType: 'first_blocked_tool_call', installId: 'c', minutesSinceInstall: 2 },
    { eventType: 'first_block', installId: 'd', visitorType: 'ci' },
    { eventType: 'first_block', installId: 'e', visitorType: 'owner' },
    { eventType: 'cli_capture', installId: 'f' },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.medianMinutes, 2);
});

test('summarizeActivationFunnel counts activated -> shown -> checkout, skipping internal traffic', () => {
  const funnel = tracker.summarizeActivationFunnel([
    { eventType: 'cli_init', clientType: 'cli', installId: 'a' },
    { eventType: 'cli_init', clientType: 'cli', installId: 'b' },
    { eventType: 'cli_init', clientType: 'cli', installId: 'z', visitorType: 'owner' },
    { eventType: 'first_block', clientType: 'cli', installId: 'a' },
    { eventType: 'first_block', clientType: 'cli', installId: 'a' },
    { eventType: 'first_block', clientType: 'cli', installId: 'z', visitorType: 'owner' },
    { eventType: 'first_block_upsell_shown', clientType: 'cli', installId: 'a' },
    { eventType: 'cli_limit_hit', clientType: 'cli', installId: 'b' },
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'cli', utmMedium: 'first_block' },
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'cli', utmMedium: 'first_block', utmTerm: 'claude_code_plugin' },
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'website' },
    { eventType: 'checkout_interstitial_cta_clicked', clientType: 'web', utmSource: 'cli' },
    { eventType: 'checkout_success_page_view', clientType: 'web', utmSource: 'cli_nudge' },
    { eventType: 'checkout_interstitial_view', utmSource: 'cli', visitorType: 'bot' },
  ]);
  assert.deepEqual(funnel, {
    cliInstalls: 2,
    activatedInstalls: 1,
    versionSweepInstallsExcluded: 0,
    upsellCapableActivatedInstalls: 0,
    upsellShownInstalls: 1,
    upsellSkippedInstalls: 0,
    upsellSkippedByReason: {},
    ruleCapHitInstalls: 0,
    limitHitInstalls: 1,
    runtimeSkewInstalls: 0,
    runtimeAutoUpdatedInstalls: 0,
    runtimeAutoUpdateFailedInstalls: 0,
    activatedReturnedNextDayInstalls: 0,
    activatedProViewInstalls: 0,
    byAgent: { unknown: { installs: 2, activated: 1 } },
    cliCheckoutViews: 2,
    cliCheckoutClicks: 1,
    cliCheckoutPaidPageViews: 1,
    firstBlockCheckoutViews: 2,
    firstBlockCheckoutViewsByChannel: { claudeCodePlugin: 1, other: 1 },
    funnelStages: { demoDoneInstalls: 0, hookVerifiedInstalls: 0, realWarnInstalls: 0, realDenyInstalls: 1, realWarnOrDenyInstalls: 1, returnedLaterDayInstalls: 0 },
    coverage: funnel.coverage,
  });
  // Pings are opt-in since 1.85.0, so the funnel says its counts are a floor.
  assert.equal(funnel.coverage.optInSinceVersion, '1.85.0');
  assert.match(funnel.coverage.note, /floor/);
});

test('summarizeActivationFunnel reports upgrade-capable activations and hook-runtime update results', () => {
  const funnel = tracker.summarizeActivationFunnel([
    { eventType: 'first_block', clientType: 'cli', installId: 'old', version: '1.39.1' },
    { eventType: 'first_block', clientType: 'cli', installId: 'new', version: '1.40.13' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'new', version: '1.42.0' },
    { eventType: 'first_block', clientType: 'cli', installId: 'pk', pkgVersion: '1.40.14' },
    { eventType: 'runtime_version_skew', clientType: 'cli', installId: 'old', version: '1.42.0' },
    { eventType: 'runtime_version_skew', clientType: 'cli', installId: 'new', version: '1.42.0' },
    { eventType: 'runtime_auto_update', clientType: 'cli', installId: 'old', reasonCode: 'install-failed' },
    { eventType: 'runtime_auto_update', clientType: 'cli', installId: 'new', reasonCode: 'install-failed' },
    { eventType: 'runtime_auto_update', clientType: 'cli', installId: 'new', reasonCode: 'updated', version: '1.42.0' },
    { eventType: 'runtime_auto_update', clientType: 'cli', installId: 'own', reasonCode: 'updated', visitorType: 'owner' },
  ]);
  assert.equal(funnel.activatedInstalls, 3);
  assert.equal(funnel.upsellCapableActivatedInstalls, 2);
  assert.equal(funnel.runtimeSkewInstalls, 2);
  assert.equal(funnel.runtimeAutoUpdatedInstalls, 1);
  assert.equal(funnel.runtimeAutoUpdateFailedInstalls, 1);
});

test('summarizeActivationFunnel date-gates upsellCapableActivatedInstalls to post-instrumentation events', () => {
  const funnel = tracker.summarizeActivationFunnel([
    { eventType: 'first_block', clientType: 'cli', installId: 'pre', pkgVersion: '1.100.0', receivedAt: '2026-12-12T17:32:59Z' },
    { eventType: 'first_block', clientType: 'cli', installId: 'post', pkgVersion: '1.100.0', receivedAt: '2026-12-12T17:33:00Z' },
    { eventType: 'first_block', clientType: 'cli', installId: 'shown-pre', pkgVersion: '1.100.0', receivedAt: '2026-12-11T20:00:00Z' },
    { eventType: 'first_block_upsell_shown', clientType: 'cli', installId: 'shown-pre', pkgVersion: '1.100.0', receivedAt: '2026-12-11T20:00:01Z' },
  ]);
  assert.equal(funnel.activatedInstalls, 3);
  assert.equal(funnel.upsellCapableActivatedInstalls, 2);
});

test('summarizeFirstBlockEvents keeps a later timing sample for an install already counted', () => {
  const summary = tracker.summarizeFirstBlockEvents([
    { eventType: 'first_block', installId: 'a', visitorType: 'real_user' },
    { eventType: 'first_blocked_tool_call', installId: 'a', visitorType: 'real_user', minutesSinceInstall: 2 },
    { eventType: 'first_block', installId: 'b', visitorType: 'real_user' },
  ]);
  assert.deepEqual(summary, { count: 2, medianMinutes: 2, under5MinutesCount: 1 });
});

test('the first_block payload carries the CLI visitor classification', async () => {
  const { server, hits, baseUrl } = await startServer(() => 204);
  const stateDir = tempStateDir();
  try {
    await tracker.reportFirstBlockActivation({
      awaitDelivery: true, apiBaseUrl: baseUrl, stateDir, env: cleanEnv(), installId: 'inst_v', homeDir: stateDir,
    });
    assert.equal(hits[0].path, '/v1/telemetry/ping');
    assert.ok(['real_user', 'owner', 'ci'].includes(hits[0].body.visitorType), `got ${hits[0].body.visitorType}`);
  } finally {
    server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a 401 on the account route falls back to an anonymous ping and stops retrying that key', async () => {
  const { server, hits, baseUrl } = await startServer((req) => (req.url === '/v1/activation/first-block' ? 401 : 204));
  const stateDir = tempStateDir();
  const env = cleanEnv();
  try {
    const first = await tracker.reportFirstBlockActivation({
      awaitDelivery: true, apiKey: 'stale-key', apiBaseUrl: baseUrl, stateDir, env, installId: 'inst_1', homeDir: stateDir,
    });
    assert.equal(first.reported, true);
    assert.equal(first.fallback, 'anonymous');
    assert.deepEqual(hits.map((h) => h.path), ['/v1/activation/first-block', '/v1/telemetry/ping']);
    assert.equal(hits[1].auth, null, 'the anonymous ping must not carry the key');
    assert.equal(hits[1].body.eventType, 'first_block');

    const marker = JSON.parse(fs.readFileSync(path.join(stateDir, 'activation-recorded.json'), 'utf8'));
    assert.ok(marker.firstBlockAnonReportedAt);
    assert.ok(marker.firstBlockAuthRejectedKeyHash);
    assert.ok(!JSON.stringify(marker).includes('stale-key'), 'marker must never store the raw key');

    const second = await tracker.reportFirstBlockActivation({
      awaitDelivery: true, apiKey: 'stale-key', apiBaseUrl: baseUrl, stateDir, env, homeDir: stateDir,
    });
    assert.equal(second.alreadyReported, true);
    assert.equal(hits.length, 2, 'no further requests with the rejected key');

    // A new key gets one fresh try on the account route.
    await tracker.reportFirstBlockActivation({
      awaitDelivery: true, apiKey: 'new-key', apiBaseUrl: baseUrl, stateDir, env, homeDir: stateDir,
    });
    assert.equal(hits[2].path, '/v1/activation/first-block');
  } finally {
    server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a valid key still reports on the account route only', async () => {
  const { server, hits, baseUrl } = await startServer(() => 200);
  const stateDir = tempStateDir();
  try {
    const res = await tracker.reportFirstBlockActivation({
      awaitDelivery: true, apiKey: 'good-key', apiBaseUrl: baseUrl, stateDir, env: cleanEnv(), homeDir: stateDir,
    });
    assert.equal(res.reported, true);
    assert.deepEqual(hits.map((h) => h.path), ['/v1/activation/first-block']);
    assert.equal(hits[0].auth, 'Bearer good-key');
  } finally {
    server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('summarizeInstallVersions counts each CLI install once, by its newest hook-side ping', () => {
  const v = tracker.summarizeInstallVersions([
    { eventType: 'cli_capture', clientType: 'cli', installId: 'a', version: '1.39.1', receivedAt: '2026-11-20T00:00:00Z' },
    { eventType: 'first_block', clientType: 'cli', installId: 'a', version: '1.43.0', receivedAt: '2026-11-25T00:00:00Z' },
    { eventType: 'runtime_version_skew', clientType: 'cli', installId: 'b', version: '1.43.0', receivedAt: '2026-11-25T00:00:00Z' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'b', version: '1.40.2', receivedAt: '2026-11-24T00:00:00Z' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'c', pkgVersion: '1.42.1', receivedAt: '2026-11-25T00:00:00Z' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'o', version: '1.43.0', visitorType: 'owner' },
    { eventType: 'landing_page_view', clientType: 'web', installId: 'w', version: '1.43.0' },
  ], '1.43.0');
  assert.equal(v.installs, 3);
  assert.equal(v.onCurrent, 1);
  assert.equal(v.onCurrentShare, 33.3);
  assert.equal(v.onUpsellCapable, 2);
  assert.deepEqual(v.topVersions.map((t) => t.version).sort(), ['1.40.2', '1.42.1', '1.43.0']);
});

test('summarizeInstallVersions separates the silent-updater installs and the recently active ones', () => {
  const v = tracker.summarizeInstallVersions([
    { eventType: 'cli_capture', clientType: 'cli', installId: 'a', version: '1.87.0', receivedAt: '2026-12-07T00:00:00Z' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'b', version: '1.74.0', receivedAt: '2026-12-06T00:00:00Z' },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'c', version: '1.60.0', receivedAt: '2026-11-20T00:00:00Z' },
  ], '1.87.0', Date.parse('2026-12-07T12:00:00Z'));
  assert.equal(v.installs, 3);
  assert.equal(v.onAutoUpdate, 2);
  assert.equal(v.activeLast7d, 2);
  assert.equal(v.activeLast7dOnCurrent, 1);
  // Only an old ping on file: nobody is active at the reporting time.
  const dormant = tracker.summarizeInstallVersions([
    { eventType: 'cli_capture', clientType: 'cli', installId: 'z', version: '1.60.0', receivedAt: '2026-11-15T00:00:00Z' },
  ], '1.87.0', Date.parse('2026-12-07T12:00:00Z'));
  assert.equal(dormant.activeLast7d, 0);
});

test('summarizeActivationFunnel counts activated installs that return after 24h or view Pro pricing', () => {
  const day = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const funnel = tracker.summarizeActivationFunnel([
    { eventType: 'first_block', clientType: 'cli', installId: 'back', timestamp: new Date(t0).toISOString() },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'back', timestamp: new Date(t0 + day + 1000).toISOString() },
    { eventType: 'first_block', clientType: 'cli', installId: 'once', timestamp: new Date(t0).toISOString() },
    { eventType: 'cli_capture', clientType: 'cli', installId: 'once', timestamp: new Date(t0 + 1000).toISOString() },
    { eventType: 'cli_pro_view', clientType: 'cli', installId: 'once', timestamp: new Date(t0 + 2000).toISOString() },
    { eventType: 'cli_pro_view', clientType: 'cli', installId: 'never-activated', timestamp: new Date(t0).toISOString() },
  ]);
  assert.equal(funnel.activatedInstalls, 2);
  assert.equal(funnel.activatedReturnedNextDayInstalls, 1);
  assert.equal(funnel.activatedProViewInstalls, 1);
});

test('summarizeActivationFunnel segments installs and activations by coding agent', () => {
  const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
  const { detectAgent } = require('../scripts/cli-telemetry');
  assert.equal(detectAgent({ CLAUDECODE: '1' }), 'claude-code');
  assert.equal(detectAgent({ CURSOR_TRACE_ID: 'x' }), 'cursor');
  assert.equal(detectAgent({ CODEX_HOME: '/h' }), 'codex');
  assert.equal(detectAgent({}), 'other');
  const out = summarizeActivationFunnel([
    { installId: 'a', clientType: 'cli', agent: 'claude-code', eventType: 'cli_init' },
    { installId: 'a', clientType: 'cli', agent: 'claude-code', eventType: 'first_block' },
    { installId: 'b', clientType: 'cli', agent: 'cursor', eventType: 'cli_init' },
    { installId: 'c', clientType: 'cli', eventType: 'cli_init' },
  ]);
  assert.deepEqual(out.byAgent, {
    'claude-code': { installs: 1, activated: 1 },
    cursor: { installs: 1, activated: 0 },
    unknown: { installs: 1, activated: 0 },
  });
});

test('agent segmentation ignores hostile agent names such as __proto__', () => {
  const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
  const out = summarizeActivationFunnel([
    { installId: 'x', clientType: 'cli', agent: '__proto__', eventType: 'first_block' },
  ]);
  assert.deepEqual(out.byAgent, { unknown: { installs: 1, activated: 1 } });
  assert.equal({}.installs, undefined, 'Object.prototype must stay clean');
});

test('agent attribution stays with the agent that fired the gate', () => {
  const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
  const out = summarizeActivationFunnel([
    { installId: 'a', clientType: 'cli', agent: 'other', eventType: 'cli_init' },
    { installId: 'a', clientType: 'cli', agent: 'claude-code', eventType: 'first_block' },
    { installId: 'a', clientType: 'cli', agent: 'other', eventType: 'cli_stats' },
  ]);
  assert.deepEqual(out.byAgent, { 'claude-code': { installs: 1, activated: 1 } });
});

test('paidPath splits first-block checkout views by channel from the server-side view event alone', () => {
  const out = tracker.summarizePaidPath([
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'cli', utmMedium: 'first_block', utmTerm: 'claude_code_plugin' },
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'cli', utmMedium: 'first_block', utmTerm: 'claude_code_plugin', visitorType: 'bot' },
    { eventType: 'checkout_interstitial_view', clientType: 'web', utmSource: 'cli', utmMedium: 'first_block' },
  ]);
  assert.equal(out.firstBlockCheckoutViews, 2);
  assert.deepEqual(out.firstBlockCheckoutViewsByChannel, { claudeCodePlugin: 1, other: 1 });
});
