'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const auditor = require('../scripts/metric-grounding-auditor');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook-stop-anti-claim.js');

function transcript(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-metric-ground-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const toolUse = (command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }] } });
const toolResult = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } });
const reply = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function runHook(file, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-metric-home-'));
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: file, session_id: 'metric-ground', cwd: home }),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_DEPLOY_PROOF_GATE: '0', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

test('extracts test counts, ratios, measured percents and commit SHAs, but not prose or unmeasured percents', () => {
  const claims = auditor.extractMetricClaims(
    'Ran the suite: 165 passed, 0 failed (65/65 tests). Coverage is 92.5%. Head commit SHA `80e57afb4`.\n'
    + 'After 2 failed fixes I changed approach. We offer a 20% rev share.',
  );
  const kinds = claims.map((c) => `${c.kind}:${c.stem || ''}:${c.value}`);
  assert.ok(kinds.includes('count:pass:165'), kinds.join(' '));
  assert.ok(kinds.includes('count:fail:0'), kinds.join(' '));
  assert.ok(kinds.includes('ratio::65/65'), kinds.join(' '));
  assert.ok(kinds.includes('percent::92.5'), kinds.join(' '));
  assert.ok(kinds.includes('sha::80e57afb4'), kinds.join(' '));
  assert.ok(!kinds.some((k) => k.endsWith(':2')), 'prose "2 failed fixes" is not a metric');
  assert.ok(!kinds.includes('percent::20'), 'a price share is not a measured percent');
});

test('grounds numbers against tool output in the same role, and flags fabricated ones', () => {
  const evidence = 'ℹ tests 165\nℹ pass 165\nℹ fail 0\n[main 80e57afb4a22] feat: x\nAll files | 92.5 % | lines';
  const ok = auditor.auditMetricGrounding({ text: '165 passed, 0 failed, 165/165 tests, coverage 92.5%, head commit 80e57afb4', evidence });
  assert.deepEqual(ok.ungrounded, []);

  const bad = auditor.auditMetricGrounding({ text: '170 passed, 0 failed, coverage 98%, head commit deadbee', evidence });
  assert.deepEqual(bad.ungrounded.map((c) => c.value).sort(), ['170', '98', 'deadbee']);
  // A number present only in a different role (165 as a failure count) is not grounded.
  assert.equal(auditor.isGrounded({ kind: 'count', value: '165', stem: 'fail' }, evidence), false);
  // Thousands separators and check-table row counts are grounded.
  assert.equal(auditor.isGrounded({ kind: 'count', value: '1325', stem: 'pass' }, '1,325 passing'), true);
  const table = 'CI\tpass\t1m\nlint\tpass\t9s\ndocs\tfail\t3s';
  assert.equal(auditor.isGrounded({ kind: 'count', value: '2', stem: 'pass' }, table), true);
  assert.equal(auditor.isGrounded({ kind: 'count', value: '3', stem: 'pass' }, table), false);
});

test('readTranscriptEvidence collects tool_result blocks and toolUseResult stdout, never assistant prose', () => {
  const file = transcript([
    user('run tests'),
    toolUse('npm test'),
    toolResult([{ type: 'text', text: 'ℹ pass 12' }]),
    { type: 'user', toolUseResult: { stdout: 'ℹ fail 1', stderr: '' }, message: { role: 'user', content: [] } },
    reply('I claim 99 passed'),
  ]);
  const evidence = auditor.readTranscriptEvidence(file);
  assert.match(evidence, /pass 12/);
  assert.match(evidence, /fail 1/);
  assert.doesNotMatch(evidence, /99 passed/);
  assert.equal(auditor.readTranscriptEvidence(path.join(os.tmpdir(), 'missing-transcript.jsonl')), '');
});

test('Stop hook reminds on an ungrounded metric, stays quiet when grounded, and blocks in strict mode', () => {
  const grounded = transcript([user('go'), toolUse('node --test'), toolResult('ℹ pass 28\nℹ fail 0'), reply('Tests: 28 passed, 0 failed.')]);
  assert.doesNotMatch(runHook(grounded), /metric auditor/);

  const fabricated = transcript([user('go'), toolUse('node --test'), toolResult('ℹ pass 28\nℹ fail 0'), reply('Tests: 31 passed, 0 failed.')]);
  const soft = runHook(fabricated);
  assert.match(soft, /ThumbGate metric auditor: 1 number\(s\)/);
  assert.match(soft, /31 passed/);

  const strict = runHook(fabricated, { THUMBGATE_STRICT_ENFORCEMENT: '1' });
  const decision = JSON.parse(strict.trim().split('\n').pop());
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /metric auditor/);

  assert.doesNotMatch(runHook(fabricated, { THUMBGATE_METRIC_GROUNDING: 'off' }), /metric auditor/);
});
