'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isOfflineMode,
  isOutboundAllowed,
  getAirgapConfig,
} = require('../scripts/airgap-mode');
const {
  buildDiscoveryDocument,
  evaluateAuthzenRequest,
  evaluateAuthzenBatch,
} = require('../adapters/authzen/pdp');

test('airgap-mode blocks external internet URLs when THUMBGATE_OFFLINE=1 while allowing loopback', () => {
  const offlineEnv = { THUMBGATE_OFFLINE: '1' };
  assert.equal(isOfflineMode(offlineEnv), true);
  assert.equal(isOutboundAllowed('https://us.i.posthog.com/capture', offlineEnv), false);
  assert.equal(isOutboundAllowed('https://o4509329568235520.ingest.us.sentry.io/api/1/envelope/', offlineEnv), false);
  assert.equal(isOutboundAllowed('http://127.0.0.1:11434/v1/chat/completions', offlineEnv), true);
  assert.equal(isOutboundAllowed('http://localhost:8787/health', offlineEnv), true);
  assert.equal(isOutboundAllowed('http://192.168.1.50:11434/v1', offlineEnv), false);
  assert.equal(isOutboundAllowed('http://192.168.1.50:11434/v1', { THUMBGATE_OFFLINE: '1', THUMBGATE_OFFLINE_ALLOW_LAN: '1' }), true);

  const cfg = getAirgapConfig(offlineEnv);
  assert.equal(cfg.mode, 'airgap-on-prem');
  assert.equal(cfg.telemetryDisabled, true);
  assert.equal(cfg.sentryDisabled, true);
  assert.equal(cfg.posthogDisabled, true);
});

test('AuthZEN 1.0 discovery document exposes standard OpenID AuthZEN endpoints', () => {
  const doc = buildDiscoveryDocument('https://hub.internal:8787/');
  assert.equal(doc.policy_decision_point, 'https://hub.internal:8787');
  assert.equal(doc.access_evaluation_endpoint, 'https://hub.internal:8787/access/v1/evaluation');
  assert.equal(doc.access_evaluations_endpoint, 'https://hub.internal:8787/access/v1/evaluations');
  assert.equal(doc.authzen_version, '1.0');
});

test('AuthZEN 1.0 single evaluation fails closed on missing fields and denies force-push via gates-engine', () => {
  const invalid = evaluateAuthzenRequest({ subject: { type: 'agent' } });
  assert.equal(invalid.decision, false);
  assert.equal(invalid.context.error, 'invalid_authzen_request');

  const denied = evaluateAuthzenRequest({
    subject: { type: 'agent', id: 'ci-bot' },
    action: { name: 'Bash' },
    resource: { type: 'shell_command', id: 'git push --force origin main' },
    context: { cwd: process.cwd() },
  }, { env: { THUMBGATE_OFFLINE: '1' } });
  assert.equal(denied.decision, false);
  assert.equal(denied.context.offline, true);

  const allowed = evaluateAuthzenRequest({
    subject: { type: 'agent', id: 'ci-bot' },
    action: { name: 'Bash' },
    resource: { type: 'shell_command', id: 'git status' },
    context: { cwd: process.cwd() },
  }, { env: { THUMBGATE_OFFLINE: '1' } });
  assert.equal(allowed.decision, true);
});

test('AuthZEN 1.0 batch evaluation honors deny_on_first_deny and execute_all semantics', () => {
  const stubEval = (payload) => (
    payload.tool_input.command.includes('rm -rf')
      ? { decision: 'deny', gateId: 'destructive-rm', reason: 'blocked' }
      : { decision: 'allow' }
  );

  const shortCircuit = evaluateAuthzenBatch({
    subject: { type: 'agent', id: 'coder-1' },
    action: { name: 'Bash' },
    options: { evaluations_semantic: 'deny_on_first_deny' },
    evaluations: [
      { resource: { type: 'shell_command', id: 'rm -rf /' } },
      { resource: { type: 'shell_command', id: 'git status' } },
    ],
  }, { evaluateFn: stubEval });
  assert.equal(shortCircuit.evaluations.length, 1);
  assert.equal(shortCircuit.evaluations[0].decision, false);

  const full = evaluateAuthzenBatch({
    subject: { type: 'agent', id: 'coder-1' },
    action: { name: 'Bash' },
    options: { evaluations_semantic: 'execute_all' },
    evaluations: [
      { resource: { type: 'shell_command', id: 'rm -rf /' } },
      { resource: { type: 'shell_command', id: 'git status' } },
    ],
  }, { evaluateFn: stubEval });
  assert.equal(full.evaluations.length, 2);
  assert.equal(full.evaluations[0].decision, false);
  assert.equal(full.evaluations[1].decision, true);
});

test('on-prem docker-compose manifest enforces THUMBGATE_OFFLINE=1 and cap_drop ALL', () => {
  const compose = fs.readFileSync(
    path.join(__dirname, '..', 'deploy', 'on-prem', 'docker-compose.yml'),
    'utf8',
  );
  assert.match(compose, /THUMBGATE_OFFLINE:\s*"1"/);
  assert.match(compose, /THUMBGATE_POSTHOG_ENABLED:\s*"0"/);
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/);
});
