'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { __test__ } = require('../src/api/server');
const { posthogTelemetryContext, appendTelemetryPing } = __test__;
const { createPosthogTelemetry, buildPosthogEvent } = require('../scripts/posthog-telemetry');

const KEY = 'phc_fixture_ingestion_token_not_a_real_key';
const ENV = { THUMBGATE_POSTHOG_ENABLED: '1', POSTHOG_API_KEY: KEY, POSTHOG_HOST: 'https://us.i.posthog.com' };
const INSTALL = 'c70aa85a-4707-4c22-9a58-b1056ec4a508';
const SESSION = '31497884-7a56-4277-a54c-e2c1cd321c1a';
const AT = '2026-12-15T01:00:00.000Z';
const cli = (eventType = 'cli_init', extra = {}) => ({
  eventType, clientType: 'cli', installId: INSTALL, sessionId: SESSION,
  visitorType: 'real_user', audience: 'external', isExternal: true,
  receivedAt: AT, version: '1.101.2', agent: 'claude-code', platform: 'linux', ...extra,
});
const web = (eventType = 'checkout_interstitial_shown', extra = {}) => ({
  eventType, clientType: 'web', visitorId: 'visitor_mj7ad8g0_0123456789ab',
  page: '/checkout/pro', audience: 'external', isExternal: true, receivedAt: AT, ...extra,
});
const context = { origin: 'client_reported' };
const response = (row, result = 'ok', status = 200, details) => ({
  status, headers: { get: () => null },
  json: async () => ({ results: { [row.batch[0].uuid]: { result, details } } }),
});

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-posthog-'));
  let clock = Date.parse(AT);
  const calls = [];
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return response(body);
  });
  const settings = { feedbackDir: dir, env: ENV, now: () => clock, random: () => 0, fetchImpl, ...options };
  const delivery = createPosthogTelemetry(settings);
  t.after(() => { delivery.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, delivery, settings, calls, advance: (ms) => { clock += ms; } };
}

test('canonical CLI stages have stable installation identity; duplicate init and unsafe identities are excluded', () => {
  const init = buildPosthogEvent(cli(), context);
  const activation = buildPosthogEvent(cli('first_block', { sessionId: null }), context);
  assert.equal(init.distinct_id, activation.distinct_id);
  assert.match(init.distinct_id, /^thumbgate:install:[a-f0-9]{64}$/);
  assert.equal(init.timestamp, AT);
  assert.equal(init.properties.capture_origin, 'client_reported');
  assert.equal(init.properties.event_time_basis, 'server_received');
  assert.deepEqual(init.options, { process_person_profile: false });
  assert.equal(init.properties.$geoip_disable, true);
  assert.equal(buildPosthogEvent(cli('cli_init', { sessionId: null }), context), null);
  assert.equal(buildPosthogEvent(cli('first_block', { installId: 'person@example.test' }), context), null);
  assert.equal(buildPosthogEvent(web('checkout_interstitial_shown', { visitorId: INSTALL }), context), null);
});

test('only external real CLI observations pass; raw exclusion flags can only reject', () => {
  for (const changes of [
    { visitorType: 'owner' }, { visitorType: 'ci' }, { visitorType: 'bot' },
    { visitorType: 'test' }, { visitorType: 'internal' }, { visitorType: undefined },
    { audience: 'test' }, { isExternal: false }, { isTest: true }, { isInternal: true },
    { isBotTraffic: true }, { demo: true }, { clientType: 'web' },
  ]) assert.equal(buildPosthogEvent(cli('first_block', changes), context), null, JSON.stringify(changes));
  for (const payload of [{ demo: 1 }, { isTest: true }, { props: { isInternal: 'true' } }, { is_test: '1' }]) {
    assert.equal(buildPosthogEvent(cli(), { ...context, payload }), null);
  }
  assert.equal(buildPosthogEvent(cli('first_blocked_tool_call', { source: 'dashboard_onboarding_sandbox' }), context), null);
});

