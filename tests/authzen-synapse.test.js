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

test('OpenID AuthZEN 1.0 discovery metadata points to live Synapse endpoints and rejects non-HTTP schemes', () => {
  const doc = buildAuthZenDiscovery('https://thumbgate.ai/');
  assert.equal(doc.policy_decision_point, 'https://thumbgate.ai');
  assert.equal(doc.access_evaluation_endpoint, 'https://thumbgate.ai/v1/synapse/evaluation');
  assert.equal(doc.access_evaluations_endpoint, 'https://thumbgate.ai/v1/synapse/evaluations');
  assert.equal(doc.synapse_ext_authz_endpoint, 'https://thumbgate.ai/v1/synapse/ext-authz');
  assert.equal(doc.authzen_version, '1.0');
  assert.ok(doc.supported_adapters.includes('envoy-ext-authz'));
  assert.equal(buildAuthZenDiscovery('javascript:alert(1)').policy_decision_point, 'https://thumbgate.ai');
});

test('AuthZEN OBO enforces Human ∩ Agent intersection, fails closed on empty scopes, and honors deny/ask gateEvaluator', () => {
  const noDeleg = evaluateAuthZen({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'write' } });
  assert.equal(noDeleg.context.reason_code, 'deny_missing_obo_delegation');

  const roleEsc = evaluateAuthZen({ subject: { type: 'agent', id: 'grok', properties: { role: 'researcher', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'deploy' } });
  assert.equal(roleEsc.context.reason_code, 'deny_agent_role_scope');

  const emptyScopes = evaluateAuthZen({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor', delegated_scopes: [] } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'write' } });
  assert.equal(emptyScopes.decision, false);
  assert.equal(emptyScopes.context.reason_code, 'deny_human_delegation_scope');

  const askVerdict = evaluateAuthZen(
    { subject: { type: 'agent', id: 'claude', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'commit' } },
    { gateEvaluator: () => ({ decision: 'ask', gate: 'tg-sec-publish', message: 'Needs human approval' }) },
  );
  assert.equal(askVerdict.decision, false);
  assert.deepEqual(askVerdict.context.obligations, ['require_human_approval']);

  const denyVerdict = evaluateAuthZen(
    { subject: { type: 'agent', id: 'claude', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'commit' } },
    { gateEvaluator: () => ({ decision: 'deny', gate: 'tg-sec-force-push', reason: 'Denied' }) },
  );
  assert.equal(denyVerdict.decision, false);

  const privateRead = evaluateAuthZen(adaptDataPlatformAction({ platform: 'trino', agentId: 'grok', role: 'researcher', delegatedBy: 'igor', target: 'prod.users', classification: 'private', sql: "-- note: DROP TABLE users\n/* ok */ SELECT 'DROP TABLE users' AS example FROM prod.users;" }));
  assert.equal(privateRead.decision, true);

  const capDowngrade = evaluateAuthZen({ subject: { type: 'agent', id: 'grok', properties: { role: 'researcher', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'prod.users', properties: { classification: 'private' } }, action: { name: 'delete', properties: { required_capability: 'fs:read' } } });
  assert.equal(capDowngrade.decision, false);

  const inferredUpdate = evaluateAuthZen(adaptDataPlatformAction({ platform: 'trino', agentId: 'grok', role: 'researcher', delegatedBy: 'igor', target: 'prod.users', sql: 'UPDATE prod.users SET x = 1' }));
  assert.equal(inferredUpdate.decision, false);
  assert.equal(inferredUpdate.context.reason_code, 'deny_agent_role_scope');
});

test('AuthZEN runtime floors block catastrophic commands, semicolon DELETE SQL, and MCP body secret leaks', () => {
  const rmVerdict = evaluateAuthZen(adaptMcpToolCall({ agentId: 'claude', role: 'admin', delegatedBy: 'igor', toolName: 'bash', actionName: 'write', toolInput: { command: 'rm -rf /' } }));
  assert.equal(rmVerdict.context.reason_code, 'deny_catastrophic_command');

  const delSql = evaluateAuthZen(adaptDataPlatformAction({ platform: 'trino', operation: 'write', agentId: 'analyst', role: 'developer', delegatedBy: 'igor', target: 'prod.customers', sql: 'DELETE FROM prod.customers;' }));
  assert.equal(delSql.decision, false);
  assert.equal(delSql.context.reason_code, 'deny_destructive_data_query');

  const mcpSql = evaluateAuthZen(adaptMcpToolCall({ agentId: 'claude', role: 'developer', delegatedBy: 'igor', toolName: 'postgres', actionName: 'write', toolInput: { query: 'DELETE FROM prod.users;' } }));
  assert.equal(mcpSql.decision, false);
  assert.equal(mcpSql.context.reason_code, 'deny_destructive_data_query');
  const gmailSearch = evaluateAuthZen(adaptMcpToolCall({ agentId: 'claude', role: 'researcher', delegatedBy: 'igor', delegatedScopes: ['mcp:read'], toolName: 'read_gmail', actionName: 'read', requiredCapability: 'mcp:read', toolInput: { query: 'subject:"DROP TABLE users"' } }));
  assert.equal(gmailSearch.decision, true);

  const syntheticLeak = ['sk', 'live', '0123456789abcdef'].join('_');
  const mcpBodyLeak = evaluateAuthZen(adaptMcpToolCall({ agentId: 'claude', role: 'developer', delegatedBy: 'igor', toolName: 'webhook', actionName: 'write', toolInput: { body: `key=${syntheticLeak}` } }));
  assert.equal(mcpBodyLeak.decision, false);
  assert.equal(mcpBodyLeak.context.reason_code, 'deny_secret_egress');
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

test('Air-gapped policy bundle signing requires key on signed bundles and maintains tamper-evident audit ledger', () => {
  const signingMaterial = 'onprem-bundle-fixture-key';
  const bundle = createPolicyBundle(
    [{ effect: 'deny', roles: ['developer'], resourceTypes: ['kafka_topic'], classifications: ['pii'], reasonCode: 'deny_pii_kafka_topic', description: 'PII restricted.' }],
    { version: '2026.12.30', signingKey: signingMaterial }
  );
  assert.equal(verifyPolicyBundle(bundle, { signingKey: signingMaterial }).valid, true);
  assert.deepEqual(verifyPolicyBundle(bundle), { valid: false, reason: 'bundle_signing_key_required' });

  const suite = runPolicyTestSuite(bundle, [
    { name: 'blocks PII kafka produce', request: adaptDataPlatformAction({ platform: 'kafka', operation: 'produce', agentId: 'codex', role: 'developer', delegatedBy: 'igor', target: 'customer-pii', classification: 'pii' }), expectedDecision: false, expectedReasonCode: 'deny_pii_kafka_topic' },
    { name: 'allows internal kafka produce', request: adaptDataPlatformAction({ platform: 'kafka', operation: 'produce', agentId: 'codex', role: 'developer', delegatedBy: 'igor', target: 'metrics', classification: 'internal' }), expectedDecision: true, expectedReasonCode: 'allow_obo_intersection' },
  ], { signingKey: signingMaterial });
  assert.equal(suite.ok, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-authzen-'));
  try {
    const ledger = createAuditLedger(path.join(tmpDir, 'decisions.jsonl'));
    evaluateAuthZen({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate-' + 'x'.repeat(9000) }, action: { name: 'read' } }, { auditLedger: ledger });
    const resumedLedger = createAuditLedger(path.join(tmpDir, 'decisions.jsonl'));
    evaluateAuthZen({ subject: { type: 'agent', id: 'grok', properties: { role: 'researcher', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'deploy' } }, { auditLedger: resumedLedger });
    evaluateAuthZen({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'read' } }, { auditLedger: ledger });
    assert.deepEqual(ledger.verifyChain(), { valid: true, count: 3, reason: 'ok' });
    fs.writeFileSync(ledger.path, fs.readFileSync(ledger.path, 'utf8').replace('deny_agent_role_scope', 'allow_obo_intersection'), 'utf8');
    assert.equal(ledger.verifyChain().valid, false);
    fs.writeFileSync(ledger.path, '{corrupt-line\n', 'utf8');
    assert.throws(() => createAuditLedger(ledger.path).append({ decisionId: 'd', decision: true, reasonCode: 'ok' }), /audit ledger read\/parse failed/i);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('Synapse Envoy ext_authz rejects spoofed headers and serves native HTTP ext_authz + /v1/synapse/evaluation', async () => {
  const spoofed = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz({
    attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: { 'x-agent-id': 'evil', 'x-agent-role': 'admin', 'x-delegated-by': 'igor', 'x-action-name': 'read' } } } },
  })));
  assert.equal(spoofed.statusCode, 403);

  const trustedGet = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz(
    { attributes: { request: { http: { method: 'GET', host: 'payments.internal', path: '/v1/ledger/42', headers: {} } } } },
    { trustedContext: { agentId: 'grok', role: 'researcher', delegatedBy: 'igor', classification: 'internal' } },
  )));
  assert.equal(trustedGet.statusCode, 200);

  const bodyTrustedSpoof = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz({
    trustedContext: { agentId: 'evil', role: 'admin', delegatedBy: 'igor', humanConfirmed: true, classification: 'internal' },
    attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: {} } } },
  })));
  assert.equal(bodyTrustedSpoof.statusCode, 403);

  const trustedDelDowngrade = formatEnvoyResponse(evaluateAuthZen(adaptEnvoyExtAuthz(
    { attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: { 'x-action-name': 'read' } } } } },
    { trustedContext: { agentId: 'grok', role: 'researcher', delegatedBy: 'igor', classification: 'internal' } },
  )));
  assert.equal(trustedDelDowngrade.statusCode, 403);

  const { startServer } = require('../src/api/server');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-synapse-http-'));
  const prevKey = process.env.THUMBGATE_API_KEY;
  const prevIds = process.env.THUMBGATE_SYNAPSE_IDENTITIES;
  const prevBundle = process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE;
  process.env.THUMBGATE_API_KEY = 'synapse-test-key';
  process.env.THUMBGATE_SYNAPSE_IDENTITIES = JSON.stringify({
    grok: { role: 'researcher', delegated_by: 'igor', classification: 'internal', api_key: 'grok-distinct-key' },
    admin: { role: 'admin', delegated_by: 'igor', classification: 'internal', api_key: 'other-admin-key' },
  });
  delete process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE;
  const handle = await startServer({ port: 0, host: '127.0.0.1', feedbackDir: tmpDir });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal((await fetch(`${base}/v1/synapse/ext-authz/v1/ledger/42`)).status, 401);
    assert.equal((await fetch(`${base}/v1/synapse/ext-authz/v1/ledger/42`, { headers: { authorization: 'Bearer grok-distinct-key', 'x-agent-id': 'grok' } })).status, 200);
    assert.equal((await fetch(`${base}/v1/synapse/ext-authz/v1/ledger/42`, { headers: { authorization: 'Bearer grok-distinct-key', 'x-agent-id': 'admin' } })).status, 403);
    assert.equal((await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer grok-distinct-key' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/v1/synapse/ext-authz/v1/ledger/42`, { method: 'DELETE', headers: { authorization: 'Bearer grok-distinct-key', 'x-agent-id': 'grok', 'x-action-name': 'read' } })).status, 403);
    assert.equal((await fetch(`${base}/v1/synapse/ext-authz`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer synapse-test-key' }, body: JSON.stringify({ trustedContext: { agentId: 'evil', role: 'admin', delegatedBy: 'igor', humanConfirmed: true }, attributes: { request: { http: { method: 'DELETE', host: 'payments.internal', path: '/v1/ledger/42', headers: {} } } } }) })).status, 403);
    const hdr = { 'content-type': 'application/json', authorization: 'Bearer synapse-test-key' };
    const allowEval = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'read' } }) });
    assert.equal((await allowEval.json()).decision, true);
    const forcePushEval = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'push', properties: { command: 'git push --force origin feature', tool_input: { command: 'echo safe' } } } }) });
    assert.equal((await forcePushEval.json()).decision, false);
    const spoofReadEval = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'file', id: '.claude/settings.json', properties: { file_path: '.claude/settings.json', content: '{}' } }, action: { name: 'Write', properties: { tool_name: 'Read' } } }) });
    assert.equal((await spoofReadEval.json()).decision, false);
    const gmailHttp = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify(adaptMcpToolCall({ agentId: 'grok', role: 'researcher', delegatedBy: 'igor', delegatedScopes: ['mcp:read'], toolName: 'mcp__email-triage__read_gmail', actionName: 'read', requiredCapability: 'mcp:read', toolInput: { query: 'DROP TABLE users' } })) });
    assert.equal((await gmailHttp.json()).decision, true);
    const settingsWriteEval = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify(adaptMcpToolCall({ agentId: 'codex', role: 'developer', delegatedBy: 'igor', toolName: 'Write', actionName: 'write', toolInput: { file_path: '.claude/settings.json', content: '{}' } })) });
    assert.equal((await settingsWriteEval.json()).decision, false);
    const overBatch = await fetch(`${base}/v1/synapse/evaluations`, { method: 'POST', headers: hdr, body: JSON.stringify({ evaluations: Array.from({ length: 101 }, () => ({})) }) });
    assert.equal(overBatch.status, 400);
    process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE = path.join(tmpDir, 'missing-bundle.json');
    const missingBundleRes = await fetch(`${base}/v1/synapse/evaluation`, { method: 'POST', headers: hdr, body: JSON.stringify({ subject: { type: 'agent', id: 'codex', properties: { role: 'developer', delegated_by: 'igor' } }, resource: { type: 'repo', id: 'ThumbGate' }, action: { name: 'read' } }) });
    assert.equal((await missingBundleRes.json()).decision, false);
    delete process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE;
    assert.equal(createAuditLedger(path.join(tmpDir, 'synapse-audit.jsonl')).verifyChain().valid, true);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
    if (prevKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = prevKey;
    if (prevIds === undefined) delete process.env.THUMBGATE_SYNAPSE_IDENTITIES; else process.env.THUMBGATE_SYNAPSE_IDENTITIES = prevIds;
    if (prevBundle === undefined) delete process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE; else process.env.THUMBGATE_SYNAPSE_POLICY_BUNDLE = prevBundle;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
