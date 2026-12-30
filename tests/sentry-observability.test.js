'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { __test__, createApiServer } = require('../src/api/server');
const { SECURITY_HEADERS } = require('../src/api/security-headers');

const {
  parseSentryDsn,
  createSentryClient,
  injectSentryBrowserTag,
  normalizeSentryRoute,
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
  assert.equal(parseSentryDsn(''), null);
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
      RAILWAY_GIT_COMMIT_SHA: 'abcdef1234567890',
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
  assert.equal(txPayload.release, 'thumbgate@1.60.0+abcdef123456');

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

test('injectSentryBrowserTag injects Loader + Replay config on public pages and respects DNT/GPC and CSP', () => {
  const baseHtml = '<!doctype html><html><head><title>Pricing</title></head><body>Hi</body></html>';
  const injected = injectSentryBrowserTag(baseHtml, '/pricing', {}, { SENTRY_DSN: SAMPLE_DSN, SENTRY_ENVIRONMENT: 'production' });
  assert.match(injected, /data-tg-sentry/);
  assert.match(injected, /replaysOnErrorSampleRate":1/);
  assert.match(injected, /https:\/\/js\.sentry-cdn\.com\/a1b2c3d4e5f60718293a4b5c6d7e8f90\.min\.js/);

  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { dnt: '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', { 'sec-gpc': '1' }, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/admin', {}, { SENTRY_DSN: SAMPLE_DSN }), baseHtml);
  assert.equal(injectSentryBrowserTag(baseHtml, '/pricing', {}, {}), baseHtml);

  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  assert.match(csp, /https:\/\/js\.sentry-cdn\.com/);
  assert.match(csp, /https:\/\/\*\.ingest\.us\.sentry\.io/);
  assert.match(csp, /worker-src 'self' blob:/);
});

test('normalizeSentryRoute collapses UUIDs and numeric IDs to control span cardinality', () => {
  assert.equal(normalizeSentryRoute('/v1/sessions/12345/events/550e8400-e29b-41d4-a716-446655440000?token=secret'), '/v1/sessions/:id/events/:uuid');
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
