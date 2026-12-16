'use strict';
// Rules a person writes ahead of time: store, validation, person-only mutation, CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rules = require('../scripts/user-rules');
const { run } = require('../scripts/rules-cli');

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-user-rules-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const KEY = 'github.com-owner-repo';
function person(dir) { return { actor: 'person-cli', feedbackDir: dir, projectKey: KEY }; }

test('validation refuses patterns that are empty, too broad, too slow or unreadable', () => {
  const bad = ['', '   ', '.*', '^', '.', 'x|', '(?:)', '[\\s\\S]*', '(a+)+$', '(x|xx)+y', '(.*)*end', '(', 'ab', '(?m)terraform apply', 'a'.repeat(301), '\\bls\\b', 'git\\s+status'];
  for (const pattern of bad) assert.ok(rules.validatePattern(pattern), `should refuse ${JSON.stringify(pattern).slice(0, 40)}`);
  for (const pattern of ['terraform\\s+apply', 'npm\\s+publish', 'kubectl\\s+delete\\s+ns\\s+prod', '(?:npm|yarn)\\s+publish']) assert.equal(rules.validatePattern(pattern), null, pattern);
});

test('validation limits tools, action and message', () => {
  assert.equal(rules.validate({ pattern: 'terraform apply', toolNames: ['mcp__*'] }).ok, false);
  assert.equal(rules.validate({ pattern: 'terraform apply', toolNames: ['Nope'] }).ok, false);
  assert.equal(rules.validate({ pattern: 'terraform apply', toolNames: ['mcp__gmail__send'] }).ok, true);
  assert.equal(rules.validate({ pattern: 'terraform apply', action: 'ban' }).ok, false);
  assert.equal(rules.validate({ pattern: 'terraform apply', message: 'x'.repeat(301) }).ok, false);
  assert.deepEqual(rules.validate({ pattern: 'terraform apply' }).value.toolNames, ['Bash']);
  assert.equal(rules.validate({ pattern: 'terraform apply' }).value.action, 'warn');
});

test('create, update, disable, enable and remove round trip, with a tombstone and audit rows', (t) => {
  const dir = tmp(t);
  const made = rules.create({ name: 'No terraform apply', pattern: 'terraform\\s+apply', action: 'warn', message: 'ask first' }, person(dir));
  assert.equal(made.ok, true, made.error);
  const id = made.rule.id;
  assert.match(id, /^user-no-terraform-apply/);
  assert.equal(made.rule.projectKey, KEY);
  assert.equal(rules.list({ feedbackDir: dir }).rules.length, 1);

  const edited = rules.update(id, { pattern: 'terraform\\s+destroy', action: 'block' }, person(dir));
  assert.equal(edited.ok, true, edited.error);
  assert.equal(rules.get(id, { feedbackDir: dir }).pattern, 'terraform\\s+destroy');
  assert.equal(rules.get(id, { feedbackDir: dir }).projectKey, KEY, 'projectKey is immutable');

  assert.equal(rules.setDisabled(id, true, person(dir)).ok, true);
  assert.equal(rules.get(id, { feedbackDir: dir }).disabled, true);
  assert.equal(rules.gatesFromRules({ feedbackDir: dir }).gates.length, 0, 'a disabled rule is not loaded');
  assert.equal(rules.setDisabled(id, false, person(dir)).ok, true);
  assert.equal(rules.gatesFromRules({ feedbackDir: dir }).gates.length, 1);

  assert.equal(rules.remove(id, person(dir)).ok, true);
  assert.equal(rules.list({ feedbackDir: dir }).rules.length, 0);
  const tomb = JSON.parse(fs.readFileSync(path.join(dir, 'custom-gates-removed.json'), 'utf8'));
  assert.equal(tomb[0].rule.id, id);
  assert.equal(fs.existsSync(path.join(dir, 'custom-gates.json.lock')), false, 'lock is released');
});

test('a mutator without a person actor is refused and writes nothing', (t) => {
  const dir = tmp(t);
  const refused = rules.create({ pattern: 'terraform apply' }, { feedbackDir: dir, projectKey: KEY });
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, true);
  assert.equal(fs.existsSync(path.join(dir, 'custom-gates.json')), false);
  assert.equal(rules.create({ pattern: 'terraform apply' }, { actor: 'agent', feedbackDir: dir, projectKey: KEY }).ok, false);
});

test('a project with no identity cannot hold a rule, and ids never shadow a built-in gate', (t) => {
  const dir = tmp(t);
  const none = rules.create({ pattern: 'terraform apply' }, { actor: 'person-cli', feedbackDir: dir, projectKey: 'unassigned' });
  assert.equal(none.ok, false);
  assert.match(none.error, /project identity/);
  const made = rules.create({ name: 'force-push', pattern: 'terraform apply' }, person(dir));
  assert.match(made.rule.id, /^user-/);
  assert.notEqual(made.rule.id, 'force-push');
});

