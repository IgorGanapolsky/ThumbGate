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
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* keep raw */ }
        handler(req, json, res);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('resolveOtlpConfig: respects airgap/offline flags and isolates Coralogix credentials to Coralogix destinations', () => {
  assert.equal(otel.resolveOtlpConfig({}), null);
  assert.equal(otel.resolveOtlpConfig({
    CORALOGIX_API_KEY: 'cx-test-key',
    THUMBGATE_OFFLINE: '1',
  }), null);
  assert.equal(otel.resolveOtlpConfig({
    CORALOGIX_API_KEY: 'cx-test-key',
    THUMBGATE_OFFLINE: 'true',
  }), null);
  assert.equal(otel.resolveOtlpConfig({
    CORALOGIX_API_KEY: 'cx-test-key',
    THUMBGATE_AIRGAP: '1',
  }), null);
  assert.equal(otel.resolveOtlpConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    THUMBGATE_NO_TELEMETRY: 'true',
  }), null);

  const otherCollector = otel.resolveOtlpConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example-provider.com',
    CORALOGIX_API_KEY: 'cx-must-not-leak',
  });
  assert.ok(otherCollector);
  assert.equal(otherCollector.isCoralogix, false);
  assert.equal(otherCollector.headers.Authorization, undefined);
  assert.equal(otherCollector.headers['CX-Application-Name'], undefined);

  const spoofHost = otel.resolveOtlpConfig({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://evilcoralogix.com',
    CORALOGIX_API_KEY: 'cx-must-not-leak',
  });
  assert.ok(spoofHost);
  assert.equal(spoofHost.isCoralogix, false);
  assert.equal(spoofHost.headers.Authorization, undefined);
});

test('resolveOtlpConfig: maps Coralogix region, Bearer auth, and CX application/subsystem headers', () => {
  const cfg = otel.resolveOtlpConfig({
    CORALOGIX_API_KEY: 'cx-secret-key',
    CORALOGIX_REGION: 'eu1',
    CX_APPLICATION_NAME: 'thumbgate-prod',
    CX_SUBSYSTEM_NAME: 'claude-code-gates',
  });
  assert.ok(cfg);
  assert.equal(cfg.baseUrl, 'https://ingress.eu1.coralogix.com');
  assert.equal(cfg.logsUrl, 'https://ingress.eu1.coralogix.com/v1/logs');
  assert.equal(cfg.tracesUrl, 'https://ingress.eu1.coralogix.com/v1/traces');
  assert.equal(cfg.isCoralogix, true);
  assert.equal(cfg.headers.Authorization, 'Bearer cx-secret-key');
  assert.equal(cfg.headers['CX-Application-Name'], 'thumbgate-prod');
  assert.equal(cfg.headers['CX-Subsystem-Name'], 'claude-code-gates');
});

test('validateEndpointUrl: rejects non-loopback http:// endpoints (SSRF/cleartext guard)', () => {
  assert.equal(otel.validateEndpointUrl('http://example.com:4318'), null);
  assert.equal(otel.validateEndpointUrl('http://169.254.169.254/latest'), null);
  assert.equal(otel.validateEndpointUrl('ftp://ingress.us1.coralogix.com'), null);
  assert.equal(otel.validateEndpointUrl('http://127.0.0.1:4318/'), 'http://127.0.0.1:4318');
  assert.equal(otel.validateEndpointUrl('https://ingress.us1.coralogix.com/'), 'https://ingress.us1.coralogix.com');
});

