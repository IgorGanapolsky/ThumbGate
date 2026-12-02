'use strict';

// Severity-aware blocking (docs/designs/2026-12-02-severity-aware-blocking.md): the declared risk tolerance
// (config/risk-tolerance.json) is the number of thumbs-downs that earns a block. Critical commands block at the
// first, high at the second, everything else at 3 (the repeat rule). Severity is judged on the check's own key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ltc = require('../scripts/lesson-to-check');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-02T12:00:00Z');
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
const iso = (ms) => new Date(ms).toISOString();

function down(id, daysAgo, command, extra = {}) {
  return { id, signal: 'negative', reviewOrigin: 'human', timestamp: iso(NOW - daysAgo * DAY), toolInput: { command }, ...extra };
}

function sandbox(t, rows, envExtra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sev-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl(rows));
  const env = { HOME: home, USERPROFILE: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts'), ...envExtra };
  const run = (opts = {}) => ltc.runLessonToCheck({ env, stores: [feedbackDir], now: NOW, calls: [], audit: [], ...opts });
  const blocks = () => ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block');
  return { home, feedbackDir, env, run, blocks };
}

test('one recorded critical command blocks at once, keyed on its own family', (t) => {
  const { run, blocks, feedbackDir } = sandbox(t, [down('fb1', 1, 'git push --force origin main')]);
  const summary = run();
  assert.equal(summary.severityEnabled, 1);
  const [gate] = blocks();
  assert.ok(gate, 'blocked');
  assert.ok(new RegExp(gate.pattern, 'i').test('git push --force origin feature'));
  assert.ok(!new RegExp(gate.pattern, 'i').test('git push origin main'));
  assert.match(gate.message, /critical mistake .* thumbed it down once in the last 30 days/);
  const check = ltc.loadChecks(feedbackDir).checks[0];
  assert.equal(check.promotedBy, 'severity');
  assert.equal(check.key, 'git push --force origin');
});

test('B2: a dangerous flag past the 4-word key does not block the harmless form', (t) => {
  const { run, blocks } = sandbox(t, [down('fb1', 1, 'git push origin main --force')]);
  run();
  assert.equal(blocks().length, 0, 'git push origin main is not critical');
});

test('high commands keep the repeat rule: twice warns, three times blocks', (t) => {
  const rows = [down('fb1', 3, 'git push origin main'), down('fb2', 1, 'git push origin main')];
  const { run, blocks, feedbackDir } = sandbox(t, rows);
  run();
  assert.equal(blocks().length, 0);
  fs.appendFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([down('fb3', 0.5, 'git push origin main')]));
  run();
  assert.equal(blocks().length, 1);
  assert.equal(ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled').promotedBy, 'repeat');
});

test('B1: a cd-prefixed critical command never blocks the folder', (t) => {
  const { run, blocks, feedbackDir } = sandbox(t, [down('fb1', 1, 'cd /repo && git push --force origin main')]);
  run();
  assert.equal(blocks().length, 0);
  const gates = ltc.gatesFromChecks(feedbackDir);
  assert.ok(gates.length > 0, 'a warning check exists');
  for (const g of gates) assert.ok(g.action !== 'block' || !new RegExp(g.pattern, 'i').test('cd /repo && ls'));
});

test('moderate commands keep the repeat rule of 3, and tags never lower it', (t) => {
  const rows = [down('fb1', 3, 'npm run build --silent', { tags: ['secret'] }), down('fb2', 2, 'npm run build --silent', { tags: ['secret'] })];
  const { run, blocks, feedbackDir } = sandbox(t, rows);
  run();
  assert.equal(blocks().length, 0);
  fs.appendFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([down('fb3', 1, 'npm run build --silent')]));
  run();
  assert.equal(blocks().length, 1);
  assert.equal(ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled').promotedBy, 'repeat');
});

test('M2: a critical command only in lastAction, or extracted from prose, does not earn a severity block', (t) => {
  const rows = [
    { id: 'fb1', signal: 'negative', reviewOrigin: 'human', timestamp: iso(NOW - DAY), lastAction: { tool: 'Bash', command: 'git reset --hard origin/main' } },
  ];
  const { run, blocks } = sandbox(t, rows);
  run();
  assert.equal(blocks().length, 0);
  assert.equal(ltc.directCommand(rows[0]), null);

  const claim = { id: 'fb2', signal: 'negative', reviewOrigin: 'human', timestamp: iso(NOW - DAY), failedCommand: 'git reset --hard origin/main', context: 'you said the tests pass without running them, do not claim that' };
  const c = sandbox(t, [claim]);
  c.run();
  assert.equal(c.blocks().length, 0, 'a thumbs-down about a claim is not about the last command');

  const mixed = sandbox(t, [down('fb3', 1, 'rm -rf build/cache'), { id: 'fb4', signal: 'negative', reviewOrigin: 'human', timestamp: iso(NOW - DAY), lastAction: { tool: 'Bash', command: 'git reset --hard origin/main' } }]);
  mixed.run();
  const enabled = ltc.loadChecks(mixed.feedbackDir).checks.filter((x) => x.status === 'enabled').map((x) => x.key);
  assert.deepEqual(enabled, ['rm -rf build/cache'], 'only the direct one blocks');
});