test('the 101st rule is refused', (t) => {
  const dir = tmp(t);
  for (let i = 0; i < rules.MAX_RULES; i += 1) assert.equal(rules.create({ name: `r${i}`, pattern: `deploy-target-${i}\\s+now` }, person(dir)).ok, true);
  assert.equal(rules.create({ pattern: 'one more thing' }, person(dir)).ok, false);
});

test('a corrupt store is reported, never silently treated as empty rules', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'custom-gates.json'), '{not json');
  const mine = rules.list({ feedbackDir: dir });
  assert.ok(mine.error);
  assert.equal(rules.create({ pattern: 'terraform apply' }, person(dir)).ok, false, 'does not overwrite a store it cannot read');
  assert.equal(fs.readFileSync(path.join(dir, 'custom-gates.json'), 'utf8'), '{not json');
});

test('windowText keeps the head and tail of a long text', () => {
  const long = 'a'.repeat(rules.MATCH_WINDOW * 3);
  const parts = rules.windowText(long);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].length, rules.MATCH_WINDOW);
  assert.deepEqual(rules.windowText('short'), ['short']);
});

test('preview reports hits from the audit trail and ignores rule-change rows', () => {
  const entries = [
    { toolName: 'Bash', toolInput: { command: 'terraform apply -auto-approve' }, decision: 'allow', timestamp: new Date().toISOString() },
    { toolName: 'Bash', toolInput: { command: 'ls' }, decision: 'allow', timestamp: new Date().toISOString() },
    { toolName: 'thumbgate-rules', toolInput: { command: 'terraform apply' }, decision: 'rule-change', timestamp: new Date().toISOString() },
  ];
  const result = rules.preview({ pattern: 'terraform\\s+apply', entries });
  assert.equal(result.ok, true);
  assert.equal(result.matched, 1);
  assert.equal(result.alreadyAllowed, 1);
  assert.equal(result.approximate, true);
  assert.equal(rules.preview({ pattern: '.*', entries }).ok, false);
});

// ---- CLI ----------------------------------------------------------------------------------------------
function capture() {
  const out = []; const errs = [];
  return { out, errs, log: (m) => out.push(m), err: (m) => errs.push(m) };
}
const TTY = { isTTY: true };
const NO_TTY = { isTTY: false };

test('the CLI refuses a mutation from an agent shell with exit 2 and leaves no rule', async (t) => {
  const dir = tmp(t);
  const cap = capture();
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir };
  delete env.THUMBGATE_RULES_AS_PERSON;
  const code = await run(['add', '--pattern', 'terraform apply'], { cwd: dir, env, stdin: NO_TTY, stdout: { ...NO_TTY, write() {} }, log: cap.log, err: cap.err });
  assert.equal(code, 2);
  assert.match(cap.errs.join('\n'), /only the person/);
  assert.equal(rules.list({ feedbackDir: dir }).rules.length, 0);
});

test('the CLI lists and previews for anyone, and unknown subcommands exit 1', async (t) => {
  const dir = tmp(t);
  rules.create({ name: 'Docker prune', pattern: 'docker\\s+system\\s+prune' }, person(dir));
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir };
  const cap = capture();
  assert.equal(await run(['list', '--json'], { cwd: dir, env, stdin: NO_TTY, log: cap.log, err: cap.err }), 0);
  assert.equal(JSON.parse(cap.out[0]).rules.length, 1);
  const cap2 = capture();
  assert.equal(await run(['preview', '--pattern', 'docker\\s+system\\s+prune'], { cwd: dir, env, stdin: NO_TTY, log: cap2.log, err: cap2.err }), 0);
  assert.match(cap2.out.join('\n'), /Preview: would have matched/);
  const cap3 = capture();
  assert.equal(await run(['bogus'], { cwd: dir, env, stdin: NO_TTY, log: cap3.log, err: cap3.err }), 1);
});

test('the person opt-in lets a scripted shell add a warn rule but a block rule needs a terminal', async (t) => {
  const dir = tmp(t);
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_RULES_AS_PERSON: '1' };
  const cap = capture();
  const key = require('../scripts/project-identity').projectForCapture({ cwd: process.cwd() }, { cwd: process.cwd() }).projectKey;
  if (!key || key === 'unassigned') return; // a checkout with no remote cannot hold a rule
  const code = await run(['add', '--pattern', 'terraform\\s+apply', '--name', 'tf'], { cwd: process.cwd(), env, stdin: NO_TTY, log: cap.log, err: cap.err, stdout: { write() {} } });
  assert.equal(code, 0, cap.errs.join('\n'));
  const cap2 = capture();
  const blocked = await run(['add', '--pattern', 'terraform\\s+destroy', '--action', 'block'], { cwd: process.cwd(), env, stdin: NO_TTY, log: cap2.log, err: cap2.err, stdout: { write() {} } });
  assert.equal(blocked, 1);
  assert.match(cap2.errs.join('\n'), /BLOCK/);
  assert.equal(rules.list({ feedbackDir: dir }).rules.length, 1);
  assert.ok(TTY.isTTY);
});
