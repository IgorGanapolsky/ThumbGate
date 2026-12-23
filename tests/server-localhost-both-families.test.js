'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function health(host, port) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/health', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

test('a server started on "localhost" answers on 127.0.0.1 as well as ::1', async (t) => {
  const previous = { ...process.env };
  Object.assign(process.env, { THUMBGATE_FEEDBACK_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'localhost-both-')), THUMBGATE_API_KEY: crypto.randomUUID() });
  t.after(() => { for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name]; Object.assign(process.env, previous); });
  const { server, port } = await require('../src/api/server').startServer({ host: 'localhost', port: 0 });
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await health('127.0.0.1', port), 200, 'IPv4 loopback must answer');
  // Sandboxes can allow ::1 while denying interface enumeration. Probe an
  // independent ephemeral port so a broken application listener still fails.
  const hasV6 = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      if (['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(err.code)) resolve(false);
      else reject(err);
    });
    probe.listen({ host: '::1', port: 0 }, () => probe.close(() => resolve(true)));
  });
  t.diagnostic(hasV6 ? 'Checking IPv4 and IPv6 loopback' : 'Host has no IPv6 loopback');
  if (hasV6) assert.equal(await health('::1', port), 200, 'IPv6 loopback must answer');
});

test('only a request from this machine counts as local', async (t) => {
  const previous = { ...process.env };
  const key = crypto.randomUUID();
  Object.assign(process.env, { THUMBGATE_FEEDBACK_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'local-request-')), THUMBGATE_API_KEY: key, THUMBGATE_PRO_MODE: '1' });
  t.after(() => { for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name]; Object.assign(process.env, previous); });
  const { server, port } = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  // The local dashboard fills in this machine's key, so the key in the page shows who the server took for the owner.
  const pageHasKey = (pathname, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body.includes(key)));
    }).on('error', reject);
  });
  const local = { Host: `localhost:${port}` };
  const cases = [
    ['localhost', local, true],
    ['a local dev proxy', { ...local, 'X-Forwarded-Host': 'localhost:3000', 'X-Forwarded-For': '127.0.0.1' }, true],
    ['a public host', { Host: 'app.example.com' }, false],
    ['a public host with a local forwarded host', { Host: 'app.example.com', 'X-Forwarded-Host': 'localhost' }, false],
    ['a forwarded host list that starts local', { ...local, 'X-Forwarded-Host': 'localhost, app.example.com' }, false],
    ['a same-machine proxy naming a visitor', { ...local, 'X-Forwarded-For': '203.0.113.9' }, false],
    ['a visitor list that starts local', { ...local, 'X-Forwarded-For': '127.0.0.1, 203.0.113.9' }, false],
    ['a same-machine proxy with X-Real-IP', { ...local, 'X-Real-IP': '203.0.113.9' }, false],
    ['a proxy with the Forwarded header', { ...local, Forwarded: 'for=203.0.113.9' }, false],
  ];
  for (const pathname of ['/dashboard', '/lessons']) {
    for (const [name, headers, expected] of cases) {
      assert.equal(await pageHasKey(pathname, headers), expected, `${pathname}: ${name}`);
    }
  }
});

test('a connection from another machine is not local, whatever Host it sends', () => {
  const { isLocalRequest } = require('../src/api/server').__test__;
  const headers = { host: 'localhost:8787' };
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLocalRequest({ headers, socket: { remoteAddress } }), true, remoteAddress);
  for (const remoteAddress of ['192.168.1.20', '203.0.113.9', '::ffff:10.0.0.4', 'fe80::1', undefined]) assert.equal(isLocalRequest({ headers, socket: { remoteAddress } }), false, String(remoteAddress));
  assert.equal(isLocalRequest(undefined), false);
});

// Up to 1.104.0 the local dashboards listened on every network address.
test('the local dashboard commands answer on this computer only, unless the person opens them to the network', async (t) => {
  const external = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (!external) return t.skip('this machine has no network address to test from');
  const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '0.0.0.0', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const root = path.join(__dirname, '..');
  const open = async (extra) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-host-'));
    const port = await freePort();
    // HOST is set the way conda does it: it must not decide where the dashboard listens.
    const env = { ...process.env, HOME: home, USERPROFILE: home, HOST: '0.0.0.0', PORT: String(port), THUMBGATE_DASHBOARD_NO_OPEN: '1', THUMBGATE_NO_TELEMETRY: '1', ...extra };
    delete env.THUMBGATE_API_KEY;
    const { stdout } = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, [path.join(root, 'bin', 'cli.js'), 'dashboard', '--open'], { cwd: home, env, timeout: 30000 });
    const [, started, pid] = stdout.match(/^API (\d+) pid (\d+)$/m);
    t.after(() => { try { process.kill(Number(pid)); } catch { /* already gone */ } });
    return Number(started);
  };
  const port = await open({});
  assert.equal(await health('127.0.0.1', port), 200, 'this computer can open it');
  assert.equal(await health(external.address, port), null, 'the network cannot');
  assert.equal(await health(external.address, await open({ THUMBGATE_DASHBOARD_HOST: '0.0.0.0' })), 200, 'unless asked to');

  const { startLocalProDashboard } = require('../scripts/pro-local-dashboard');
  const hosts = [];
  const startServerImpl = async ({ host }) => { hosts.push(host); return { server: {}, port: 1 }; };
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-host-'));
  for (const env of [{ HOST: '0.0.0.0' }, { THUMBGATE_DASHBOARD_HOST: '0.0.0.0' }]) await startLocalProDashboard({ key: 'tg_pro_0123456789abcdef', env, homeDir, startServerImpl });
  assert.deepEqual(hosts, ['localhost', '0.0.0.0'], 'thumbgate pro follows the same rule');
});