test('public payloads cannot forge checkout completion, paid events, server origin, or the startup diagnostic', () => {
  for (const event of ['stripe_redirect_started', 'pro_checkout_direct_stripe', 'purchase', 'checkout_paid_confirmed', 'thumbgate_posthog_started']) {
    assert.equal(buildPosthogEvent(web(event), { ...context, payload: { origin: 'server_recorded', verified: true } }), null);
  }
  assert.equal(buildPosthogEvent(web('stripe_redirect_started'), { origin: 'server_recorded' }), null);
  assert.equal(buildPosthogEvent(web('pro_checkout_direct_stripe', { page: '/go/pro-direct' }), { origin: 'server_recorded' }), null);
  assert.equal(buildPosthogEvent(web('pro_checkout_direct_stripe'), { origin: 'server_recorded' }), null);
  assert.equal(buildPosthogEvent(web('checkout_interstitial_shown'), { origin: 'server_recorded' }), null);
  assert.equal(buildPosthogEvent(web('checkout_interstitial_shown', { page: '/signin' }), context), null);
});

test('first-party web observations never bypass the separate browser PostHog consent', async (t) => {
  const f = fixture(t);
  for (const eventType of ['checkout_interstitial_shown', 'checkout_interstitial_cta_clicked', 'stripe_redirect_started', 'pro_checkout_direct_stripe']) {
    for (const origin of ['client_reported', 'server_recorded']) {
      const entry = web(eventType, { page: eventType === 'pro_checkout_direct_stripe' ? '/go/pro-direct' : '/checkout/pro' });
      assert.equal(f.delivery.record(entry, { origin, payload: { posthogConsent: true } }).queued, false);
    }
  }
  await f.delivery.flush();
  assert.equal(f.calls.length, 0);
});

test('legacy queued web observations are retired without sending after consent contract changes', async (t) => {
  const f = fixture(t);
  const { uuid } = f.delivery.record(cli(), context);
  const file = path.join(f.dir, 'posthog-outbox', `${uuid}.json`);
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  row.event.event = 'checkout_interstitial_shown';
  row.event.distinct_id = 'thumbgate:visitor:' + 'a'.repeat(64);
  row.event.properties.identity_scope = 'browser';
  row.event.properties.checkout_route = '/checkout/pro';
  fs.writeFileSync(file, JSON.stringify(row));
  await f.delivery.flush();
  assert.equal(f.calls.length, 0);
  assert.equal(f.delivery.status().pending, 0);
  assert.equal(f.delivery.status().receipts.failed, 1);
});

test('unconfigured, disabled, test runtime, personal-key, and unsafe-host configurations do no I/O', async (t) => {
  for (const env of [{}, { ...ENV, THUMBGATE_POSTHOG_ENABLED: '0' }, { ...ENV, POSTHOG_API_KEY: '' },
    { ...ENV, POSTHOG_API_KEY: 'phx_personal_key_not_for_ingest' }, { ...ENV, NODE_ENV: 'test' },
    { ...ENV, NODE_TEST_CONTEXT: 'child-v8' }, { ...ENV, POSTHOG_HOST: 'https://us.i.posthog.com.evil.test' },
    { ...ENV, POSTHOG_HOST: 'https://us.i.posthog.com@evil.test' }, { ...ENV, POSTHOG_HOST: 'http://us.i.posthog.com' }]) {
    const f = fixture(t, { env, fetchImpl: async () => { throw new Error('network must not run'); } });
    assert.equal(f.delivery.record(cli(), context).queued, false);
    await f.delivery.start();
    await f.delivery.flush();
    assert.deepEqual(fs.readdirSync(f.dir), []);
    assert.equal(JSON.stringify(f.delivery.status()).includes(KEY), false);
  }
});

