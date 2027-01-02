'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
// Must run before ../src/api/server is required: billing reads Stripe env at require time.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('STRIPE_')) delete process.env[key];
}
const { __test__, createApiServer } = require('../src/api/server');
const { SECURITY_HEADERS } = require('../src/api/security-headers');

const { parseSentryDsn, resolveSentryRelease, parseIncomingSentryTrace, createSentryClient, injectSentryBrowserTag, normalizeSentryRoute, registerGracefulShutdown } = __test__;

const SAMPLE_DSN = 'https://a1b2c3d4e5f60718293a4b5c6d7e8f90@o4509329568235520.ingest.us.sentry.io/4512692794294272';

test('parseSentryDsn validates Sentry hosts and rejects non-Sentry SSRF URLs', () => {
  const parsed = parseSentryDsn(SAMPLE_DSN);
  assert.ok(parsed);
  assert.equal(parsed.projectId, '4512692794294272');
  assert.equal(parsed.envelopeUrl, 'https://o4509329568235520.ingest.us.sentry.io/api/4512692794294272/envelope/');
  assert.equal(parsed.loaderUrl, 'https://js.sentry-cdn.com/a1b2c3d4e5f60718293a4b5c6d7e8f90.min.js');

  assert.equal(parseSentryDsn('http://a1b2c3d4e5f60718293a4b5c6d7e8f90@o1.ingest.sentry.io/123'), null);
  assert.equal(parseSentryDsn('https://a1b2c3d4e5f60718293a4b5c6d7e8f90@evil.example.com/123'), null);
  assert.equal(parseSentryDsn('https://%invalid@o1.ingest.us.sentry.io/123'), null);
  assert.equal(parseSentryDsn(''), null);
  assert.ok(parseSentryDsn('https://a1b2c3d4e5f60718293a4b5c6d7e8f90@o1.ingest.de.sentry.io/123'));
});

test('createSentryClient sends error, transaction, and structured log envelopes without leaking DSN in status()', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: opts.body });
    return { ok: true, status: 200 };
  };
  const client = createSentryClient({
    env: { SENTRY_DSN: SAMPLE_DSN, SENTRY_ENVIRONMENT: 'production', SENTRY_TRACES_SAMPLE_RATE: '1', SENTRY_LOGS_ENABLED: '1', RAILWAY_GIT_COMMIT_SHA: 'abcdef1234567890abcdef1234567890abcdef12' },
    fetchImpl, pkgVersion: '1.60.0', flushIntervalMs: 0,
  });

  const syntheticToken = ['Bearer ', 'eyJhbGciOi', 'JIUzI1NiJ9', '.eyJzdWIiOi', 'IxMjM0NTY3ODkwIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('');
  assert.equal(await client.captureException(new Error(`Checkout failed with ${syntheticToken}`), { method: 'POST', pathname: '/checkout/pro', statusCode: 500, category: 'api' }), true);
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', category: 'api', statusCode: 200, durationMs: 42 }), true);
  client.captureLog({ level: 'warn', body: 'Slow /pricing response', attributes: { route: '/pricing', duration_ms: 1200, ok: false } });
  assert.equal(await client.flushLogs(), true);

  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://o4509329568235520.ingest.us.sentry.io/api/4512692794294272/envelope/');
  assert.match(calls[0].headers['X-Sentry-Auth'], /sentry_key=a1b2c3d4e5f60718293a4b5c6d7e8f90/);
  assert.doesNotMatch(calls[0].body, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);

  const txLines = calls[1].body.trim().split('\n');
  const txPayload = JSON.parse(txLines[2]);
  assert.equal(txPayload.type, 'transaction');
  assert.equal(txPayload.contexts.trace.op, 'mcp.server');
  assert.equal(txPayload.release, 'abcdef1234567890abcdef1234567890abcdef12');
  assert.equal(resolveSentryRelease({}, { pkgVersion: '1.60.0' }), 'thumbgate@1.60.0');

  const logLines = calls[2].body.trim().split('\n');
  const logItemHeader = JSON.parse(logLines[1]);
  const logPayload = JSON.parse(logLines[2]);
  assert.equal(logItemHeader.type, 'log');
  assert.equal(logItemHeader.content_type, 'application/vnd.sentry.items.log+json');
  assert.equal(logItemHeader.item_count, 1);
  assert.equal(logPayload.items[0].level, 'warn');
  assert.equal(logPayload.items[0].severity_number, 13);
  assert.equal(logPayload.items[0].attributes.duration_ms.type, 'integer');

  const status = client.status();
  assert.equal(status.configured, true);
  assert.equal(status.projectId, '4512692794294272');
  assert.deepEqual(status.sent, { errors: 1, transactions: 1, logs: 1 });
  assert.doesNotMatch(JSON.stringify(status), /a1b2c3d4e5f60718293a4b5c6d7e8f90/);
});

