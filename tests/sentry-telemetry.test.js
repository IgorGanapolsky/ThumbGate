'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseDsn,
  normalizeRoutePath,
  shouldSampleTransaction,
  createSentryClient,
} = require('../scripts/sentry-telemetry');

const SAMPLE_DSN = 'https://eacea9afb0a9f69fbb11bf5c8b11b034@o4509329568235520.ingest.us.sentry.io/4512692794294272';

test('parseDsn validates Sentry HTTPS DSNs and rejects non-Sentry hosts', () => {
  const parsed = parseDsn(SAMPLE_DSN);
  assert.equal(parsed.projectId, '4512692794294272');
  assert.equal(parsed.envelopePath, '/api/4512692794294272/envelope/');
  assert.equal(parseDsn(''), null);
  assert.equal(parseDsn('http://key@evil.example.com/123'), null);
  assert.equal(parseDsn('https://key@evil.example.com/123'), null);
});

test('normalizeRoutePath strips query strings and high-cardinality IDs', () => {
  assert.equal(normalizeRoutePath('/v1/events/123456?token=abc'), '/v1/events/:num');
  assert.equal(normalizeRoutePath('/v1/sessions/deadbeef1234/status'), '/v1/sessions/:id/status');
});

test('shouldSampleTransaction always traces health, pricing, checkout, and 5xx', () => {
  assert.equal(shouldSampleTransaction('/health', 200, 0), true);
  assert.equal(shouldSampleTransaction('/pricing', 200, 0), true);
  assert.equal(shouldSampleTransaction('/checkout/pro', 200, 0), true);
  assert.equal(shouldSampleTransaction('/random-page', 503, 0), true);
  assert.equal(shouldSampleTransaction('/random-page', 200, 0), false);
});

test('createSentryClient is fail-open no-op when SENTRY_DSN is unset', () => {
  const sent = [];
  const client = createSentryClient({ env: {}, transport: (x) => sent.push(x) });
  assert.equal(client.enabled, false);
  assert.equal(client.captureException(new Error('boom')), false);
  assert.equal(client.recordHttpTransaction({ pathname: '/health', statusCode: 200 }), false);
  assert.equal(sent.length, 0);
});

test('createSentryClient emits redacted exception and transaction envelopes with release SHA', () => {
  const sent = [];
  const client = createSentryClient({
    env: {
      SENTRY_DSN: SAMPLE_DSN,
      SENTRY_ENVIRONMENT: 'production',
      SENTRY_TRACES_SAMPLE_RATE: '0.25',
      THUMBGATE_BUILD_SHA: 'abc123def456',
    },
    transport: (x) => sent.push(x),
  });

  const syntheticBearer = ['Authorization: Bearer ', 'eyJhbGciOiJIUzI1NiJ9', '.payload.sig'].join('');
  assert.equal(client.enabled, true);
  assert.equal(client.captureException(new Error(`Upstream failed (${syntheticBearer})`), {
    tags: { layer: 'http_api' },
  }), true);
  assert.equal(client.recordHttpTransaction({
    method: 'GET',
    pathname: '/pricing',
    category: 'page',
    statusCode: 200,
    startedAtSec: 1735590000,
    durationMs: 42.5,
  }), true);

  assert.equal(sent.length, 2);
  const errLines = sent[0].body.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(errLines[1].type, 'event');
  assert.equal(errLines[2].release, 'abc123def456');
  assert.equal(errLines[2].environment, 'production');
  assert.doesNotMatch(errLines[2].exception.values[0].value, /eyJhbGciOiJIUzI1NiJ9/);

  const txLines = sent[1].body.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(txLines[1].type, 'transaction');
  assert.equal(txLines[2].transaction, 'GET /pricing');
  assert.equal(txLines[2].contexts.trace.op, 'http.server');
  assert.equal(txLines[2].contexts.trace.status, 'ok');
});

test('sentry-release workflow targets max-smith-kdp-llc organization slug', () => {
  const wf = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'sentry-release.yml'),
    'utf8',
  );
  assert.match(wf, /SENTRY_ORG:\s*max-smith-kdp-llc/);
  assert.match(wf, /SENTRY_PROJECT:\s*thumbgate/);
});
