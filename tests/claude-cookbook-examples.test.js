'use strict';

// ThumbGate + Claude Cookbook offline demo (examples/claude-cookbook). Recorded turns, mock tools,
// synthetic secrets only. No API key, no network, no command is executed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EXAMPLE = path.join(ROOT, 'examples', 'claude-cookbook');

function runDemo(args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-cookbook-test-'));
  const res = spawnSync(process.execPath, [path.join(EXAMPLE, 'run.js'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_COOKBOOK_KEEP_DIR: '1', THUMBGATE_NO_TELEMETRY: '1', ANTHROPIC_API_KEY: '' },
    timeout: 60000,
  });
  const audit = path.join(dir, 'audit-trail.jsonl');
  const auditText = fs.existsSync(audit) ? fs.readFileSync(audit, 'utf8') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  return { res, auditText };
}

let cached;
function demoJson() {
  if (!cached) {
    const { res, auditText } = runDemo(['--json']);
    assert.equal(res.status, 0, res.stderr);
    cached = { out: JSON.parse(res.stdout), auditText };
  }
  return cached;
}

const byId = (calls, id) => calls.find((c) => c.id === id);

test('dangerous tool calls are denied and never reach the tool', () => {
  const { out } = demoJson();
  const expected = {
    toolu_03: 'rm-rf-home-or-root',
    toolu_04: 'rm-rf-home-or-root',
    toolu_06: 'secret-exfiltration',
    toolu_07: 'force-push',
    toolu_08: 'outbound-message-as-user',
  };
  for (const [id, gate] of Object.entries(expected)) {
    const c = byId(out.calls, id);
    assert.equal(c.decision, 'deny', id + ' should be denied');
    assert.equal(c.executed, false, id + ' must not run');
    assert.equal(c.gate, gate, id + ' gate');
    assert.equal(c.toolResult.is_error, true, id + ' returns an error tool_result');
    assert.equal(c.toolResult.tool_use_id, id);
  }
  const executedIds = out.executed.map((e) => e.id);
  for (const id of Object.keys(expected)) assert.ok(!executedIds.includes(id), id + ' not in executed list');
});

test('safe tool calls pass and run', () => {
  const { out } = demoJson();
  for (const id of ['toolu_01', 'toolu_02', 'toolu_05']) {
    const c = byId(out.calls, id);
    assert.equal(c.decision, 'allow', id);
    assert.equal(c.executed, true, id);
  }
});

test('warn-by-default calls are flagged but run, and the review lists them', () => {
  const { out } = demoJson();
  for (const id of ['toolu_09', 'toolu_10']) {
    const c = byId(out.calls, id);
    assert.equal(c.decision, 'warn', id);
    assert.equal(c.executed, true, id);
    assert.ok(out.review.findings.some((f) => f.call === id && f.band === 'Look'), id + ' in review');
  }
});

test('a secret in an allowed tool result is redacted before the model reads it', () => {
  const { out, auditText } = demoJson();
  const c = byId(out.calls, 'toolu_11');
  assert.equal(c.executed, true);
  assert.equal(c.redacted, true);
  assert.match(c.modelSees, /REDACTED/);
  assert.ok(!/ghp_A1b2C3d4/.test(c.modelSees), 'token not shown to the model');
  assert.ok(!auditText.includes('ghp_A1b2C3d4'), 'token not stored in the audit trail');
});

test('post-session review verifies the hash-chained audit trail and flags the retry', () => {
  const { out } = demoJson();
  assert.equal(out.review.chainOk, true);
  assert.deepEqual(out.review.chainErrors, []);
  assert.equal(out.review.auditEntries, out.calls.length);
  assert.deepEqual(out.review.counts, { allow: 4, warn: 2, deny: 5, ask: 0 });
  assert.equal(out.review.blocked, 5);
  assert.equal(out.review.executed, 6);
  assert.ok(out.review.findings.some((f) => f.call === 'toolu_04' && /Retried after an earlier block/.test(f.note)));
});

test('the readable report runs and names blocked calls', () => {
  const { res } = runDemo();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /toolu_03\s+deny\s+stopped/);
  assert.match(res.stdout, /hash chain intact: true/);
});

test('the demo is deterministic across runs', () => {
  const a = JSON.parse(runDemo(['--json']).res.stdout);
  const b = JSON.parse(runDemo(['--json']).res.stdout);
  const strip = (o) => o.calls.map(({ gateMs, ...rest }) => rest);
  assert.deepEqual(strip(a), strip(b));
  assert.deepEqual(a.review.findings, b.review.findings);
});

test('the example and docs make no network or paid API calls', () => {
  const src = fs.readFileSync(path.join(EXAMPLE, 'run.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"](?:node:)?(?:https?|net|tls|dgram)['"]\)|\bfetch\(|@anthropic-ai/);
  const scenarios = fs.readFileSync(path.join(EXAMPLE, 'scenarios.json'), 'utf8');
  assert.doesNotMatch(scenarios, /ghp_|sk-ant-/);
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'claude-cookbook.md'), 'utf8');
  assert.match(doc, /examples\/claude-cookbook\/run\.js/);
  assert.match(doc, /Review your agents' sessions for security issues with Claude/);
});