test('injectSentryBrowserTag gates Loader + Replay on analytics consent and respects DNT/GPC and EU/US CSP', () => {
  const vm = require('node:vm');
  const baseHtml = '<!doctype html><html><head><title>Pricing</title></head><body>Hi</body></html>';
  const sha = 'abcdef1234567890abcdef1234567890abcdef12';
  const injected = injectSentryBrowserTag(baseHtml, '/pricing', {}, { SENTRY_DSN: SAMPLE_DSN, SENTRY_ENVIRONMENT: 'production', RAILWAY_GIT_COMMIT_SHA: sha });
  assert.match(injected, /data-tg-sentry/);
  assert.match(injected, /replaysOnErrorSampleRate":1/);
  assert.match(injected, new RegExp(`"release":"${sha}"`));
  assert.doesNotMatch(injected, /ingest\.us\.sentry\.io/, 'must not leak raw DSN in rendered HTML');
  assert.doesNotMatch(injected, /<script src="https:\/\/js\.sentry-cdn\.com\//, 'must not statically load external Sentry script before analytics consent');

  const scriptMatch = injected.match(/<script data-tg-sentry>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const store = new Map(); const appended = [];
  let replayStopped = false; let replayStarted = 0; let sentryClosed = false; let initCalls = 0; let initArg = null;
  const sandbox = {
    window: { navigator: {}, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) }, addEventListener: () => {} },
    document: { createElement: () => ({}), head: { appendChild: (el) => appended.push(el) } },
  };
  vm.runInNewContext(scriptMatch[1], sandbox);
  assert.equal(appended.length, 0, 'must not load Sentry script while consent is unset');

  store.set('thumbgate_analytics_consent', 'denied');
  sandbox.window.tgSentryConsent();
  assert.equal(appended.length, 0, 'must not load Sentry script when consent is denied');

  store.set('thumbgate_analytics_consent', 'granted');
  sandbox.window.tgSentryConsent();
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, 'https://js.sentry-cdn.com/a1b2c3d4e5f60718293a4b5c6d7e8f90.min.js');
  let activeClient = { getOptions: () => ({ dsn: SAMPLE_DSN, integrations: ['replay'] }) };
  sandbox.window.Sentry = {
    init: (cfg) => { initCalls += 1; initArg = cfg; activeClient = { getOptions: () => ({ dsn: SAMPLE_DSN, ...cfg }) }; },
    getClient: () => activeClient,
    getReplay: () => ({ stop: () => { replayStopped = true; }, start: () => { replayStarted += 1; } }),
    close: () => { sentryClosed = true; activeClient = null; },
  };
  sandbox.window.sentryOnLoad();
  assert.equal(initCalls, 1);
  assert.equal(initArg.release, sha);

  store.set('thumbgate_analytics_consent', 'denied');
  sandbox.window.tgSentryConsent();
  assert.equal(replayStopped, true, 'must stop replay collection when consent is withdrawn');
  assert.equal(sentryClosed, true, 'must close Sentry client when consent is withdrawn');

  store.set('thumbgate_analytics_consent', 'granted');
  sandbox.window.tgSentryConsent();
  assert.equal(appended.length, 1, 'must not append a duplicate loader script on re-accept');
  assert.equal(initCalls, 2, 'must reinitialize Sentry when analytics consent is granted again');
  assert.equal(initArg.dsn, SAMPLE_DSN, 'must preserve DSN from client options on reinitialize');
  assert.equal(initArg.release, sha);
  assert.equal(replayStarted, 1, 'must restart replay when analytics consent is granted again');

  // If client options did not expose a DSN, re-accepting after withdrawal falls back to reload.
  let reloaded = 0;
  const fbStore = new Map([['thumbgate_analytics_consent', 'granted']]);
  const fbBox = {
    window: { navigator: {}, localStorage: { getItem: (k) => (fbStore.has(k) ? fbStore.get(k) : null) }, addEventListener: () => {}, location: { reload: () => { reloaded += 1; } } },
    document: { createElement: () => ({}), head: { appendChild: () => {} } },
  };
  vm.runInNewContext(scriptMatch[1], fbBox);
  fbBox.window.Sentry = { init: () => {}, getClient: () => ({ getOptions: () => ({}) }), close: () => {} };
  fbBox.window.sentryOnLoad();
  fbStore.set('thumbgate_analytics_consent', 'denied'); fbBox.window.tgSentryConsent();
  fbStore.set('thumbgate_analytics_consent', 'granted'); fbBox.window.tgSentryConsent();
  assert.equal(reloaded, 1, 'must reload when Sentry cannot be reinitialized with a DSN');

  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { dnt: '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { 'sec-gpc': '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/admin', {}, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', {}, {}), baseHtml);

  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  assert.match(csp, /https:\/\/js\.sentry-cdn\.com/);
  assert.match(csp, /https:\/\/\*\.ingest\.us\.sentry\.io/);
  assert.match(csp, /https:\/\/\*\.ingest\.de\.sentry\.io/);
  assert.match(csp, /worker-src 'self' blob:/);
  const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '));
  assert.doesNotMatch(scriptSrc, /\bblob:/, 'must not weaken script-src with blob:');
});

