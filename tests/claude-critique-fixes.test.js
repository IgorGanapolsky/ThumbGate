'use strict';

// Claude field critique, 1 Dec 2026: (2) self-protect blocked turning on a new check, though adding a check is
// stricter; (4) the secret guard blocked reading .env.example and redacted prose that held no secret.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-critique-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;

const engine = require('../scripts/gates-engine');
const { redactSecrets } = require('../scripts/secret-redaction');
const { scanText } = require('../scripts/secret-scanner');

const gatesDir = path.join(tmp, 'repo', 'config', 'gates');
fs.mkdirSync(gatesDir, { recursive: true });
const gateFile = path.join(gatesDir, 'team.json');
const existing = { id: 'no-curl-pipe', toolNames: ['Bash'], pattern: 'curl[^|]*\\|\\s*sh', action: 'block', message: 'no curl | sh' };
const original = JSON.stringify({ version: 1, gates: [existing] }, null, 2);
fs.writeFileSync(gateFile, original);
const added = { id: 'pr-diagram-check', toolNames: ['Bash'], pattern: 'gh\\s+pr\\s+create', action: 'warn', message: 'Add a diagram to the PR body.' };

function selfProtect(toolName, toolInput) {
  return engine.evaluateSelfProtectHardFloor({ tool_name: toolName, tool_input: toolInput });
}
const withGates = (gates, extra = {}) => JSON.stringify({ version: 1, ...extra, gates }, null, 2);

test('self-protect lets an edit through that only appends a new check', () => {
  assert.equal(engine.gateConfigEditOnlyAddsChecks('Write', { file_path: gateFile, content: withGates([existing, added]) }), true);
  assert.equal(selfProtect('Write', { file_path: gateFile, content: withGates([existing, added]) }), null);
  assert.equal(selfProtect('Write', { file_path: path.join(gatesDir, 'new-pack.json'), content: withGates([added]) }), null);
  assert.equal(selfProtect('Write', { file_path: gateFile, content: withGates([existing, { ...added, action: 'block' }]) }), null);
});

test('self-protect still blocks edits that remove, change or loosen a check', () => {
  const denied = [
    withGates([]), // removed
    withGates([{ ...existing, action: 'warn' }, added]), // existing gate weakened
    withGates([added, existing]), // new gate put in front of an existing one
    withGates([existing, { ...added, action: 'log' }]), // not a check
    withGates([existing, { ...added, allowPaths: ['**'] }]), // exempting key
    withGates([existing, { ...added, id: 'no-curl-pipe' }]), // reuses an id
    withGates([existing, { ...added, id: 'force-push' }]), // shadows a hard block by id
    withGates([existing, added], { enforcement: 'off' }), // other settings changed
  ];
  for (const content of denied) {
    const result = selfProtect('Write', { file_path: gateFile, content });
    assert.equal(result && result.decision, 'deny', content);
  }
  assert.equal(fs.readFileSync(gateFile, 'utf8'), original);
});

test('default hard blocks are evaluated before every other gate', () => {
  const gates = engine.loadGatesConfig().gates;
  const firstOther = gates.findIndex((g) => !['force-push', 'protected-branch-push', 'rm-rf-home-or-root'].includes(g.id) && !/^(?:git-reset-hard|git-clean-force|db-drop-table-production|cloud-bulk-delete|terraform-destroy|kubectl-bulk-delete|docker-system-prune-all|find-delete-broad|secret-exfiltration|canary-file|self-protect-|shared-tree-force-default-branch)/.test(g.id));
  for (const id of ['force-push', 'protected-branch-push', 'rm-rf-home-or-root']) {
    const at = gates.findIndex((g) => g.id === id);
    assert.ok(at >= 0 && at < firstOther, `${id} at ${at}, first ordinary gate at ${firstOther}`);
  }
});

test('reading example env files is allowed; real ones are still guarded', async () => {
  const decide = async (toolName, toolInput) => {
    const out = JSON.parse(await engine.runAsync({ tool_name: toolName, tool_input: toolInput, session_id: `crit-${Math.random()}` }) || '{}');
    return (out.hookSpecificOutput || {}).permissionDecision || 'allow';
  };
  const repoExample = path.join(__dirname, '..', '.env.example');
  for (const [toolName, toolInput] of [
    ['Read', { file_path: repoExample }],
    ['Read', { file_path: '/srv/app/.env.sample' }],
    ['Read', { file_path: '/srv/app/.env.template' }],
    ['Bash', { command: `cat ${repoExample}` }],
  ]) {
    assert.notEqual(await decide(toolName, toolInput), 'deny', JSON.stringify(toolInput));
  }
  assert.equal(await decide('Read', { file_path: '/srv/app/.env' }), 'deny');
  assert.equal(await decide('Read', { file_path: '/srv/app/.env.production' }), 'deny');
});

test('prose is not redacted as a secret; real tokens still are', () => {
  for (const prose of [
    'i did: the token verification-required step and the bearer authentication-flow',
    '# GH_PAT=github_pat_for_your_fine_grained_token_here',
  ]) {
    assert.equal(redactSecrets(prose), prose);
  }
  const bearer = 'Authorization: Bearer abc123def456ghi789jkl';
  assert.notEqual(redactSecrets(bearer), bearer);
  const pat = `github_pat_${'A1b2C3d4E5'.repeat(3)}`;
  assert.notEqual(redactSecrets(pat), pat);
  assert.equal(scanText('# GH_PAT=github_pat_for_your_fine_grained_token_here').detected, false);
  assert.equal(scanText(pat).detected, true);
});

test('review fix: an explicit Authorization header is redacted even without digits', () => {
  for (const header of [`Authorization: Bearer ${'a'.repeat(24)}`, `authorization: token ${'b'.repeat(20)}`, `-H "Authorization: Basic ${'c'.repeat(12)}"`]) {
    const out = redactSecrets(header);
    assert.ok(out.includes('[REDACTED:bearer_token]'), out);
  }
});

test('review fix: a warn-only check listed first cannot hide a later block in strict mode', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'mask-'));
  const primary = path.join(dir, 'primary.json');
  const harness = path.join(dir, 'harness.json');
  fs.writeFileSync(primary, JSON.stringify({ version: 1, gates: [{ id: 'note-deploy', toolNames: ['Bash'], pattern: 'ship-it-now', action: 'warn', message: 'heads up' }] }));
  fs.writeFileSync(harness, JSON.stringify({ version: 1, gates: [{ id: 'harness-no-ship', toolNames: ['Bash'], pattern: 'ship-it-now', action: 'block', message: 'harness says no' }] }));
  const prev = { strict: process.env.THUMBGATE_STRICT_ENFORCEMENT, harness: process.env.THUMBGATE_HARNESS_CONFIG };
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  process.env.THUMBGATE_HARNESS_CONFIG = harness;
  try {
    const result = engine.evaluateGates('Bash', { command: 'ship-it-now' }, primary);
    assert.equal(result && result.decision, 'deny', JSON.stringify(result));
    assert.equal(result.gate, 'harness-no-ship');
  } finally {
    if (prev.strict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT; else process.env.THUMBGATE_STRICT_ENFORCEMENT = prev.strict;
    if (prev.harness === undefined) delete process.env.THUMBGATE_HARNESS_CONFIG; else process.env.THUMBGATE_HARNESS_CONFIG = prev.harness;
  }
});
