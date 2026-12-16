'use strict';
// Regression: `thumbgate dashboard --open` reused any server answering /health on :3456. A long-running server
// from an older install lacks /override, so the browser got the 404 page. The CLI must only reuse a server that
// runs this build, otherwise start this build on another port and open that.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const net = require('node:net');
const cp = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('dashboard --open skips a stale server and serves /override from this build', async () => {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stale-dash-'));
  const stale = http.createServer((req, res) => {
    if (req.url === '/health') { res.setHeader('Content-Type', 'application/json'); res.end('{"version":"0.0.1"}'); return; }
    res.statusCode = 404; res.end('This page doesn\'t exist');
  });
  await new Promise((r) => stale.listen(port, '127.0.0.1', r));
  let child = null;
  let spawnedPort = null;
  try {
    // Async on purpose: the fake stale server lives on this event loop and must answer the CLI's /health probe.
    const out = await new Promise((resolve) => {
      const proc = cp.spawn(process.execPath, [CLI, 'dashboard', '--open'], {
        env: { ...process.env, PORT: String(port), HOME: home, USERPROFILE: home, THUMBGATE_DASHBOARD_NO_OPEN: '1', THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate') },
      });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c) => { stdout += c; });
      proc.stderr.on('data', (c) => { stderr += c; });
      const timer = setTimeout(() => proc.kill(), 60000);
      proc.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
    });
    const m = /^API (\d+) pid (\d+)/m.exec(out.stdout);
    assert.ok(m, `expected "API <port> pid <n>" on stdout, got: ${out.stdout}\n${out.stderr}`);
    spawnedPort = Number(m[1]);
    child = Number(m[2]);
    assert.notEqual(spawnedPort, port, 'must not reuse the stale server');
    const ready = /Ready: http:\/\/127\.0\.0\.1:(\d+)\/dashboard/.exec(out.stdout);
    assert.ok(ready, `expected the Ready URL on stdout, got: ${out.stdout}`);
    assert.equal(Number(ready[1]), spawnedPort);
    const dash = await get(spawnedPort, '/dashboard?project=all');
    assert.ok(dash.status < 400, `/dashboard status ${dash.status}`);
    const override = await get(spawnedPort, '/override');
    assert.equal(override.status, 200, '/override must exist on the server the CLI opens');
    assert.doesNotMatch(override.body, /This page doesn't exist/);
  } finally {
    if (child) { try { process.kill(child); } catch { /* already gone */ } }
    await new Promise((r) => stale.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