test('injectSentryBrowserTag disables Replay blob worker compression and reuses the singleton across consent re-grant (THUMBGATE-2)', () => {
  const vm = require('node:vm');
  const baseHtml = '<!doctype html><html><head><title>Privacy</title></head><body>Hi</body></html>';
  const injected = injectSentryBrowserTag(baseHtml, '/privacy', {}, { SENTRY_DSN: SAMPLE_DSN, SENTRY_ENVIRONMENT: 'production' });
  const scriptMatch = injected.match(/<script data-tg-sentry>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const store = new Map([['thumbgate_analytics_consent', 'granted']]);
  const replayOpts = [];
  const initArgs = [];
  const sandbox = {
    window: { navigator: {}, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) }, addEventListener: () => {} },
    document: { createElement: () => ({}), head: { appendChild: () => {} } },
  };
  vm.runInNewContext(scriptMatch[1], sandbox);

  let activeClient = null;
  sandbox.window.Sentry = {
    replayIntegration: (opts) => {
      if (replayOpts.length > 0) throw new Error('Multiple Sentry Session Replay instances are not supported');
      replayOpts.push(opts);
      return { name: 'Replay', opts };
    },
    init: (cfg) => {
      const merged = Array.isArray(cfg.integrations) ? cfg.integrations.slice() : [];
      if (!merged.some((i) => i.name === 'BrowserTracing')) merged.push({ name: 'BrowserTracing' });
      const next = { ...cfg, integrations: merged };
      initArgs.push(next);
      activeClient = { getOptions: () => ({ dsn: SAMPLE_DSN, ...next }) };
    },
    getClient: () => activeClient,
    getReplay: () => ({ stop: () => {}, start: () => {} }),
    close: () => { activeClient = null; },
  };
  sandbox.window.sentryOnLoad();

  assert.equal(initArgs.length, 1);
  assert.equal(replayOpts.length, 1);
  assert.equal(replayOpts[0].useCompression, false);
  assert.deepEqual(Array.from(initArgs[0].integrations, (i) => i.name), ['Replay', 'BrowserTracing']);
  assert.equal(initArgs[0].integrations[0].opts.useCompression, false);
  assert.equal(initArgs[0].ignoreErrors, undefined, 'must fix Replay worker root cause without masking unrelated importScripts errors');

  store.set('thumbgate_analytics_consent', 'denied');
  sandbox.window.tgSentryConsent();
  store.set('thumbgate_analytics_consent', 'granted');
  sandbox.window.tgSentryConsent();
  assert.equal(initArgs.length, 2);
  assert.equal(initArgs[1].integrations.filter((i) => i && i.name === 'Replay').length, 1);
  assert.ok(initArgs[1].integrations.some((i) => i && i.name === 'BrowserTracing'), 'must preserve non-Replay integrations across re-grant');
  assert.equal(replayOpts.length, 1, 'must reuse single Replay instance across consent withdraw and re-grant');
  assert.equal(initArgs[1].integrations.find((i) => i.name === 'Replay').opts.useCompression, false);
});

test('registerGracefulShutdown awaits Sentry log flush before exiting', async () => {
  const order = [];
  const fakeServer = { close: (cb) => { order.push('close'); cb(null); } };
  let exitCode = null;
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });
  const origSigterm = process.listeners('SIGTERM');
  const origSigint = process.listeners('SIGINT');
  try {
    const { stop } = registerGracefulShutdown(fakeServer, {
      gracePeriodMs: 5000,
      onBeforeExit: async () => {
        await new Promise((r) => setTimeout(r, 25));
        order.push('flushed');
      },
      exit: (code) => { order.push(`exit:${code}`); exitCode = code; resolveExit(); },
    });
    stop('SIGTERM');
    await exited;
    assert.equal(exitCode, 0);
    assert.deepEqual(order, ['close', 'flushed', 'exit:0']);
  } finally {
    for (const fn of process.listeners('SIGTERM')) if (!origSigterm.includes(fn)) process.removeListener('SIGTERM', fn);
    for (const fn of process.listeners('SIGINT')) if (!origSigint.includes(fn)) process.removeListener('SIGINT', fn);
  }
});

