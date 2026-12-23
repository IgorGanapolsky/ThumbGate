'use strict';
// Input handling on sign-in and other public endpoints, against a server in its own process.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

test('malformed requests get an error answer and the server keeps running', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-oauth-bad-'));
  const key = 'tg_admin_bad_input_test';
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '../src/api/server'))}).startServer({ port: 0, host: '127.0.0.1' }).then((h) => console.log('PORT=' + h.port))`], {
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_API_KEY: key, THUMBGATE_DISABLE_TELEMETRY: '1', _TEST_API_KEYS_PATH: path.join(dir, 'keys.json') },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; const m = out.match(/PORT=(\d+)/); if (m) resolve(Number(m[1])); });
      child.on('exit', () => reject(new Error('server did not start')));
    });
    const base = `http://127.0.0.1:${port}`;
    const register = (body) => fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    for (const body of ['null', '7', '"x"', '{"redirect_uris":[{"toString":1}]}', '{"redirect_uris":["https://a.example/cb\\nx"]}', '{"redirect_uris":["https://"]}']) {
      assert.equal((await register(body)).status, 400, body);
    }
    for (const target of ['/oauth/token', '/oauth/authorize']) {
      assert.equal((await fetch(base + target, { method: 'POST', body: '%%%' })).status, 400, target);
    }
    const post = (target, type, body) => fetch(base + target, { method: 'POST', headers: { 'Content-Type': type }, body });
    assert.equal((await post('/v1/marketing/install-email', 'application/json', 'null')).status, 400);
    assert.equal((await post('/checkout/pro', 'application/x-www-form-urlencoded', `a=${'x'.repeat(40_000)}`)).status, 413);
    for (const target of ['//', 'http://[bad']) {
      const line = await new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
        socket.once('data', (chunk) => { resolve(String(chunk).split('\r\n')[0]); socket.destroy(); });
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('closed without an answer')));
      });
      assert.match(line, / 400 /);
    }
    assert.equal((await register('{"redirect_uris":["https://claude.ai/api/mcp/auth_callback"]}')).status, 201);
    assert.equal(exited, false);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
