'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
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
  // Hosts without an IPv6 loopback cannot be checked; where it exists it must answer too.
  const hasV6 = Object.values(os.networkInterfaces()).flat().some((i) => i && i.address === '::1');
  if (hasV6) assert.equal(await health('::1', port), 200, 'IPv6 loopback must answer');
});
