'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rp = require('../scripts/recovery-pairs');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recovery-'));
}

const fail = (command, extra = {}) => ({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', session_id: 's1', tool_input: { command }, error: 'Error: exit 1\nnpm ERR! peer dep conflict', ...extra });
const ok = (command, extra = {}) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: 's1', tool_input: { command }, tool_response: { stdout: 'done', stderr: '', interrupted: false }, ...extra });

function transcript(dir, text) {
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'earlier ask' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: text } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'npm ERR!' }] } }),
  ].join('\n'));
  return file;
}

test('failed command then a revised command that works becomes a pair with the person\'s prompt', () => {
  const dir = tmpDir();
  const t = transcript(dir, 'install the deps and run the tests');
  const env = {};
  assert.equal(rp.observe(fail('npm install', { transcript_path: t }), { feedbackDir: dir, now: 1000, env }).recorded, 'failure');
  const r = rp.observe(ok('npm install --legacy-peer-deps 2>&1 | tail -5', { transcript_path: t }), { feedbackDir: dir, now: 61000, env });
  assert.equal(r.recorded, 'pair');
  assert.equal(r.pair.rejected, 'npm install');
  assert.equal(r.pair.chosen, 'npm install --legacy-peer-deps 2>&1 | tail -5');
  assert.equal(r.pair.prompt, 'install the deps and run the tests');
  assert.equal(r.pair.gapSeconds, 60);
  assert.equal(r.pair.sameSubcommand, true);
  assert.match(r.pair.error, /peer dep conflict/);
  const pairs = rp.readPairs(dir);
  assert.equal(pairs.length, 1);
  const { rows } = rp.toDpoRows(pairs);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].metadata.chosenSource, 'environment_recovery');
  assert.equal(rows[0].metadata.edit.added, '--legacy-peer-deps 2>&1 | tail -5');
  assert.equal(rows[0].metadata.edit.removed, '');
});

test('the same command passing later is a retry, not a pair', () => {
  const dir = tmpDir();
  rp.observe(fail('npm test'), { feedbackDir: dir, now: 1000, env: {} });
  assert.equal(rp.observe(ok('npm test 2>&1 | tail -20'), { feedbackDir: dir, now: 2000, env: {} }).recorded, 'retry');
  assert.equal(rp.readPairs(dir).length, 0);
});

test('unrelated successes, probes, other sessions and stale failures never pair', () => {
  const dir = tmpDir();
  rp.observe(fail('git push origin main'), { feedbackDir: dir, now: 1000, env: {} });
  assert.equal(rp.observe(ok('npm run build'), { feedbackDir: dir, now: 2000, env: {} }).recorded, null, 'different program');
  assert.equal(rp.observe(ok('git status'), { feedbackDir: dir, now: 3000, env: {} }).recorded, null, 'different subcommand, few shared words');
  assert.equal(rp.observe(fail('grep -r foo .'), { feedbackDir: dir, now: 3500, env: {} }).recorded, null, 'probe failure ignored');
  assert.equal(rp.observe(ok('git push -u origin main', { session_id: 's2' }), { feedbackDir: dir, now: 4000, env: {} }).recorded, null, 'other session');
  assert.equal(rp.observe(ok('git push -u origin main'), { feedbackDir: dir, now: 1000 + rp.WINDOW_MS + 1, env: {} }).recorded, null, 'stale');
  assert.equal(rp.readPairs(dir).length, 0);
});

test('off switch and unknown outcomes record nothing', () => {
  const dir = tmpDir();
  assert.equal(rp.observe(fail('npm ci'), { feedbackDir: dir, env: { THUMBGATE_RECOVERY_PAIRS: 'off' } }).recorded, null);
  assert.equal(rp.observe({ tool_name: 'Bash', tool_input: { command: 'npm ci' }, tool_response: { interrupted: true } }, { feedbackDir: dir, env: {} }).recorded, null);
  assert.equal(fs.existsSync(rp.paths(dir).pending), false);
});

