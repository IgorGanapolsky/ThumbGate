'use strict';

// A 👍 says what it changed (7 Dec 2026): pre-approved (only when the person enabled it) or lesson-only. 9 Dec 2026: never an offer, logged and shown in the recap.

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

function log(dir, entries) {
  fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}
const up = (command, tool = 'Bash') => ({ signal: 'positive', reviewOrigin: 'human', lastAction: { tool, ...(command ? { command } : {}) } });
const explain = (dir) => auto.explainLatestThumbsUp({ feedbackDir: dir, cwd: dir });

test('with faster approvals off, the 👍 neither offers permission nor claims a lesson was stored', () => withDir((dir) => {
  log(dir, [up('git status')]);
  const e = explain(dir);
  assert.equal(e.kind, 'lesson-only');
  assert.match(e.sentence, /never grants permission/);
  assert.doesNotMatch(e.sentence, /auto-approve on|pre-approves it|stored as a lesson/i);
}));

test('with faster approvals on, a 👍 on a safe command pre-approves it next time (same predicate as approvalFor)', () => withDir((dir) => {
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  log(dir, [up('git status')]);
  assert.equal(explain(dir).kind, 'pre-approved');
  assert.ok(auto.approvalFor('Bash', { command: 'git status' }, { feedbackDir: dir, cwd: dir }), 'the live gate agrees');
}));

test('a command that needs more 👍 never offers a count, then pre-approves once enabled with enough, counting a sibling command with the same pattern', () => withDir((dir) => {
  auto.runCli(['on', '--min', '2'], { feedbackDir: dir, log: () => {} });
  log(dir, [up('npm test a')]);
  assert.equal(explain(dir).kind, 'lesson-only');
  assert.doesNotMatch(explain(dir).sentence, /needs 1 more|before it is pre-approved|stored as a lesson/i);
  log(dir, [up('npm test a'), up('npm test b')]);
  const e = explain(dir);
  assert.equal(e.kind, 'pre-approved');
  assert.ok(auto.approvalFor('Bash', { command: 'npm test c' }, { feedbackDir: dir, cwd: dir }));
}));

test('a never-auto action is lesson-only even with the feature on, judged on the real command', () => withDir((dir) => {
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  for (const command of ['rm -rf build', 'git push origin main --force', 'npm publish', 'git status && rm x']) {
    log(dir, [up(command)]);
    const e = explain(dir);
    assert.equal(e.kind, 'lesson-only', command);
    assert.match(e.sentence, /never pre-approved/);
    assert.doesNotMatch(e.sentence, /stored as a lesson/i);
    assert.equal(auto.approvalFor('Bash', { command }, { feedbackDir: dir, cwd: dir }), null, `${command}: the gate agrees`);
  }
}));

test('a 👍 with no recorded action, or not from a person, pre-approves nothing', () => withDir((dir) => {
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  log(dir, [{ signal: 'positive', reviewOrigin: 'human' }]);
  assert.match(explain(dir).sentence, /No action was recorded/);
  log(dir, [{ signal: 'positive', reviewOrigin: 'auto', lastAction: { tool: 'Bash', command: 'git status' } }]);
  assert.match(explain(dir).sentence, /not counted as a person/);
  log(dir, [{ signal: 'negative', lastAction: { tool: 'Bash', command: 'git status' } }]);
  assert.equal(explain(dir), null);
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

test('a 👍 on a reply (ratedTurn) or on a non-shell tool never becomes an approval key, even with the feature on', () => withDir((dir) => {
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  const praised = { ...up('git status'), ratedTurn: { request: 'close the tab', reply: 'Done, tab closed.' } };
  log(dir, [praised, praised]);
  assert.equal(explain(dir).kind, 'lesson-only');
  assert.equal(auto.approvalFor('Bash', { command: 'git status' }, { feedbackDir: dir, cwd: dir }), null);
  const tab = up(undefined, 'mcp__browser__tabs_close');
  log(dir, [tab, tab, tab]);
  assert.equal(auto.approvalFor('mcp__browser__tabs_close', {}, { feedbackDir: dir, cwd: dir }), null);
}));
