'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateMcpTransportRequest, isLoopbackHost } = require('../scripts/mcp-transport-strategy');

test('loopback server rejects foreign Host (DNS rebinding) and foreign Origin with 403', () => {
  const base = { listenHost: '127.0.0.1', hostHeader: '127.0.0.1:8787' };
  assert.equal(evaluateMcpTransportRequest(base).allowed, true);
  assert.equal(evaluateMcpTransportRequest({ ...base, hostHeader: 'evil.example:8787' }).reason, 'host_not_allowed');
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: 'https://evil.example' }).status, 403);
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: 'http://localhost:3000' }).allowed, true);
  assert.equal(evaluateMcpTransportRequest({ ...base, hostHeader: '[::1]:8787' }).allowed, true);
});

test('hosted server only accepts allowlisted or loopback Origins, and requests without Origin', () => {
  const base = { listenHost: '0.0.0.0', hostHeader: 'thumbgate.ai', allowedOrigins: ['https://claude.ai/', 'https://thumbgate.ai'] };
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: 'https://claude.ai' }).allowed, true);
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: 'http://localhost:6274' }).allowed, true);
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: 'https://evil.example' }).status, 403);
  assert.equal(evaluateMcpTransportRequest({ ...base, originHeader: undefined }).allowed, true);
  assert.equal(evaluateMcpTransportRequest({ ...base, hostHeader: 'anything.example' }).allowed, true, 'hosted Host is not restricted');
});

test('isLoopbackHost knows the loopback spellings', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true);
  for (const h of ['0.0.0.0', 'thumbgate.ai', '']) assert.equal(isLoopbackHost(h), false);
});

function request(port, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('live loopback /mcp returns 403 for rebinding Host and foreign Origin, 200 for a normal client', async () => {
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  process.env.THUMBGATE_FEEDBACK_DIR =fs.mkdtempSync(path.join(os.tmpdir(), 'tg-transport-'));
  const { startServer } = require('../src/api/server');
  const handle = await startServer({ port: 0, host: '127.0.0.1' });
  const port = handle.port;
  try {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
    assert.equal((await request(port, {}, init)).status, 200);
    assert.equal((await request(port, { Host: 'evil.example' }, init)).status, 403);
    assert.equal((await request(port, { Origin: 'https://evil.example' }, init)).status, 403);
    const kpiFile = path.join(process.env.THUMBGATE_FEEDBACK_DIR, 'tool-kpi.jsonl');
    const rows = fs.existsSync(kpiFile) ? fs.readFileSync(kpiFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.ok(rows.some((r) => r.includes('mcp_transport') && r.includes('blocked')), 'denied transport attempts are recorded in the tool KPI log');
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
});