test('outbound capture and durable queue contain only the minimized schema, with v1 request metadata', async (t) => {
  const f = fixture(t);
  const secretText = 'never-send-person@example.test';
  const result = f.delivery.record(cli('first_block_upsell_shown', {
    email: secretText, reasonDetail: secretText, gateId: secretText, userAgent: secretText,
    referrer: secretText, utmSource: secretText, command: secretText, planId: 'pro',
  }), { ...context, payload: { email: secretText, headers: { authorization: secretText } } });
  assert.equal(result.queued, true);
  const queued = fs.readdirSync(path.join(f.dir, 'posthog-outbox')).filter((name) => name.endsWith('.json'));
  const disk = queued.map((name) => fs.readFileSync(path.join(f.dir, 'posthog-outbox', name), 'utf8')).join('');
  for (const value of [secretText, KEY, INSTALL, SESSION]) assert.equal(disk.includes(value), false);
  await f.delivery.flush();
  assert.equal(f.calls.length, 1);
  const { url, init, body } = f.calls[0];
  assert.equal(url, 'https://us.i.posthog.com/i/v1/analytics/events');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(init.headers['PostHog-Attempt'], '1');
  assert.equal(init.headers['PostHog-Request-Timestamp'], AT);
  assert.match(init.headers['PostHog-Sdk-Info'], /^thumbgate\//);
  assert.match(body.batch[0].uuid, /^[a-f0-9-]{14}7[a-f0-9-]+$/);
  assert.equal(body.batch[0].properties.is_test, false);
  assert.equal(JSON.stringify(body).includes(secretText), false);
  assert.equal(f.delivery.status().pending, 0);
  assert.equal(f.delivery.status().receipts.accepted, 1);
  assert.equal(f.delivery.status().queryReadbackVerified, false);
});

test('retry survives restart, reuses event/request identifiers, respects Retry-After, and serializes flushes', async (t) => {
  const calls = [];
  const f = fixture(t, { fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body); calls.push({ init, body });
    if (calls.length === 1) return { status: 429, headers: { get: () => '120' } };
    return response(body);
  } });
  f.delivery.record(cli(), context);
  await Promise.all([f.delivery.flush(), f.delivery.flush()]);
  assert.equal(calls.length, 1);
  const restarted = createPosthogTelemetry(f.settings);
  t.after(() => restarted.stop());
  f.advance(119000); await restarted.flush(); assert.equal(calls.length, 1);
  f.advance(1000); await restarted.flush(); assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers['PostHog-Request-Id'], calls[1].init.headers['PostHog-Request-Id']);
  assert.equal(calls[1].init.headers['PostHog-Attempt'], '2');
  assert.notEqual(calls[0].init.headers['PostHog-Request-Timestamp'], calls[1].init.headers['PostHog-Request-Timestamp']);
  assert.deepEqual(calls[0].body, calls[1].body);
});

test('only retry outcomes are retried; missing 2xx results and final drops leave receipts', async (t) => {
  for (const kind of ['ok', 'warning', 'drop', 'new_provider_result', 'missing_results', 'missing_event', 'invalid_json']) {
    const f = fixture(t, { fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (kind === 'missing_results') return { status: 204, json: async () => ({}) };
      if (kind === 'missing_event') return { status: 200, json: async () => ({ results: {} }) };
      if (kind === 'invalid_json') return { status: 200, json: async () => { throw new Error('bad JSON'); } };
      return response(body, kind);
    } });
    f.delivery.record(cli(), context); await f.delivery.flush(); f.advance(3600000); await f.delivery.flush();
    const status = f.delivery.status();
    assert.equal(status.pending, 0, kind);
    assert.equal(Object.values(status.receipts).reduce((a, b) => a + b, 0), 1, kind);
  }
  const f = fixture(t, { fetchImpl: async (_url, init) => response(JSON.parse(init.body), 'retry') });
  f.delivery.record(cli(), context); await f.delivery.flush(); assert.equal(f.delivery.status().pending, 1);
});

test('quota refusal pauses durably without trying other events or changing limits', async (t) => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => { calls++; return { status: 402 }; } });
  f.delivery.record(cli(), context); f.delivery.record(cli('first_block'), context);
  await f.delivery.flush();
  assert.equal(calls, 1);
  assert.equal(f.delivery.status().pausedReason, 'quota');
  const restarted = createPosthogTelemetry(f.settings);
  f.advance(86400000); await restarted.flush();
  assert.equal(calls, 1);
  assert.equal(restarted.status().pausedReason, 'quota');
  f.advance(8 * 86400000); await restarted.flush();
  assert.equal(calls, 1);
  assert.equal(restarted.status().pending, 0);
  assert.equal(restarted.status().lastReceipt.reason, 'retry_expired');
});