test('a failedCommand on a thumbs-down that is not about a claim does qualify', (t) => {
  const row = { id: 'fb1', signal: 'negative', reviewOrigin: 'human', timestamp: iso(NOW - DAY), failedCommand: 'git reset --hard origin/main', context: 'you threw away my uncommitted work' };
  const { run, blocks } = sandbox(t, [row]);
  run();
  assert.equal(blocks().length, 1);
});

test('M1: a sibling demoted on the same pattern, or a noisy backtest, stops a severity block', (t) => {
  const { run, blocks, feedbackDir } = sandbox(t, [down('fb2', 1, 'rm -rf dist/assets')]);
  const pattern = ltc.draftPattern('rm -rf dist/assets');
  fs.writeFileSync(path.join(feedbackDir, ltc.FILE), JSON.stringify({ version: 1, checks: [{ id: 'old', feedbackId: 'fb0', key: 'rm -rf dist/assets', pattern, status: 'warn', demotedAt: iso(NOW - 5 * DAY) }] }));
  run();
  assert.equal(blocks().length, 0, 'a demoted sibling is evidence against the pattern');

  const fresh = sandbox(t, [down('fb1', 1, 'rm -rf dist/assets')]);
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: NOW - (i % 20 + 2) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 10; i += 1) calls.push({ at: NOW - (i + 3) * DAY, command: 'rm -rf dist/assets' });
  fresh.run({ calls });
  assert.equal(fresh.blocks().length, 0, 'measured noisy: law 12 wins');
});

test('M3: an acceptance or the switch releases a live severity block without demoting it; an expired one does not', (t) => {
  const { run, blocks, feedbackDir, home, env } = sandbox(t, [down('fb1', 1, 'git push --force origin main')]);
  run();
  assert.equal(blocks().length, 1);

  const userFile = path.join(home, '.thumbgate', 'risk-tolerance.json');
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  fs.writeFileSync(userFile, JSON.stringify({ accepted: [{ class: 'command:git push --force origin', reason: 'old', owner: 'me', expires: iso(NOW - DAY) }] }));
  run();
  assert.equal(blocks().length, 1, 'an expired acceptance changes nothing');

  fs.writeFileSync(userFile, JSON.stringify({ accepted: [{ class: 'command:git push --force origin', reason: 'gh-pages deploy', owner: 'me', expires: iso(NOW + 30 * DAY) }] }));
  const released = run();
  assert.equal(released.released, 1);
  assert.equal(blocks().length, 0);
  const check = ltc.loadChecks(feedbackDir).checks[0];
  assert.equal(check.status, 'warn');
  assert.ok(check.releasedAt && !check.demotedAt, 'released, not demoted');
  assert.deepEqual(ltc.loadFalsePositives(feedbackDir), [], 'no false-positive row');

  fs.rmSync(userFile);
  run();
  assert.equal(blocks().length, 1, 'the acceptance gone, the block comes back');
  ltc.runLessonToCheck({ env: { ...env, THUMBGATE_SEVERITY_BLOCK: '0' }, stores: [feedbackDir], now: NOW, calls: [], audit: [] });
  assert.equal(blocks().length, 0, 'the switch releases it too');
  assert.match(ltc.loadChecks(feedbackDir).checks[0].message, /severity block released/);
});

test('an acceptance removes only the fast path: three thumbs-downs still block under the repeat rule', (t) => {
  const cmd = 'git push --force origin main';
  const { run, blocks, feedbackDir, home } = sandbox(t, [down('fb1', 3, cmd), down('fb2', 2, cmd), down('fb3', 1, cmd)]);
  const userFile = path.join(home, '.thumbgate', 'risk-tolerance.json');
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  fs.writeFileSync(userFile, JSON.stringify({ accepted: [{ class: 'command:git push --force origin', reason: 'gh-pages', owner: 'me', expires: iso(NOW + 30 * DAY) }] }));
  run();
  assert.equal(blocks().length, 1);
  assert.equal(ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled').promotedBy, 'repeat');
});

test('release: false (the capture fast path) never releases', (t) => {
  const { run, blocks } = sandbox(t, [down('fb1', 1, 'git push --force origin main')]);
  run();
  assert.equal(blocks().length, 1);
  run({ now: NOW + 40 * DAY, release: false });
  assert.equal(blocks().length, 1, 'kept');
  run({ now: NOW + 40 * DAY });
  assert.equal(blocks().length, 0, 'a full run releases it once the window has passed');
});

test('M5: only thumbs-downs inside the window count, and 2-word keys never severity-block', (t) => {
  const old = sandbox(t, [down('fb1', 45, 'git reset --hard origin/main')]);
  old.run();
  assert.equal(old.blocks().length, 0, 'a critical thumbs-down 45 days old');

  const bare = sandbox(t, [down('fb1', 1, 'npm publish')]);
  bare.run();
  assert.equal(bare.blocks().length, 0, 'a bare npm publish key would block every publish');
});

test('--force-with-lease is not critical', (t) => {
  const { run, blocks } = sandbox(t, [down('fb1', 1, 'git push --force-with-lease origin main')]);
  run();
  assert.equal(blocks().length, 0);
});

test('overrides do not demote a severity block; a noisy backtest does, and the false-positive row says so', (t) => {
  const { run, blocks, feedbackDir } = sandbox(t, [down('fb1', 1, 'git reset --hard origin/main')]);
  run();
  const check = ltc.loadChecks(feedbackDir).checks[0];
  assert.equal(check.promotedBy, 'severity');
  const audit = [
    { at: NOW + 1000, decision: 'deny', gateId: check.id },
    { at: NOW + 2000, decision: 'override', gateId: check.id },
  ];
  run({ now: NOW + 5000, audit });
  assert.equal(blocks().length, 1, 'the blocked agent cannot end it by overriding');

  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: NOW - (i % 20 + 2) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 10; i += 1) calls.push({ at: NOW - (i + 3) * DAY, command: 'git reset --hard origin/main' });
  run({ now: NOW + 6000, calls });
  assert.equal(blocks().length, 0);
  const [row] = ltc.loadFalsePositives(feedbackDir);
  assert.equal(row && row.promotedBy, 'severity');
});

