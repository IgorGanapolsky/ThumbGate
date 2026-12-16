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

// Since the admin override change, the POST routes need the person session from the override page.
let personCookie = null;
async function getPersonCookie() {
  if (personCookie) return personCookie;
  const token = require('../scripts/admin-override').session.issueLaunchToken();
  const r = await call('GET', `/override?t=${encodeURIComponent(token)}`);
  personCookie = String(r.headers['set-cookie'] || '').split(';')[0];
  return personCookie;
}

function call(method, route, { body, host, cookie } = {}) {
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
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }); } catch { resolve({ status: res.statusCode, headers: res.headers, body: raw }); } });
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
  const cookie = await getPersonCookie();
  const agentTry = await call('POST', '/v1/unblock', { body: { gate: 'stateful-helper-script-bypass', reason: 'agent tries to approve itself' } });
  assert.equal(agentTry.status, 403, 'no person session, no override');
  const hard = await call('POST', '/v1/unblock', { cookie, body: { gate: 'force-push', reason: 'trying to force push main' } });
  assert.equal(hard.status, 403);
  const ok = await call('POST', '/v1/unblock', { cookie, body: { gate: 'stateful-helper-script-bypass', reason: 'owner checked the run by hand', ttl: '1h' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.status.overrides.some((g) => g.gateId === 'stateful-helper-script-bypass'));
  const revoked = await call('POST', '/v1/unblock/revoke', { cookie, body: { gate: 'stateful-helper-script-bypass' } });
  assert.equal(revoked.status, 200);
  const after = await call('GET', '/v1/unblock');
  assert.ok(!after.body.overrides.some((g) => g.gateId === 'stateful-helper-script-bypass'));
});

test('the dashboard page carries the Unblock panel', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  assert.match(html, /id="unblockPanel"/);
  assert.match(html, /fetch\('\/v1\/unblock'/);
});

test('holds come from the project the dashboard selected, not the server folder', async () => {
  const projectB = fs.mkdtempSync(path.join(tmp, 'project-b-'));
  fs.mkdirSync(path.join(projectB, '.git'));
  const { getFeedbackPaths } = require('../scripts/feedback-paths');
  const dirB = getFeedbackPaths({ projectDir: projectB, explicitProjectDir: projectB, skipExplicitFeedbackDir: true }).FEEDBACK_DIR;
  assert.notEqual(path.resolve(dirB), path.resolve(process.env.THUMBGATE_FEEDBACK_DIR));
  fs.mkdirSync(dirB, { recursive: true });
  const hold = { id: 'hold-b', kind: 'action', toolName: 'Bash', signature: 'git push', createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dirB, 'send-gate-state.json'), JSON.stringify({ holds: [hold], actions: [] }));
  const route = `/v1/unblock?projectDir=${encodeURIComponent(projectB)}`;
  const before = await call('GET', route);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.holds.length, 1, 'project B hold is listed');
  const released = await call('POST', route, { cookie: await getPersonCookie(), body: { gate: 'holds' } });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.released, 1);
  assert.equal(released.body.status.holds.length, 0);
});