test('queue bounds, corrupt records, target changes, and disk failures are observable without throwing', async (t) => {
  const f = fixture(t, { maxQueue: 1 });
  assert.equal(f.delivery.record(cli(), context).queued, true);
  assert.equal(f.delivery.record(cli('first_block'), context).reason, 'queue_full');
  const changed = createPosthogTelemetry({ ...f.settings, env: { ...ENV, POSTHOG_API_KEY: `${KEY}_rotated` } });
  await changed.flush(); assert.equal(f.calls.length, 0); assert.equal(changed.status().receipts.failed, 1);
  const corrupt = fixture(t);
  corrupt.delivery.record(cli(), context);
  const file = fs.readdirSync(path.join(corrupt.dir, 'posthog-outbox')).find((name) => /^[a-f0-9-]+\.json$/.test(name));
  fs.writeFileSync(path.join(corrupt.dir, 'posthog-outbox', file), 'broken');
  await corrupt.delivery.flush(); assert.equal(corrupt.calls.length, 0); assert.equal(corrupt.delivery.status().receipts.failed, 1);
  const broken = fixture(t); fs.writeFileSync(path.join(broken.dir, 'posthog-outbox'), 'not a directory');
  assert.equal(broken.delivery.record(cli(), context).reason, 'storage_error');
  assert.equal(broken.delivery.status().lastError, 'storage_error');
});

test('server wrapper preserves GPC/DNT and local persistence never invokes the hosted adapter', async (t) => {
  const f = fixture(t);
  const payload = { eventType: 'cli_init', clientType: 'cli', visitorType: 'real_user', installId: INSTALL, sessionId: SESSION };
  for (const headers of [{ DNT: '1' }, { 'Sec-GPC': '1' }]) {
    const result = posthogTelemetryContext.run(f.delivery, () => appendTelemetryPing(f.dir, payload, headers, { ingest: 'beacon' }));
    assert.equal(result, null);
  }
  assert.deepEqual(fs.readdirSync(f.dir), []);
  require('../scripts/telemetry-analytics').appendTelemetryPing(f.dir, payload);
  await f.delivery.flush(); assert.equal(f.calls.length, 0);
  posthogTelemetryContext.run(f.delivery, () => appendTelemetryPing(f.dir, payload, {}, { ingest: 'beacon' }));
  await f.delivery.flush(); assert.equal(f.calls.length, 1);
});

test('enabled startup emits one private test diagnostic, separate from customer events', async (t) => {
  const f = fixture(t, { buildSha: 'a'.repeat(40), version: '1.101.2' });
  await f.delivery.start(); await f.delivery.start();
  assert.equal(f.calls.length, 1);
  const event = f.calls[0].body.batch[0];
  assert.equal(event.event, 'thumbgate_posthog_started');
  assert.equal(event.properties.is_test, true);
  assert.equal(event.properties.capture_origin, 'server_diagnostic');
  assert.equal(event.properties.build_sha, 'a'.repeat(40));
  assert.match(event.distinct_id, /^thumbgate:diagnostic:/);
});

test('valid JSON corruption and unsafe queued properties are retired without delivery', async (t) => {
  for (const corrupt of [() => null, () => [], (row) => ({ ...row, event: { ...row.event, properties: { ...row.event.properties, email: 'private@example.test' } } })]) {
    const f = fixture(t);
    const { uuid } = f.delivery.record(cli(), context);
    const file = path.join(f.dir, 'posthog-outbox', `${uuid}.json`);
    fs.writeFileSync(file, JSON.stringify(corrupt(JSON.parse(fs.readFileSync(file, 'utf8')))));
    await f.delivery.flush();
    assert.equal(f.calls.length, 0);
    assert.equal(f.delivery.status().pending, 0);
    assert.equal(f.delivery.status().receipts.failed, 1);
  }
});

test('a crash after terminal persistence restores the receipt without resending', async (t) => {
  const f = fixture(t);
  const { uuid } = f.delivery.record(cli(), context);
  const file = path.join(f.dir, 'posthog-outbox', `${uuid}.json`);
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  row.terminal = { target: row.target, result: 'accepted', reason: 'provider_ok', at: '2026-12-15T00:59:00.000Z' };
  fs.writeFileSync(`${file}.sending`, JSON.stringify(row)); fs.unlinkSync(file);
  fs.utimesSync(`${file}.sending`, (Date.parse(AT) - 61000) / 1000, (Date.parse(AT) - 61000) / 1000);
  const restarted = createPosthogTelemetry(f.settings);
  await restarted.flush();
  assert.equal(f.calls.length, 0);
  assert.equal(restarted.status().pending, 0);
  assert.equal(restarted.status().receipts.accepted, 1);
  assert.equal(restarted.status().lastReceipt.at, '2026-12-15T00:59:00.000Z');
});

