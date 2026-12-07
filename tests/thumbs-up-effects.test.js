'use strict';

// A 👍 says what it changed (7 Dec 2026): offer / counting / pre-approved / lesson-only, logged and shown in the recap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const effects = require('../scripts/thumbs-up-effects');
const auto = require('../scripts/thumbs-up-auto-approve');
const recap = require('../scripts/recap');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-up-effects-'));
  const saved = process.env.THUMBGATE_AUTO_APPROVE;
  delete process.env.THUMBGATE_AUTO_APPROVE;
  try { return fn(dir); } finally {
    if (saved !== undefined) process.env.THUMBGATE_AUTO_APPROVE = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const approval = (signature, count = 1) => ({ toolName: 'Bash', signature, count });

test('with faster approvals off, the 👍 says what to run to make it pre-approve', () => withDir((dir) => {
  const e = effects.explainApproval(approval('git status'), { feedbackDir: dir, cwd: dir });
  assert.equal(e.kind, 'offer');
  assert.equal(e.label, 'git status');
  assert.match(e.sentence, /still ask next time/);
  assert.match(e.sentence, /npx thumbgate auto-approve on/);
}));

test('with faster approvals on, a 👍 on a safe command pre-approves it next time', () => withDir((dir) => {
  assert.equal(auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} }), 0);
  const e = effects.explainApproval(approval('git status'), { feedbackDir: dir, cwd: dir });
  assert.equal(e.kind, 'pre-approved');
  assert.match(e.sentence, /pre-approved next time/);
}));

test('a command that needs more 👍 says how many', () => withDir((dir) => {
  auto.runCli(['on', '--min', '3'], { feedbackDir: dir, log: () => {} });
  const e = effects.explainApproval(approval('git status', 1), { feedbackDir: dir, cwd: dir });
  assert.equal(e.kind, 'counting');
  assert.match(e.sentence, /needs 2 more/);
}));

test('a never-auto action is lesson-only and nothing is loosened, even with the feature on', () => withDir((dir) => {
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  for (const signature of ['rm -rf build', 'git push --force', 'npm publish']) {
    const e = effects.explainApproval(approval(signature), { feedbackDir: dir, cwd: dir });
    assert.equal(e.kind, 'lesson-only', signature);
    assert.match(e.sentence, /never pre-approved/);
  }
}));

test('effects are logged, summarized and printed by `auto-approve effects`', () => withDir((dir) => {
  effects.recordEffect({ feedbackDir: dir, kind: 'released-hold', label: '1 hold(s)', sentence: 'Released 1 held step(s); the agent may continue.' });
  effects.recordEffect({ feedbackDir: dir, kind: 'offer', label: 'git status', sentence: 'x' });
  const rows = effects.readEffects({ feedbackDir: dir });
  assert.deepEqual(effects.summarize(rows), { total: 2, counts: { 'released-hold': 1, offer: 1 } });
  assert.match(effects.formatEffects(rows), /released-hold: Released 1 held step/);
  const out = spawnSync(process.execPath, [CLI, 'auto-approve', 'effects', '--json'], {
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_STATE_DIR: dir }, encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).effects.length, 2);
}));

test('the recap shows what the 👍 changed', () => {
  const base = recap.buildRecap({ report: { blocks: [], totals: { blocks: 0, held: 0, overridden: 0, rerunAllowed: 0, falseBlocks: 0 }, byGate: [], warnings: 0 }, sinceMs: 86400000 });
  base.thumbsUpEffects = { total: 3, counts: { 'released-hold': 1, 'pre-approved': 2 } };
  assert.match(recap.formatRecapMarkdown(base), /What the 👍 changed: released-hold 1, pre-approved 2/);
});
