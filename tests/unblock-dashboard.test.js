'use strict';
// The dashboard Unblock panel (`thumbgate dashboard --open`): local-only routes over scripts/unblock.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-dash-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_API_KEY = 'test-api-key';
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.RAILWAY_ENVIRONMENT;
fs.mkdirSync(process.env.THUMBGATE_FEEDBACK_DIR, { recursive: true });

const { startServer } = require('../src/api/server');

let handle;
test.before(async () => { handle = await startServer({ port: 0, host: '127.0.0.1' }); });
test.after(async () => { if (handle) await new Promise((r) => handle.server.close(r)); });

function call(method, route, { body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port: handle.port,
      method,
      path: route,
      headers: {
        Authorization: 'Bearer test-api-key',
        'Content-Type': 'application/json',
        Host: host || `localhost:${handle.port}`,
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch { resolve({ status: res.statusCode, body: raw }); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('local dashboard shows unblock status', async () => {
  const r = await call('GET', '/v1/unblock');
  assert.equal(r.status, 200);
  assert.equal(typeof r.body.strict, 'boolean');
  assert.ok(Array.isArray(r.body.overrides));
});

test('a non-loopback Host never reaches the unblock routes', async () => {
  const r = await call('GET', '/v1/unblock', { host: 'thumbgate.ai' });
  assert.equal(r.status, 404);
});

test('dashboard refuses a hard block and grants, then revokes, an ordinary override', async () => {
  const hard = await call('POST', '/v1/unblock', { body: { gate: 'force-push', reason: 'trying to force push main' } });
  assert.equal(hard.status, 403);
  const ok = await call('POST', '/v1/unblock', { body: { gate: 'mabl-failure-honesty', reason: 'owner checked the run by hand', ttl: '1h' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.status.overrides.some((g) => g.gateId === 'mabl-failure-honesty'));
  const revoked = await call('POST', '/v1/unblock/revoke', { body: { gate: 'mabl-failure-honesty' } });
  assert.equal(revoked.status, 200);
  const after = await call('GET', '/v1/unblock');
  assert.ok(!after.body.overrides.some((g) => g.gateId === 'mabl-failure-honesty'));
});

test('the dashboard page carries the Unblock panel', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  assert.match(html, /id="unblockPanel"/);
  assert.match(html, /fetch\('\/v1\/unblock'/);
});
