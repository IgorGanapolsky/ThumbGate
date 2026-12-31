'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildAuthZenDiscovery, createPolicyBundle, verifyPolicyBundle, createAuditLedger,
  evaluateAuthZen, evaluateAuthZenBatch, runPolicyTestSuite,
  adaptEnvoyExtAuthz, formatEnvoyResponse, adaptDataPlatformAction, adaptMcpToolCall,
} = require('../src/authzen-synapse');

test('OpenID AuthZEN 1.0 discovery metadata normalizes valid origins and rejects non-HTTP schemes', () => {
  const doc = buildAuthZenDiscovery('https://thumbgate.ai/');
  assert.equal(doc.policy_decision_point, 'https://thumbgate.ai');
  assert.equal(doc.access_evaluation_endpoint, 'https://thumbgate.ai/access/v1/evaluation');
  assert.equal(doc.access_evaluations_endpoint, 'https://thumbgate.ai/access/v1/evaluations');
  assert.equal(doc.authzen_version, '1.0');
  assert.ok(doc.supported_adapters.includes('envoy-ext-authz'));
  assert.ok(doc.supported_adapters.includes('kafka-topic'));
  assert.ok(doc.supported_adapters.includes('trino-sql'));
  assert.equal(buildAuthZenDiscovery('javascript:alert(1)').policy_decision_point, 'https://thumbgate.ai');
});

test('AuthZEN OBO enforces Human ∩ Agent intersection and fails closed on missing delegation', () => {
  const noDelegation = evaluateAuthZen({
    subject: { type: 'agent', id: 'codex', properties: { role: 'developer' } },
    resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'write' },
  });
  assert.equal(noDelegation.decision, false);
  assert.equal(noDelegation.context.reason_code, 'deny_missing_obo_delegation');

  const roleEscalation = evaluateAuthZen({
    subject: { type: 'agent', id: 'grok', properties: { role: 'researcher', delegated_by: 'igor' } },
    resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'deploy' },
  });
  assert.equal(roleEscalation.decision, false);
  assert.equal(roleEscalation.context.reason_code, 'deny_agent_role_scope');

  const humanScopeCap = evaluateAuthZen({
    subject: { type: 'agent', id: 'release-bot', properties: { role: 'release_engineer', delegated_by: 'junior-dev', delegated_scopes: ['fs:read', 'tests:run'] } },
    resource: { type: 'service', id: 'prod-api' }, action: { name: 'deploy' },
  });
  assert.equal(humanScopeCap.decision, false);
  assert.equal(humanScopeCap.context.reason_code, 'deny_human_delegation_scope');

  const valid = evaluateAuthZen({
    subject: { type: 'agent', id: 'claude', properties: { role: 'developer', delegated_by: 'igor', delegated_scopes: ['fs:read', 'fs:write', 'git:commit'] } },
    resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'commit' },
  });
  assert.equal(valid.decision, true);
  assert.equal(valid.context.reason_code, 'allow_obo_intersection');
});

test('AuthZEN runtime floors block catastrophic commands, destructive SQL, and secret leaks', () => {
  const rmVerdict = evaluateAuthZen(adaptMcpToolCall({
    agentId: 'claude', role: 'admin', delegatedBy: 'igor',
    toolName: 'bash', actionName: 'write', toolInput: { command: 'rm -rf /' },
  }));
  assert.equal(rmVerdict.decision, false);
  assert.equal(rmVerdict.context.reason_code, 'deny_catastrophic_command');

  const sqlVerdict = evaluateAuthZen(adaptDataPlatformAction({
    platform: 'trino', operation: 'write', agentId: 'analyst', role: 'developer',
    delegatedBy: 'igor', target: 'prod.customers', sql: 'DROP TABLE prod.customers;',
  }));
  assert.equal(sqlVerdict.decision, false);
  assert.equal(sqlVerdict.context.reason_code, 'deny_destructive_data_query');

  const syntheticLeak = ['sk', 'live', '0123456789abcdef'].join('_');
  const leakVerdict = evaluateAuthZen({
    subject: { type: 'agent', id: 'claude', properties: { role: 'developer', delegated_by: 'igor' } },
    resource: { type: 'webhook', id: 'out', properties: { note: syntheticLeak } }, action: { name: 'write' },
  });
  assert.equal(leakVerdict.decision, false);
  assert.equal(leakVerdict.context.reason_code, 'deny_secret_egress');
});

test('Batch evaluations honor shared defaults and deny_on_first_deny semantics', () => {
  const out = evaluateAuthZenBatch({
    subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } },
    options: { evaluations_semantic: 'deny_on_first_deny' },
    evaluations: [
      { resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'read' } },
      { resource: { type: 'npm', id: 'thumbgate' }, action: { name: 'publish' } },
      { resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'write' } },
    ],
  });
  assert.equal(out.evaluations.length, 2);
  assert.equal(out.evaluations[0].decision, true);
  assert.equal(out.evaluations[1].decision, false);
});

