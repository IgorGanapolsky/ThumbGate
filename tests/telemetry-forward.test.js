'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { spawnSync } = require('child_process');
const path = require('path');

const {
  TELEMETRY_FORWARDED_HEADER: FORWARDED_HEADER,
  resolveTelemetryForwardUrl: resolveForwardUrl,
  shouldForwardTelemetry: shouldForward,
  forwardTelemetryPing,
} = require('../scripts/telemetry-analytics');

function startStub(statusCode = 204) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(statusCode);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, received, url: `http://127.0.0.1:${port}/v1/telemetry/ping` });
    });
  });
}

test('the CLI sends pings to thumbgate.ai by default', () => {
  const script = path.join(__dirname, '..', 'scripts', 'cli-telemetry.js');
  const env = { ...process.env };
  delete env.THUMBGATE_API_URL;
  const out = spawnSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(script)}).TELEMETRY_ENDPOINT)`], { env, encoding: 'utf8' });
  assert.equal(out.stdout.trim(), 'https://thumbgate.ai/v1/telemetry/ping');
});

test('forwarding is off unless THUMBGATE_TELEMETRY_FORWARD_URL is a valid http(s) URL', async () => {
  assert.equal(resolveForwardUrl({}), null);
  assert.equal(resolveForwardUrl({ THUMBGATE_TELEMETRY_FORWARD_URL: 'not a url' }), null);
  assert.equal(resolveForwardUrl({ THUMBGATE_TELEMETRY_FORWARD_URL: 'file:///etc/passwd' }), null);
  assert.equal(shouldForward({}, {}), false);
  const result = await forwardTelemetryPing({ eventType: 'x' }, {}, { env: {} });
  assert.deepEqual(result, { forwarded: false, reason: 'disabled' });
});

test('a ping is forwarded with the headers the ingest reads and a loop guard', async (t) => {
  const stub = await startStub(204);
  t.after(() => stub.server.close());
  const env = { THUMBGATE_TELEMETRY_FORWARD_URL: stub.url };
  const payload = { eventType: 'upgrade_prompt_shown', installId: 'test-install' };
  const result = await forwardTelemetryPing(payload, {
    'user-agent': 'thumbgate-cli/1.46.0',
    'sec-gpc': '1',
    authorization: 'Bearer secret',
    cookie: 'a=b',
  }, { env });
  assert.equal(result.forwarded, true);
  assert.equal(stub.received.length, 1);
  const got = stub.received[0];
  assert.equal(got.method, 'POST');
  assert.equal(got.url, '/v1/telemetry/ping');
  assert.deepEqual(JSON.parse(got.body), payload);
  assert.equal(got.headers[FORWARDED_HEADER], '1');
  assert.equal(got.headers['user-agent'], 'thumbgate-cli/1.46.0');
  assert.equal(got.headers['sec-gpc'], '1', 'privacy opt-out still applies at the destination');
  assert.equal(got.headers.authorization, undefined, 'credentials are not passed on');
  assert.equal(got.headers.cookie, undefined);
});

test('a ping that was already forwarded is never forwarded again', async (t) => {
  const stub = await startStub(204);
  t.after(() => stub.server.close());
  const env = { THUMBGATE_TELEMETRY_FORWARD_URL: stub.url };
  const result = await forwardTelemetryPing({ eventType: 'x' }, { [FORWARDED_HEADER]: '1' }, { env });
  assert.equal(result.forwarded, false);
  assert.equal(stub.received.length, 0);
});

test('an unreachable or failing destination resolves without throwing', async (t) => {
  const failing = await startStub(500);
  t.after(() => failing.server.close());
  const bad = await forwardTelemetryPing({ eventType: 'x' }, {}, { env: { THUMBGATE_TELEMETRY_FORWARD_URL: failing.url } });
  assert.equal(bad.forwarded, false);
  assert.equal(bad.status, 500);

  const closed = await startStub(204);
  const deadUrl = closed.url;
  await new Promise((r) => closed.server.close(r));
  const dead = await forwardTelemetryPing({ eventType: 'x' }, {}, { env: { THUMBGATE_TELEMETRY_FORWARD_URL: deadUrl }, timeoutMs: 500 });
  assert.equal(dead.forwarded, false);
});