test('normalizeSentryRoute collapses UUIDs, prefixed IDs, and numeric IDs to control span cardinality', () => {
  assert.equal(normalizeSentryRoute('/v1/sessions/12345/events/550e8400-e29b-41d4-a716-446655440000?token=secret'), '/v1/sessions/:id/events/:uuid');
  assert.equal(normalizeSentryRoute('/v1/jobs/job_1798664000_a1b2c3d4-e5f6-7890-abcd-ef1234567890/cancel'), '/v1/jobs/:id/cancel');
  assert.equal(normalizeSentryRoute('/lessons/mem_1798664000_abc123'), '/lessons/:id');
  assert.equal(normalizeSentryRoute('/lessons/fb_1798664000_xyz789/archive'), '/lessons/:id/archive');
  assert.equal(normalizeSentryRoute('/lessons/export'), '/lessons/export');
});

test('captureHttpTransaction continues incoming sentry-trace and traceparent context', async () => {
  const envelopes = [];
  const client = createSentryClient({
    env: { SENTRY_DSN: SAMPLE_DSN, SENTRY_TRACES_SAMPLE_RATE: '1' },
    fetchImpl: async (_url, init) => { envelopes.push(init.body); return { ok: true, status: 200 }; },
  });
  const traceId = '1234567890abcdef1234567890abcdef';
  const parentSpanId = 'fedcba0987654321';
  await client.captureHttpTransaction({ method: 'GET', pathname: '/pricing', statusCode: 200, durationMs: 12, headers: { 'sentry-trace': `${traceId}-${parentSpanId}-1` } });
  const tx = JSON.parse(envelopes[0].trim().split('\n')[2]);
  assert.equal(tx.contexts.trace.trace_id, traceId);
  assert.equal(tx.contexts.trace.parent_span_id, parentSpanId);
  assert.notEqual(tx.contexts.trace.span_id, parentSpanId);

  const parsedW3c = parseIncomingSentryTrace({ traceparent: `00-${traceId}-${parentSpanId}-01` });
  assert.deepEqual(parsedW3c, { traceId, parentSpanId, sampled: true });
  assert.equal(parseIncomingSentryTrace({ 'sentry-trace': 'not-a-valid-header' }), null);
});

test('stop() awaits in-flight automatic log flush envelopes before resolving', async () => {
  let fetchResolved = false; let finishFetch; let started = false;
  const client = createSentryClient({
    env: { SENTRY_DSN: SAMPLE_DSN, SENTRY_LOGS_ENABLED: '1' }, timeoutMs: 2000,
    fetchImpl: () => { started = true; return new Promise((resolve) => { finishFetch = () => { fetchResolved = true; resolve({ ok: true, status: 200 }); }; }); },
  });
  for (let i = 0; i < 25; i += 1) client.captureLog({ level: 'info', body: `log ${i}` });
  assert.equal(started, true, '25th log must trigger automatic in-flight flush');
  let stopDone = false;
  const stopPromise = client.stop({ drainTimeoutMs: 2000 }).then(() => { stopDone = true; });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(stopDone, false, 'stop() must wait for in-flight automatic flush');
  finishFetch();
  await stopPromise;
  assert.equal(fetchResolved, true);
  assert.equal(stopDone, true);
  assert.equal(client.status().sent.logs, 25);
});