test('secrets in commands are redacted before they are written', () => {
  const dir = tmpDir();
  const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  rp.observe(fail(`curl -H "Authorization: Bearer ${token}" https://api.example.com/x`), { feedbackDir: dir, now: 1000, env: {} });
  rp.observe(ok(`curl -fsS -H "Authorization: Bearer ${token}" https://api.example.com/x`), { feedbackDir: dir, now: 2000, env: {} });
  const raw = fs.readFileSync(rp.paths(dir).pairs, 'utf8') + fs.readFileSync(rp.paths(dir).pending, 'utf8');
  assert.equal(raw.includes(token), false);
  assert.equal(rp.readPairs(dir).length, 1);
});

test('a pair with no prompt is skipped from DPO with a reason', () => {
  const { rows, skippedByReason } = rp.toDpoRows([{ id: 'x', prompt: '', rejected: 'a', chosen: 'b' }]);
  assert.equal(rows.length, 0);
  assert.deepEqual(skippedByReason, { no_prompt_recorded: 1 });
});

test('summarize counts a fix once per session and lists fixes that recur as lesson candidates', () => {
  const mk = (sessionId, rejectedKey, chosenKey) => ({ sessionId, rejectedKey, chosenKey, error: 'boom', prompt: 'p' });
  const s = rp.summarize([
    mk('a', 'npm install', 'npm install --legacy-peer-deps'),
    mk('a', 'npm install', 'npm install --legacy-peer-deps'),
    mk('b', 'npm install', 'npm install --legacy-peer-deps'),
    mk('c', 'pytest', 'pytest -p no:cacheprovider'),
  ]);
  assert.equal(s.pairs, 4);
  assert.equal(s.sessions, 3);
  assert.equal(s.distinctTransitions, 2);
  assert.equal(s.candidates.length, 1);
  assert.equal(s.candidates[0].sessions, 2);
  assert.match(s.candidates[0].lesson, /`npm install --legacy-peer-deps` worked in 2 sessions/);
  assert.match(rp.formatSummary(s), /lesson candidates/);
});

test('editSpan marks a small edit as a near miss and a rewrite as not', () => {
  assert.deepEqual(rp.editSpan('npm install --force', 'npm ci'), { removed: 'install --force', added: 'ci', editRatio: 0.67, nearMiss: false });
  assert.equal(rp.editSpan('git push origin main', 'git push -u origin main').nearMiss, true);
});

test('a private key cut by the prompt length limit is still redacted', () => {
  const dir = tmpDir();
  const tag = ['PRIVATE', 'KEY'].join(' '); // built at runtime so secret scanners do not flag a fixture
  const pem = `-----BEGIN ${tag}-----\n${'QUJDREVGR0hJSktMTU5PUA'.repeat(120)}\n-----END ${tag}-----`;
  const t = transcript(dir, `use this key ${pem}`);
  rp.observe(fail('npm publish', { transcript_path: t }), { feedbackDir: dir, now: 1000, env: {} });
  const r = rp.observe(ok('npm publish --access public', { transcript_path: t }), { feedbackDir: dir, now: 2000, env: {} });
  assert.equal(r.recorded, 'pair');
  assert.equal(fs.readFileSync(rp.paths(dir).pairs, 'utf8').includes('QUJDREVGR0hJSktMTU5PUA'), false);
});

test('commands longer than the limit are skipped, never truncated into identical pairs', () => {
  const dir = tmpDir();
  const long = `node -e "${'x'.repeat(5000)}"`;
  assert.equal(rp.observe(fail(`${long} a`), { feedbackDir: dir, now: 1000, env: {} }).recorded, null);
  assert.equal(rp.observe(ok(`${long} b`), { feedbackDir: dir, now: 2000, env: {} }).recorded, null);
  const mid = `node -e "${'y'.repeat(600)}"`;
  rp.observe(fail(`${mid} --a`), { feedbackDir: dir, now: 3000, env: {} });
  const r = rp.observe(ok(`${mid} --b`), { feedbackDir: dir, now: 4000, env: {} });
  assert.equal(r.recorded, 'pair');
  assert.notEqual(r.pair.chosen, r.pair.rejected);
  assert.ok(r.pair.chosen.endsWith('--b'));
});
