'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const otel = require('../scripts/otel-exporter');
const auditTrail = require('../scripts/audit-trail');

function withMockOtlpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        handler(req, json, res);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

async function waitUnlocked(spoolDir, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (fs.existsSync(path.join(spoolDir, 'worker.lock')) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('resolveOtlpConfig: respects airgap/offline flags and isolates Coralogix credentials', () => {
  assert.equal(otel.resolveOtlpConfig({}), null);
  assert.equal(otel.resolveOtlpConfig({ CORALOGIX_API_KEY: 'cx', THUMBGATE_OFFLINE: '1' }), null);
  assert.equal(otel.resolveOtlpConfig({ CORALOGIX_API_KEY: 'cx', THUMBGATE_OFFLINE: 'true' }), null);
  assert.equal(otel.resolveOtlpConfig({ CORALOGIX_API_KEY: 'cx', THUMBGATE_AIRGAP: '1' }), null);
  assert.equal(otel.resolveOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', THUMBGATE_NO_TELEMETRY: 'true' }), null);

  const other = otel.resolveOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example.com', CORALOGIX_API_KEY: 'cx-secret' });
  assert.equal(other.isCoralogix, false);
  assert.equal(other.headers.Authorization, undefined);
  assert.equal(other.headers['CX-Application-Name'], undefined);

  const spoof = otel.resolveOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://evilcoralogix.com', CORALOGIX_API_KEY: 'cx-secret' });
  assert.equal(spoof.isCoralogix, false);
  assert.equal(spoof.headers.Authorization, undefined);

  const cfg = otel.resolveOtlpConfig({ CORALOGIX_API_KEY: 'cx-key', CORALOGIX_REGION: 'eu1', CX_APPLICATION_NAME: 'tg-prod', CX_SUBSYSTEM_NAME: 'claude-gates' });
  assert.equal(cfg.logsUrl, 'https://ingress.eu1.coralogix.com/v1/logs');
  assert.equal(cfg.tracesUrl, 'https://ingress.eu1.coralogix.com/v1/traces');
  assert.equal(cfg.isCoralogix, true);
  assert.equal(cfg.headers.Authorization, 'Bearer cx-key');
  assert.equal(cfg.headers['CX-Application-Name'], 'tg-prod');
  assert.equal(cfg.headers['CX-Subsystem-Name'], 'claude-gates');
});

test('validateEndpointUrl: enforces HTTPS for remote hosts and allows loopback HTTP', () => {
  assert.equal(otel.validateEndpointUrl('http://example.com:4318'), null);
  assert.equal(otel.validateEndpointUrl('http://169.254.169.254/latest'), null);
  assert.equal(otel.validateEndpointUrl('ftp://ingress.us1.coralogix.com'), null);
  assert.equal(otel.validateEndpointUrl('http://127.0.0.1:4318/'), 'http://127.0.0.1:4318');
  assert.equal(otel.validateEndpointUrl('http://[::1]:4318/'), 'http://[::1]:4318');
  assert.equal(otel.validateEndpointUrl('https://ingress.us1.coralogix.com/'), 'https://ingress.us1.coralogix.com');
});

test('exportAuditRecords: sends Coralogix OTLP logs/traces and audit-trail triggers async export', async () => {
  const received = [];
  const srv = await withMockOtlpServer((req, json, res) => {
    received.push({ path: req.url, headers: req.headers, body: json });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-audit-'));
  const prevEndpoint = process.env.THUMBGATE_OTLP_ENDPOINT;
  const prevOffline = process.env.THUMBGATE_OFFLINE;
  try {
    const sample = {
      id: 'audit_1', timestamp: '2027-01-01T21:00:00.000Z', toolName: 'mcp__stripe__refund',
      decision: 'deny', enforcedDecision: 'deny', gateId: 'financial-spend-guard', host: 'claude-code',
      source: 'gates-engine', sessionId: 'sess_42', agentId: 'claude-code', projectKey: 'thumbgate',
      entryHash: 'a'.repeat(64), severity: 'critical', latencyMs: 3, thumbgateVersion: '1.107.2',
    };
    const result = await otel.exportAuditRecords([sample], {
      env: { CORALOGIX_OTLP_ENDPOINT: srv.url, CORALOGIX_API_KEY: 'cx-tok', CX_APPLICATION_NAME: 'thumbgate', CX_SUBSYSTEM_NAME: 'ai-agents' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.exported, 1);
    const logReq = received.find((r) => r.path === '/v1/logs');
    const traceReq = received.find((r) => r.path === '/v1/traces');
    assert.equal(logReq.headers.authorization, 'Bearer cx-tok');
    assert.equal(logReq.headers['cx-application-name'], 'thumbgate');
    const logRec = logReq.body.resourceLogs[0].scopeLogs[0].logRecords[0];
    assert.equal(logRec.severityText, 'ERROR');
    const attrs = Object.fromEntries(logRec.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
    assert.equal(attrs['mcp.method.name'], 'mcp__stripe__refund');
    assert.equal(attrs['thumbgate.gate_id'], 'financial-spend-guard');
    assert.equal(traceReq.body.resourceSpans[0].scopeSpans[0].spans[0].status.code, 2);

    received.length = 0;
    process.env.THUMBGATE_OTLP_ENDPOINT = srv.url;
    delete process.env.THUMBGATE_OFFLINE;
    const stored = auditTrail.recordAuditEvent({
      feedbackDir: tmpDir, toolName: 'Bash', toolInput: { command: 'echo hi' }, decision: 'allow', host: 'codex', latencyMs: 2,
    });
    const deadline = Date.now() + 2500;
    while (received.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(received.length, 2);
    const exportedRec = received.find((r) => r.path === '/v1/logs').body.resourceLogs[0].scopeLogs[0].logRecords[0];
    const exportedAttrs = Object.fromEntries(exportedRec.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
    assert.equal(exportedAttrs['thumbgate.entry_hash'], stored.entryHash);
  } finally {
    if (prevEndpoint === undefined) delete process.env.THUMBGATE_OTLP_ENDPOINT; else process.env.THUMBGATE_OTLP_ENDPOINT = prevEndpoint;
    if (prevOffline === undefined) delete process.env.THUMBGATE_OFFLINE; else process.env.THUMBGATE_OFFLINE = prevOffline;
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('URL normalization, header decoding, dry-run redaction, Basic auth, partialSuccess, and aborted HTTP', async () => {
  const cfgLogs = otel.resolveOtlpConfig({
    THUMBGATE_OTLP_ENDPOINT: 'https://user:pass@ingress.us1.coralogix.com/v1/logs?tenant=acme',
    THUMBGATE_OTLP_HEADERS: 'X-Bad=%E0%A4%A,X-Ok=hello%20world',
  });
  assert.equal(cfgLogs.logsUrl, 'https://user:pass@ingress.us1.coralogix.com/v1/logs?tenant=acme');
  assert.equal(cfgLogs.tracesUrl, 'https://user:pass@ingress.us1.coralogix.com/v1/traces?tenant=acme');
  assert.equal(cfgLogs.headers['X-Bad'], '%E0%A4%A');
  assert.equal(cfgLogs.headers['X-Ok'], 'hello world');

  const dry = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
    env: { THUMBGATE_OTLP_ENDPOINT: 'https://user:secretpass@ingress.us1.coralogix.com/v1/logs?api_key=tok123#frag' },
    dryRun: true,
  });
  assert.equal(dry.config.baseUrl, 'https://ingress.us1.coralogix.com/v1/logs');

  const badSig = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
    env: { THUMBGATE_OTLP_ENDPOINT: 'https://ingress.us1.coralogix.com' },
    signal: 'metrics',
  });
  assert.equal(badSig.ok, false);
  assert.match(badSig.error, /invalid_signal/);

  const abortSrv = await withMockOtlpServer((_req, _json, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
    res.write('{"partial":');
    res.destroy();
  });
  try {
    const aborted = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
      env: { THUMBGATE_OTLP_ENDPOINT: abortSrv.url, THUMBGATE_OTLP_TIMEOUT_MS: '500' }, signal: 'logs',
    });
    assert.equal(aborted.ok, false);
  } finally { await abortSrv.close(); }

  let authSeen = null;
  const partialSrv = await withMockOtlpServer((req, _json, res) => {
    authSeen = req.headers.authorization || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: { rejectedLogRecords: 1 } }));
  });
  try {
    const authedUrl = partialSrv.url.replace('http://', 'http://collector:secret@');
    const partial = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
      env: { THUMBGATE_OTLP_ENDPOINT: authedUrl }, signal: 'logs',
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.results.logs.error, 'partial_rejection');
    assert.equal(authSeen, `Basic ${Buffer.from('collector:secret').toString('base64')}`);
  } finally { await partialSrv.close(); }
});

test('Maildir spool: single-worker burst coalescing, config partitioning, cross-worker per-signal persistence, and 4xx dead-letter', async () => {
  const burstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-burst-'));
  const burstLogs = [];
  const burstSrv = await withMockOtlpServer((req, json, res) => {
    if (req.url === '/v1/logs' && json) burstLogs.push(...json.resourceLogs[0].scopeLogs[0].logRecords);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const env = { ...process.env, THUMBGATE_OTLP_ENDPOINT: burstSrv.url, THUMBGATE_OFFLINE: '', THUMBGATE_AIRGAP: '' };
    let spawned = 0;
    for (let i = 0; i < 15; i += 1) {
      if (otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow', entryHash: `h${i}` }, env, { queueDir: burstDir })?.spawned) spawned += 1;
    }
    assert.equal(spawned, 1);
    const deadline = Date.now() + 3000;
    while (burstLogs.length < 15 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(burstLogs.length, 15);
  } finally { await burstSrv.close(); fs.rmSync(burstDir, { recursive: true, force: true }); }

  const perSigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-persig-'));
  let logPosts = 0;
  let tracePosts = 0;
  let traceHealthy = false;
  const perSigSrv = await withMockOtlpServer((req, _json, res) => {
    if (req.url === '/v1/logs') { logPosts += 1; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    tracePosts += 1;
    res.writeHead(traceHealthy ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const envA = { THUMBGATE_OTLP_ENDPOINT: perSigSrv.url, THUMBGATE_OTLP_HEADERS: 'X-Tenant=a' };
    const envB = { THUMBGATE_OTLP_ENDPOINT: perSigSrv.url, THUMBGATE_OTLP_HEADERS: 'X-Tenant=b' };
    const outA = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow', toolInput: { huge: 'x'.repeat(200000) } }, envA, { queueDir: perSigDir });
    const outB = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow' }, envB, { queueDir: perSigDir });
    assert.notEqual(outA.spoolDir, outB.spoolDir);
    await waitUnlocked(outA.spoolDir);
    await waitUnlocked(outB.spoolDir);
    const leftA = fs.readdirSync(outA.spoolDir).filter((f) => f.startsWith('evt.'));
    assert.equal(leftA.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(outA.spoolDir, leftA[0]), 'utf8'));
    assert.equal(saved.toolInput, undefined);
    assert.deepEqual(saved._signals, ['traces']);

    const logsBeforeRecovery = logPosts;
    traceHealthy = true;
    await otel.drainSpoolDir(outA.spoolDir, path.join(outA.spoolDir, 'worker.lock'), envA);
    assert.equal(logPosts, logsBeforeRecovery, 'persisted _signals must prevent duplicating already accepted logs across workers');
    assert.equal(fs.readdirSync(outA.spoolDir).filter((f) => f.startsWith('evt.')).length, 0);
  } finally { await perSigSrv.close(); fs.rmSync(perSigDir, { recursive: true, force: true }); }

  const poisonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-poison-'));
  const poisonSrv = await withMockOtlpServer((_req, _json, res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{}'); });
  try {
    const out = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow' }, { THUMBGATE_OTLP_ENDPOINT: poisonSrv.url }, { queueDir: poisonDir });
    await waitUnlocked(out.spoolDir);
    assert.equal(fs.readdirSync(out.spoolDir).filter((f) => f.startsWith('evt.')).length, 0);
    assert.equal(fs.readdirSync(path.join(out.spoolDir, 'dead')).filter((f) => f.startsWith('evt.')).length, 1);
  } finally { await poisonSrv.close(); fs.rmSync(poisonDir, { recursive: true, force: true }); }
});
