'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { __test__, createApiServer } = require('../src/api/server');
const { SECURITY_HEADERS } = require('../src/api/security-headers');

const {
  parseSentryDsn,
  resolveSentryRelease,
  parseIncomingSentryTrace,
  createSentryClient,
  injectSentryBrowserTag,
  normalizeSentryRoute,
  registerGracefulShutdown,
} = __test__;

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
    env: {
      SENTRY_DSN: SAMPLE_DSN,
      SENTRY_ENVIRONMENT: 'production',
      SENTRY_TRACES_SAMPLE_RATE: '1',
      SENTRY_LOGS_ENABLED: '1',
      RAILWAY_GIT_COMMIT_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
    },
    fetchImpl,
    pkgVersion: '1.60.0',
    flushIntervalMs: 0,
  });

  const syntheticToken = ['Bearer ', 'eyJhbGciOi', 'JIUzI1NiJ9', '.eyJzdWIiOi', 'IxMjM0NTY3ODkwIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('');
  const errSent = await client.captureException(new Error(`Checkout failed with ${syntheticToken}`), {
    method: 'POST',
    pathname: '/checkout/pro',
    statusCode: 500,
    category: 'api',
  });
  assert.equal(errSent, true);

  const txSent = await client.captureHttpTransaction({
    method: 'POST',
    pathname: '/mcp',
    category: 'api',
    statusCode: 200,
    durationMs: 42,
  });
  assert.equal(txSent, true);

  client.captureLog({
    level: 'warn',
    body: 'Slow /pricing response',
    attributes: { route: '/pricing', duration_ms: 1200, ok: false },
  });
  const logSent = await client.flushLogs();
  assert.equal(logSent, true);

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
  assert.doesNotMatch(injected, /<script src="https:\/\/js\.sentry-cdn\.com\//, 'must not statically load external Sentry script before analytics consent');

  const scriptMatch = injected.match(/<script data-tg-sentry>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const store = new Map();
  const appended = [];
  let replayStopped = false;
  let sentryClosed = false;
  let initArg = null;
  const sandbox = {
    window: {
      navigator: {},
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) },
      addEventListener: () => {},
    },
    document: {
      createElement: () => ({}),
      head: { appendChild: (el) => appended.push(el) },
    },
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
  sandbox.window.Sentry = {
    init: (cfg) => { initArg = cfg; },
    getReplay: () => ({ stop: () => { replayStopped = true; } }),
    close: () => { sentryClosed = true; },
  };
  sandbox.window.sentryOnLoad();
  assert.equal(initArg.release, sha);

  store.set('thumbgate_analytics_consent', 'denied');
  sandbox.window.tgSentryConsent();
  assert.equal(replayStopped, true, 'must stop replay collection when consent is withdrawn');
  assert.equal(sentryClosed, true, 'must close Sentry client when consent is withdrawn');

  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { dnt: '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { 'sec-gpc': '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/admin', {}, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', {}, {}), baseHtml);

  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  assert.match(csp, /https:\/\/js\.sentry-cdn\.com/);
  assert.match(csp, /https:\/\/\*\.ingest\.us\.sentry\.io/);
  assert.match(csp, /https:\/\/\*\.ingest\.de\.sentry\.io/);
  assert.match(csp, /worker-src 'self' blob:/);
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
    fetchImpl: async (_url, init) => {
      envelopes.push(init.body);
      return { ok: true, status: 200 };
    },
  });
  const traceId = '1234567890abcdef1234567890abcdef';
  const parentSpanId = 'fedcba0987654321';
  await client.captureHttpTransaction({
    method: 'GET',
    pathname: '/pricing',
    statusCode: 200,
    durationMs: 12,
    headers: { 'sentry-trace': `${traceId}-${parentSpanId}-1` },
  });
  const tx = JSON.parse(envelopes[0].trim().split('\n')[2]);
  assert.equal(tx.contexts.trace.trace_id, traceId);
  assert.equal(tx.contexts.trace.parent_span_id, parentSpanId);
  assert.notEqual(tx.contexts.trace.span_id, parentSpanId);

  const parsedW3c = parseIncomingSentryTrace({ traceparent: `00-${traceId}-${parentSpanId}-01` });
  assert.deepEqual(parsedW3c, { traceId, parentSpanId, sampled: true });
  assert.equal(parseIncomingSentryTrace({ 'sentry-trace': 'not-a-valid-header' }), null);
});

test('stop() awaits in-flight automatic log flush envelopes before resolving', async () => {
  let fetchResolved = false;
  let finishFetch;
  let started = false;
  const client = createSentryClient({
    env: { SENTRY_DSN: SAMPLE_DSN, SENTRY_LOGS_ENABLED: '1' },
    timeoutMs: 2000,
    fetchImpl: () => {
      started = true;
      return new Promise((resolve) => {
        finishFetch = () => {
          fetchResolved = true;
          resolve({ ok: true, status: 200 });
        };
      });
    },
  });
  for (let i = 0; i < 25; i += 1) {
    client.captureLog({ level: 'info', body: `log ${i}` });
  }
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