test('a severity block that reaches 3 thumbs-downs and loses the fast path becomes a repeat block, so overrides count again', (t) => {
  const cmd = 'git push --force origin main';
  const { run, blocks, feedbackDir, home } = sandbox(t, [down('fb1', 3, cmd)]);
  run();
  assert.equal(ltc.loadChecks(feedbackDir).checks[0].promotedBy, 'severity');
  fs.appendFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([down('fb2', 2, cmd), down('fb3', 1, cmd)]));
  const userFile = path.join(home, '.thumbgate', 'risk-tolerance.json');
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  fs.writeFileSync(userFile, JSON.stringify({ accepted: [{ class: 'command:git push --force origin', reason: 'gh-pages', owner: 'me', expires: iso(NOW + 30 * DAY) }] }));
  run();
  const live = ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled');
  assert.equal(live.promotedBy, 'repeat');
  assert.match(live.message, /3 times/);
  const audit = [{ at: NOW + 1000, decision: 'deny', gateId: live.id }, { at: NOW + 2000, decision: 'override', gateId: live.id }];
  run({ now: NOW + 5000, audit });
  assert.equal(blocks().length, 0, 'an ordinary repeat block is demoted by overrides');
});

test('sibling evidence: a recent false-positive row or a sibling with a noisy stored backtest stops a severity block; an old row does not', (t) => {
  const cmd = 'rm -rf build/cache';
  const pattern = ltc.draftPattern(cmd);
  const fp = sandbox(t, [down('fb1', 1, cmd)]);
  fs.writeFileSync(path.join(fp.feedbackDir, ltc.FALSE_POSITIVE_LOG), jsonl([{ at: iso(NOW - 10 * DAY), pattern, promotedBy: 'repeat' }]));
  fp.run();
  assert.equal(fp.blocks().length, 0, 'recent false-positive row');

  const oldFp = sandbox(t, [down('fb1', 1, cmd)]);
  fs.writeFileSync(path.join(oldFp.feedbackDir, ltc.FALSE_POSITIVE_LOG), jsonl([{ at: iso(NOW - 200 * DAY), pattern, promotedBy: 'repeat' }]));
  oldFp.run();
  assert.equal(oldFp.blocks().length, 1, 'a false-positive row older than 90 days is forgotten');

  const noisy = sandbox(t, [down('fb1', 1, cmd)]);
  fs.writeFileSync(path.join(noisy.feedbackDir, ltc.FILE), JSON.stringify({ version: 1, checks: [{ id: 'old', feedbackId: 'fb0', key: cmd, pattern, status: 'warn', backtest: { scanned: 80, matches: 10, caught: 1, falseBlocks: 9, falsePct: 90 } }] }));
  noisy.run();
  assert.equal(noisy.blocks().length, 0, 'a sibling measured noisy');
});

test('a released severity block that a clean backtest earns on its own stays blocking in the same run', (t) => {
  const cmd = 'git reset --hard origin/main';
  const { run, blocks, feedbackDir, env } = sandbox(t, [down('fb1', 1, cmd)]);
  run();
  assert.equal(blocks().length, 1);
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: NOW - (i % 20 + 2) * DAY, command: `git status ${i}` });
  calls.push({ at: NOW - DAY - 60 * 1000, command: cmd });
  ltc.runLessonToCheck({ env: { ...env, THUMBGATE_SEVERITY_BLOCK: '0' }, stores: [feedbackDir], now: NOW, calls, audit: [] });
  assert.equal(blocks().length, 1, 'no gap: the backtest holds it');
  const check = ltc.loadChecks(feedbackDir).checks[0];
  assert.equal(check.promotedBy, 'backtest');
  assert.doesNotMatch(check.message, /released/);
});