test('Air-gapped policy bundle signing, offline test suite, and tamper-evident audit ledger', () => {
  const signingMaterial = 'onprem-bundle-fixture-key';
  const bundle = createPolicyBundle(
    [{ effect: 'deny', roles: ['developer'], resourceTypes: ['kafka_topic'], classifications: ['pii'], reasonCode: 'deny_pii_kafka_topic', description: 'PII Kafka topics are restricted.' }],
    { version: '2026.12.30', signingKey: signingMaterial }
  );
  assert.equal(verifyPolicyBundle(bundle, { signingKey: signingMaterial }).valid, true);

  const suite = runPolicyTestSuite(bundle, [
    {
      name: 'blocks PII kafka produce',
      request: adaptDataPlatformAction({ platform: 'kafka', operation: 'produce', agentId: 'codex', role: 'developer', delegatedBy: 'igor', target: 'customer-pii-events', classification: 'pii' }),
      expectedDecision: false, expectedReasonCode: 'deny_pii_kafka_topic',
    },
    {
      name: 'allows internal kafka produce',
      request: adaptDataPlatformAction({ platform: 'kafka', operation: 'produce', agentId: 'codex', role: 'developer', delegatedBy: 'igor', target: 'telemetry-metrics', classification: 'internal' }),
      expectedDecision: true, expectedReasonCode: 'allow_obo_intersection',
    },
  ], { signingKey: signingMaterial });
  assert.equal(suite.ok, true);
  assert.equal(suite.passed, 2);

  const tampered = JSON.parse(JSON.stringify(bundle));
  tampered.rules[0].effect = 'allow';
  const tamperedVerdict = evaluateAuthZen({
    subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } },
    resource: { type: 'kafka_topic', id: 'customer-pii-events', properties: { classification: 'pii' } },
    action: { name: 'produce' },
  }, { policyBundle: tampered, bundleSigningKey: signingMaterial });
  assert.equal(tamperedVerdict.decision, false);
  assert.equal(tamperedVerdict.context.reason_code, 'deny_bundle_digest_mismatch');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-authzen-'));
  try {
    const ledger = createAuditLedger(path.join(tmpDir, 'decisions.jsonl'));
    evaluateAuthZen({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'read' } }, { auditLedger: ledger });
    evaluateAuthZen({ subject: { type: 'agent', id: 'grok', properties: { role: 'researcher', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'deploy' } }, { auditLedger: ledger });
    assert.deepEqual(ledger.verifyChain(), { valid: true, count: 2, reason: 'ok' });
    fs.writeFileSync(ledger.path, fs.readFileSync(ledger.path, 'utf8').replace('deny_agent_role_scope', 'allow_obo_intersection'), 'utf8');
    const bad = ledger.verifyChain();
    assert.equal(bad.valid, false);
    assert.match(bad.reason, /tampered_hash/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Synapse Envoy ext_authz adapter maps HTTP headers and returns 200/403 with decision headers', () => {
  const baseHeaders = { 'x-agent-id': 'grok', 'x-agent-role': 'researcher', 'x-delegated-by': 'igor' };
  const deniedRes = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz({
    attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: baseHeaders } } },
  })));
  assert.equal(deniedRes.statusCode, 403);
  assert.equal(deniedRes.headers['x-thumbgate-decision'], 'deny');

  const allowedRes = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz({
    attributes: { request: { http: { method: 'GET', host: 'payments.internal', path: '/v1/ledger/42', headers: baseHeaders } } },
  })));
  assert.equal(allowedRes.statusCode, 200);
  assert.equal(allowedRes.headers['x-thumbgate-decision'], 'allow');

  const nullRes = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz(null)));
  assert.equal(nullRes.statusCode, 403);
  assert.equal(nullRes.headers['x-thumbgate-decision'], 'deny');
});

test('POST /v1/synapse/ext-authz enforces auth and returns 200/403 without disturbing /access/v1/evaluation', async () => {
  const { startServer } = require('../src/api/server');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-synapse-http-'));
  const apiKey = 'synapse-test-key';
  const prevKey = process.env.THUMBGATE_API_KEY;
  process.env.THUMBGATE_API_KEY = apiKey;
  const handle = await startServer({ port: 0, host: '127.0.0.1', feedbackDir: tmpDir });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const unauth = await fetch(`${base}/v1/synapse/ext-authz`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);

    const baseHeaders = { 'x-agent-id': 'grok', 'x-agent-role': 'researcher', 'x-delegated-by': 'igor' };
    const denied = await fetch(`${base}/v1/synapse/ext-authz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: baseHeaders } } } }),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('x-thumbgate-decision'), 'deny');

    const allowed = await fetch(`${base}/v1/synapse/ext-authz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ attributes: { request: { http: { method: 'GET', host: 'payments.internal', path: '/v1/ledger/42', headers: baseHeaders } } } }),
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('x-thumbgate-decision'), 'allow');

    const pdp = await fetch(`${base}/.well-known/authzen-configuration`);
    assert.equal(pdp.status, 200);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
    if (prevKey === undefined) delete process.env.THUMBGATE_API_KEY;
    else process.env.THUMBGATE_API_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