test('a full queue and startup cannot clear a persisted quota pause', async (t) => {
  let calls = 0;
  const f = fixture(t, { maxQueue: 1, fetchImpl: async () => { calls++; return { status: 402 }; } });
  f.delivery.record(cli(), context); await f.delivery.flush();
  f.delivery.record(cli('first_block'), context);
  const restarted = createPosthogTelemetry(f.settings);
  t.after(() => restarted.stop());
  await restarted.start();
  assert.equal(calls, 1);
  assert.equal(restarted.status().pausedReason, 'quota');
  assert.equal(restarted.record(cli(), context).reason, 'queue_full');
  await restarted.flush(); assert.equal(calls, 1);
});

test('replicas claim separate files and an error write cannot clear another replica quota pause', async (t) => {
  const replies = [];
  const f = fixture(t, { fetchImpl: async () => new Promise((resolve) => replies.push(resolve)) });
  f.delivery.record(cli(), context); f.delivery.record(cli('first_block'), context);
  const other = createPosthogTelemetry(f.settings);
  const first = f.delivery.flush(); const second = other.flush();
  assert.equal(replies.length, 2);
  replies[0]({ status: 402 }); await first;
  replies[1]({ status: 503, headers: { get: () => null } }); await second;
  const restarted = createPosthogTelemetry(f.settings);
  assert.equal(restarted.status().pausedReason, 'quota');
  await restarted.flush(); assert.equal(replies.length, 2);
});

test('timeouts retry; per-event quota drops pause; expired rows never leave the host', async (t) => {
  const timeout = fixture(t, { timeoutMs: 5, fetchImpl: async (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('secret error must not be recorded')))) });
  timeout.delivery.record(cli(), context); await timeout.delivery.flush();
  assert.equal(timeout.delivery.status().pending, 1);
  assert.equal(timeout.delivery.status().lastError, 'network_error');
  const quota = fixture(t, { fetchImpl: async (_url, init) => response(JSON.parse(init.body), 'drop', 200, 'events_over_quota') });
  quota.delivery.record(cli(), context); await quota.delivery.flush();
  assert.equal(quota.delivery.status().pausedReason, 'quota');
  assert.equal(quota.delivery.status().receipts.dropped, 1);
  const expired = fixture(t);
  expired.delivery.record(cli(), context); expired.advance(8 * 86400000); await expired.delivery.flush();
  assert.equal(expired.calls.length, 0);
  assert.equal(expired.delivery.status().lastReceipt.reason, 'retry_expired');
});

test('lastReceipt follows completion time when an older queued event succeeds later', async (t) => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async (_url, init) => {
    calls++;
    return calls === 1 ? { status: 503 } : response(JSON.parse(init.body));
  } });
  const old = f.delivery.record(cli(), context);
  f.advance(60000); f.delivery.record(cli('first_block'), context);
  await f.delivery.flush();
  f.advance(60000); await f.delivery.flush();
  assert.equal(f.delivery.status().lastReceipt.uuid, old.uuid);
  assert.equal(f.delivery.status().receipts.accepted, 2);
});


test('public-package absence fails closed without enabling local delivery', async () => {
  const original = Module._load;
  Module._load = function (request, ...args) {
    if (request === __test__.PRIVATE_API_MODULES.posthogTelemetry) {
      const error = new Error(`Cannot find module '${request}'`);
      error.code = 'MODULE_NOT_FOUND';
      throw error;
    }
    return original.call(this, request, ...args);
  };
  try {
    const unavailable = __test__.createPosthogTelemetry({ env: ENV });
    assert.deepEqual(unavailable.status(), { configuration: 'unavailable', queryReadbackVerified: false });
    assert.deepEqual(unavailable.record(cli(), context), { queued: false, reason: 'unavailable' });
    await unavailable.start(); await unavailable.flush(); unavailable.stop();
    assert.equal(__test__.createPosthogTelemetry({ env: {} }).status().configuration, 'disabled');
  } finally { Module._load = original; }
});