test('exportAuditRecords: sends Coralogix-compatible OTLP logs and traces to loopback collector', async () => {
  const received = [];
  const srv = await withMockOtlpServer((req, json, res) => {
    received.push({ path: req.url, headers: req.headers, body: json });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  try {
    const sample = {
      id: 'audit_1',
      timestamp: '2027-01-01T21:00:00.000Z',
      toolName: 'mcp__stripe__refund',
      decision: 'deny',
      enforcedDecision: 'deny',
      gateId: 'financial-spend-guard',
      host: 'claude-code',
      source: 'gates-engine',
      sessionId: 'sess_42',
      agentId: 'claude-code',
      projectKey: 'thumbgate',
      entryHash: 'a'.repeat(64),
      severity: 'critical',
      latencyMs: 3,
      thumbgateVersion: '1.107.2',
    };

    const result = await otel.exportAuditRecords([sample], {
      env: {
        CORALOGIX_OTLP_ENDPOINT: srv.url,
        CORALOGIX_API_KEY: 'cx-test-token',
        CX_APPLICATION_NAME: 'thumbgate',
        CX_SUBSYSTEM_NAME: 'ai-agents',
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.exported, 1);
    assert.equal(received.length, 2);

    const logReq = received.find((r) => r.path === '/v1/logs');
    const traceReq = received.find((r) => r.path === '/v1/traces');
    assert.ok(logReq);
    assert.ok(traceReq);

    assert.equal(logReq.headers.authorization, 'Bearer cx-test-token');
    assert.equal(logReq.headers['cx-application-name'], 'thumbgate');
    assert.equal(logReq.headers['cx-subsystem-name'], 'ai-agents');

    const resAttrs = Object.fromEntries(
      logReq.body.resourceLogs[0].resource.attributes.map((a) => [a.key, Object.values(a.value)[0]]),
    );
    assert.equal(resAttrs['service.name'], 'thumbgate');
    assert.equal(resAttrs['cx.application.name'], 'thumbgate');
    assert.equal(resAttrs['cx.subsystem.name'], 'ai-agents');

    const logRec = logReq.body.resourceLogs[0].scopeLogs[0].logRecords[0];
    assert.equal(logRec.severityText, 'ERROR');
    const logAttrs = Object.fromEntries(logRec.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
    assert.equal(logAttrs['event.name'], 'thumbgate.tool_decision');
    assert.equal(logAttrs['gen_ai.tool.name'], 'mcp__stripe__refund');
    assert.equal(logAttrs['mcp.method.name'], 'mcp__stripe__refund');
    assert.equal(logAttrs['thumbgate.decision'], 'deny');
    assert.equal(logAttrs['thumbgate.gate_id'], 'financial-spend-guard');
    assert.equal(logAttrs['thumbgate.entry_hash'], 'a'.repeat(64));

    const span = traceReq.body.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.status.code, 2);
    assert.equal(span.status.message, 'financial-spend-guard');
  } finally {
    await srv.close();
  }
});

test('audit-trail integration: recordAuditEvent triggers opt-in OTLP export without throwing on failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-audit-'));
  const received = [];
  const srv = await withMockOtlpServer((req, json, res) => {
    received.push({ path: req.url, body: json });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const prevEndpoint = process.env.THUMBGATE_OTLP_ENDPOINT;
  const prevOffline = process.env.THUMBGATE_OFFLINE;
  try {
    process.env.THUMBGATE_OTLP_ENDPOINT = srv.url;
    delete process.env.THUMBGATE_OFFLINE;

    const stored = auditTrail.recordAuditEvent({
      feedbackDir: tmpDir,
      toolName: 'Bash',
      toolInput: { command: 'echo hello' },
      decision: 'allow',
      host: 'codex',
      latencyMs: 2,
    });
    assert.ok(stored && stored.entryHash);

    const deadline = Date.now() + 2000;
    while (received.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(received.length, 2);
    const logRec = received.find((r) => r.path === '/v1/logs').body.resourceLogs[0].scopeLogs[0].logRecords[0];
    const attrs = Object.fromEntries(logRec.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
    assert.equal(attrs['thumbgate.entry_hash'], stored.entryHash);
  } finally {
    if (prevEndpoint === undefined) delete process.env.THUMBGATE_OTLP_ENDPOINT;
    else process.env.THUMBGATE_OTLP_ENDPOINT = prevEndpoint;
    if (prevOffline === undefined) delete process.env.THUMBGATE_OFFLINE;
    else process.env.THUMBGATE_OFFLINE = prevOffline;
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('review hardening: signal-specific endpoints, query strings, malformed headers, dry-run redaction, invalid signal, and aborted responses', async () => {
  const cfgLogs = otel.resolveOtlpConfig({
    THUMBGATE_OTLP_ENDPOINT: 'https://user:pass@ingress.us1.coralogix.com/v1/logs?tenant=acme',
    THUMBGATE_OTLP_HEADERS: 'X-Bad=%E0%A4%A,X-Ok=hello%20world',
  });
  assert.ok(cfgLogs);
  assert.equal(cfgLogs.logsUrl, 'https://user:pass@ingress.us1.coralogix.com/v1/logs?tenant=acme');
  assert.equal(cfgLogs.tracesUrl, 'https://user:pass@ingress.us1.coralogix.com/v1/traces?tenant=acme');
  assert.equal(cfgLogs.headers['X-Bad'], '%E0%A4%A');
  assert.equal(cfgLogs.headers['X-Ok'], 'hello world');

  const dry = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
    env: { THUMBGATE_OTLP_ENDPOINT: 'https://user:secretpass@ingress.us1.coralogix.com/v1/logs?api_key=tok123#frag' },
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.config.baseUrl, 'https://ingress.us1.coralogix.com/v1/logs');
  assert.equal(dry.config.baseUrl.includes('secretpass'), false);
  assert.equal(dry.config.baseUrl.includes('tok123'), false);
  assert.equal(dry.config.baseUrl.includes('user:'), false);

  const burstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-burst-'));
  const burstLogs = [];
  const burstSrv = await withMockOtlpServer((req, json, res) => {
    if (req.url === '/v1/logs' && json) {
      for (const rec of json.resourceLogs[0].scopeLogs[0].logRecords) burstLogs.push(rec);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const burstEnv = { ...process.env, THUMBGATE_OTLP_ENDPOINT: burstSrv.url, THUMBGATE_OFFLINE: '', THUMBGATE_AIRGAP: '' };
    let spawnedCount = 0;
    for (let i = 0; i < 15; i += 1) {
      const outcome = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow', entryHash: `h${i}` }, burstEnv, { queueDir: burstDir });
      if (outcome && outcome.spawned) spawnedCount += 1;
    }
    assert.equal(spawnedCount, 1);
    const deadline = Date.now() + 3000;
    while (burstLogs.length < 15 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(burstLogs.length, 15);
  } finally {
    await burstSrv.close();
    fs.rmSync(burstDir, { recursive: true, force: true });
  }

  const badSig = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
    env: { THUMBGATE_OTLP_ENDPOINT: 'https://ingress.us1.coralogix.com' },
    signal: 'metrics',
  });
  assert.equal(badSig.ok, false);
  assert.match(badSig.error, /invalid_signal/);

  const srv = await withMockOtlpServer((_req, _json, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
    res.write('{"partial":');
    res.destroy();
  });
  try {
    const aborted = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
      env: { THUMBGATE_OTLP_ENDPOINT: srv.url, THUMBGATE_OTLP_TIMEOUT_MS: '500' },
      signal: 'logs',
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.results.logs.ok, false);
  } finally {
    await srv.close();
  }

  let authSeen = null;
  const partialSrv = await withMockOtlpServer((req, _json, res) => {
    authSeen = req.headers.authorization || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: { rejectedLogRecords: 1, errorMessage: 'bad record' } }));
  });
  try {
    const authedUrl = partialSrv.url.replace('http://', 'http://collector:secret@');
    const partial = await otel.exportAuditRecords([{ toolName: 'Bash', decision: 'allow' }], {
      env: { THUMBGATE_OTLP_ENDPOINT: authedUrl },
      signal: 'logs',
    });
    assert.equal(partial.ok, false);
    assert.equal(partial.exported, 0);
    assert.equal(partial.results.logs.error, 'partial_rejection');
    assert.equal(authSeen, `Basic ${Buffer.from('collector:secret').toString('base64')}`);
  } finally {
    await partialSrv.close();
  }

  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-fail-'));
  const failSrv = await withMockOtlpServer((_req, _json, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const envA = { THUMBGATE_OTLP_ENDPOINT: failSrv.url, THUMBGATE_OTLP_HEADERS: 'X-Tenant=a' };
    const envB = { THUMBGATE_OTLP_ENDPOINT: failSrv.url, THUMBGATE_OTLP_HEADERS: 'X-Tenant=b' };
    const cfgA = otel.resolveOtlpConfig(envA);
    const cfgB = otel.resolveOtlpConfig(envB);
    const outA = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow', toolInput: { huge: 'x'.repeat(200000) } }, envA, { queueDir: failDir });
    const outB = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow' }, envB, { queueDir: failDir });
    assert.ok(outA && outB && outA.spoolDir !== outB.spoolDir, 'distinct configs must use partitioned spool dirs');
    assert.ok(cfgA && cfgB);
    const deadline = Date.now() + 2500;
    while (fs.existsSync(path.join(outA.spoolDir, 'worker.lock')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const leftFiles = fs.readdirSync(outA.spoolDir).filter((f) => f.startsWith('evt.'));
    assert.equal(leftFiles.length, 1, 'failed export must preserve unsent spool event file');
    const saved = JSON.parse(fs.readFileSync(path.join(outA.spoolDir, leftFiles[0]), 'utf8'));
    assert.equal(saved.toolInput, undefined, 'spool file must strip unexported toolInput');
  } finally {
    await failSrv.close();
    fs.rmSync(failDir, { recursive: true, force: true });
  }

  const perSigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-persig-'));
  let logPosts = 0;
  let tracePosts = 0;
  const perSigSrv = await withMockOtlpServer((req, _json, res) => {
    if (req.url === '/v1/logs') {
      logPosts += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    tracePosts += 1;
    res.writeHead(tracePosts === 1 ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    const out = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow' }, { THUMBGATE_OTLP_ENDPOINT: perSigSrv.url }, { queueDir: perSigDir });
    const deadline = Date.now() + 2500;
    while (fs.existsSync(path.join(out.spoolDir, 'worker.lock')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(logPosts, 1, 'already accepted logs must not be duplicated when traces retry');
    assert.equal(tracePosts, 2, 'failed trace signal must retry independently');
    assert.equal(fs.readdirSync(out.spoolDir).filter((f) => f.startsWith('evt.')).length, 0);
  } finally {
    await perSigSrv.close();
    fs.rmSync(perSigDir, { recursive: true, force: true });
  }

  const poisonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-otel-poison-'));
  const poisonSrv = await withMockOtlpServer((_req, _json, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"bad_payload"}');
  });
  try {
    const out = otel.maybeExportAuditRecord({ toolName: 'Bash', decision: 'allow' }, { THUMBGATE_OTLP_ENDPOINT: poisonSrv.url }, { queueDir: poisonDir });
    const deadline = Date.now() + 2500;
    while (fs.existsSync(path.join(out.spoolDir, 'worker.lock')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(fs.readdirSync(out.spoolDir).filter((f) => f.startsWith('evt.')).length, 0, 'permanent 4xx must not block spool');
    assert.equal(fs.readdirSync(path.join(out.spoolDir, 'dead')).filter((f) => f.startsWith('evt.')).length, 1, 'permanent 4xx batch must be quarantined in dead/');
  } finally {
    await poisonSrv.close();
    fs.rmSync(poisonDir, { recursive: true, force: true });
  }
});