test('/health exposes informational checks.sentry without leaking secrets', async () => {
  const prevAllowInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  const server = createApiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/health' }, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (c) => { body += c; });
        r.on('end', () => resolve({ status: r.statusCode, body }));
      }).on('error', reject);
    });
    const json = JSON.parse(res.body);
    assert.ok(json.checks && json.checks.sentry, '/health should include checks.sentry');
    assert.equal(typeof json.checks.sentry.configured, 'boolean');
  } finally {
    if (prevAllowInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
    else process.env.THUMBGATE_ALLOW_INSECURE = prevAllowInsecure;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('public /pricing and /v1/billing/checkout 5xx failures report exceptions to Sentry', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sentry-http-'));
  const prevFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const prevAllowInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';

  const captured = []; const txs = []; const logs = [];
  const fakeSentry = {
    captureException: async (err, ctx) => { captured.push({ message: err && err.message, ...ctx }); return true; },
    captureHttpTransaction: async (ctx) => { txs.push(ctx); return true; }, captureLog: (entry) => { logs.push(entry); },
    flushLogs: async () => true, stop: async () => {},
    status: () => ({ configured: true, projectId: 'test', sent: { errors: captured.length, transactions: txs.length, logs: logs.length } }),
  };

  const server = createApiServer({ sentry: fakeSentry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const reqJson = (method, urlPath, headers = {}, body = null) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    r.on('error', reject); if (body) r.write(body); r.end();
  });

  const origReadFileSync = fs.readFileSync;
  const origWriteFileSync = fs.writeFileSync;
  try {
    fs.readFileSync = function patchedRead(filePath, ...rest) {
      if (String(filePath || '').endsWith(`${path.sep}pricing.html`)) throw new Error('simulated pricing template read failure');
      return origReadFileSync.call(this, filePath, ...rest);
    };
    const pricingRes = await reqJson('GET', '/pricing');
    assert.equal(pricingRes.status, 500);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].pathname, '/pricing');
    assert.equal(captured[0].statusCode, 500);
    assert.equal(captured[0].message, 'simulated pricing template read failure');
    assert.match(txs[0].traceId, /^[0-9a-f]{32}$/);
    assert.equal(logs[0].traceId, txs[0].traceId, 'response-summary 5xx log must share generated request trace ID with transaction');
    fs.readFileSync = origReadFileSync;

    const browserHeaders = {
      'Content-Type': 'application/json', Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9',
      Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}`,
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    };
    const tokenRes = await reqJson('POST', '/v1/checkout/click-token', browserHeaders, JSON.stringify({ buttonId: 'pro' }));
    assert.equal(tokenRes.status, 200);
    fs.writeFileSync = function patchedWrite(filePath, ...rest) {
      if (String(filePath || '').includes('checkout')) throw new Error('simulated checkout persistence failure');
      return origWriteFileSync.call(this, filePath, ...rest);
    };
    const checkoutRes = await reqJson('POST', '/v1/billing/checkout', browserHeaders, JSON.stringify({ customerEmail: 'buyer@example.com', clickToken: JSON.parse(tokenRes.body).token }));
    assert.equal(checkoutRes.status, 500);
    assert.equal(captured.length, 2);
    assert.equal(captured[1].pathname, '/v1/billing/checkout');
    assert.equal(captured[1].statusCode, 500);
    assert.equal(captured[1].message, 'simulated checkout persistence failure');
  } finally {
    fs.readFileSync = origReadFileSync; fs.writeFileSync = origWriteFileSync;
    if (prevFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prevFeedbackDir;
    if (prevAllowInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE; else process.env.THUMBGATE_ALLOW_INSECURE = prevAllowInsecure;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createSentryClient honors Retry-After and X-Sentry-Rate-Limits per category across 429 and 200 responses', async () => {
  let clock = 1000000;
  let calls = 0;
  const responses = [
    { ok: false, status: 429, headers: new Headers({ 'Retry-After': '60' }) },
    { ok: true, status: 200, headers: new Headers({ 'X-Sentry-Rate-Limits': '30:transaction:org' }) },
    { ok: true, status: 200, headers: new Headers() },
    { ok: true, status: 200, headers: new Headers() },
  ];
  const client = createSentryClient({
    env: { SENTRY_DSN: SAMPLE_DSN, SENTRY_TRACES_SAMPLE_RATE: '1', SENTRY_LOGS_ENABLED: '1' },
    now: () => clock,
    flushIntervalMs: 0,
    fetchImpl: async () => { calls += 1; return responses.shift() || { ok: true, status: 200, headers: new Headers() }; },
  });
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', statusCode: 200, durationMs: 10 }), false);
  assert.equal(calls, 1);
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', statusCode: 200, durationMs: 10 }), false);
  assert.equal(await client.captureException(new Error('blocked by 429'), { pathname: '/mcp' }), false);
  assert.equal(calls, 1, '429 Retry-After must suppress all categories until expiry');
  clock += 61000;
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', statusCode: 200, durationMs: 10 }), true);
  assert.equal(calls, 2);
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', statusCode: 200, durationMs: 10 }), false);
  assert.equal(calls, 2, '200 X-Sentry-Rate-Limits for transaction must suppress subsequent transactions');
  assert.equal(await client.captureException(new Error('allowed while only tx limited'), { pathname: '/mcp' }), true);
  assert.equal(calls, 3, 'category-scoped limit must still allow unrelated error envelopes');
  clock += 31000;
  assert.equal(await client.captureHttpTransaction({ method: 'POST', pathname: '/mcp', statusCode: 200, durationMs: 10 }), true);
  assert.equal(calls, 4);
});
