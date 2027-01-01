'use strict';

// Field report 28 Dec 2026: one thumbs-down that landed on a plain file move into a scratch folder became a hard-deny
// gate and then the top blocker (971 blocks in a week). A reversible move keeps its warning, a person's one-thumb block
// stays for every other command, and three repeats still block.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const promote = require('../scripts/auto-promote-gates');

const MOVE = 'cd ~/Downloads && mkdir -p _superseded && mv council-notes-v1.md council-notes-v2.md _superseded/';

function thumb(command, id = 'fb1') {
  return {
    id, signal: 'negative', feedback: 'down', reviewOrigin: 'human', actor: 'human', context: 'thumbs down',
    timestamp: new Date().toISOString(), tags: [], lastAction: { tool: 'Bash', command },
  };
}

function gatesFor(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-routine-move-'));
  const log = path.join(dir, 'feedback-log.jsonl');
  fs.writeFileSync(log, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const previous = { dir: process.env.THUMBGATE_FEEDBACK_DIR, home: process.env.HOME };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.HOME = dir;
  try {
    promote.promote(log, {});
    return JSON.parse(fs.readFileSync(path.join(dir, 'auto-promoted-gates.json'), 'utf8')).gates;
  } finally {
    for (const [key, value] of [['THUMBGATE_FEEDBACK_DIR', previous.dir], ['HOME', previous.home]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('one thumb on a plain file move makes a warning, not a hard deny', () => {
  const [gate] = gatesFor([thumb(MOVE)]);
  assert.equal(gate.action, 'warn');
  assert.ok(!gate.hardDeny);
});

test('one thumb on any other command still makes the person\'s hard deny', () => {
  const [gate] = gatesFor([thumb('rm -rf ./build-output')]);
  assert.equal(gate.action, 'block');
  assert.equal(gate.hardDeny, true);
});

test('three thumbs on the same move still block it', () => {
  const [gate] = gatesFor([thumb(MOVE, 'a'), thumb(MOVE, 'b'), thumb(MOVE, 'c')]);
  assert.equal(gate.action, 'block');
  assert.equal(gate.hardDeny, true, 'the repeat threshold keeps the person\'s hard deny, so the block is enforced and not downgraded to a warning');
});

test('only plain moves, copies, folders and cd count as routine', () => {
  const routine = [
    MOVE,
    'mv notes.md archive/',
    'cp -n draft.md ~/Documents/draft.md',
    'mkdir -p /tmp/scratch && cd /tmp/scratch',
    'ls -p',
  ];
  const notRoutine = [
    'mv -f notes.md archive/',
    'mv .env /tmp/saved-env',
    'mv ~/.ssh/id_rsa /tmp/',
    'mv notes.md /etc/hosts',
    'cp config.json ../.claude/settings.json',
    'mv a b; rm b',
    'mv a b & rm c',
    'mv a b || rm c',
    'mv a b | tee out',
    'mv a b > log',
    'mv $(pwd)/a b',
    'cd x && npm publish',
    'cd x && rm -rf y',
    "mv 'a b' c",
    'git mv a b',
    '',
  ];
  for (const command of routine) assert.equal(promote.isRoutineFileOrganizing(command), true, command);
  for (const command of notRoutine) assert.equal(promote.isRoutineFileOrganizing(command), false, command);
});

test('a line break after && does not make a routine move count as a person\'s one-thumb block', () => {
  assert.equal(promote.isRoutineFileOrganizing('mkdir -p archive &&\n  mv notes.md archive/'), true);
  assert.equal(promote.isRoutineFileOrganizing('mkdir -p archive &&\n  rm -rf archive'), false);
  assert.equal(gatesFor([thumb('mkdir -p archive &&\n  mv notes.md archive/')])[0].action, 'warn');
});

test('a one-thumb hard deny already promoted for a routine move goes back to a warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-routine-move-old-'));
  const log = path.join(dir, 'feedback-log.jsonl');
  fs.writeFileSync(log, `${JSON.stringify(thumb(MOVE))}\n`);
  const previous = { dir: process.env.THUMBGATE_FEEDBACK_DIR, home: process.env.HOME };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.HOME = dir;
  try {
    promote.promote(log, {});
    const file = path.join(dir, 'auto-promoted-gates.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.gates[0], { action: 'block', hardDeny: true, humanCount: 1 });
    fs.writeFileSync(file, JSON.stringify(data));
    promote.promote(log, {});
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).gates[0];
    assert.equal(after.action, 'warn');
    assert.notEqual(after.hardDeny, true);
  } finally {
    for (const [key, value] of [['THUMBGATE_FEEDBACK_DIR', previous.dir], ['HOME', previous.home]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('a routine-move gate that already earned the repeat threshold stays blocked after old feedback ages out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-routine-move-earned-'));
  const log = path.join(dir, 'feedback-log.jsonl');
  fs.writeFileSync(log, `${JSON.stringify(thumb(MOVE))}\n`);
  const previous = { dir: process.env.THUMBGATE_FEEDBACK_DIR, home: process.env.HOME };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.HOME = dir;
  try {
    promote.promote(log, {});
    const file = path.join(dir, 'auto-promoted-gates.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.gates[0], { action: 'block', hardDeny: true, humanCount: 3, occurrences: 3 });
    fs.writeFileSync(file, JSON.stringify(data));
    promote.promote(log, {});
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).gates[0];
    assert.equal(after.action, 'block');
    assert.equal(after.hardDeny, true);
  } finally {
    for (const [key, value] of [['THUMBGATE_FEEDBACK_DIR', previous.dir], ['HOME', previous.home]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('a manually force-promoted routine-move block is never downgraded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-routine-move-manual-'));
  const log = path.join(dir, 'feedback-log.jsonl');
  fs.writeFileSync(log, `${JSON.stringify(thumb(MOVE))}\n`);
  const previous = { dir: process.env.THUMBGATE_FEEDBACK_DIR, home: process.env.HOME };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.HOME = dir;
  try {
    promote.promote(log, {});
    const file = path.join(dir, 'auto-promoted-gates.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.gates[0], { action: 'block', hardDeny: true, humanCount: 1, source: 'force-promote', expiresAt: null });
    fs.writeFileSync(file, JSON.stringify(data));
    promote.promote(log, {});
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).gates[0];
    assert.equal(after.action, 'block');
    assert.equal(after.hardDeny, true);
  } finally {
    for (const [key, value] of [['THUMBGATE_FEEDBACK_DIR', previous.dir], ['HOME', previous.home]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('AGENT-5267 T4: benign read-only inspections and safe thumbgate CLI commands never auto-promote into gates', () => {
  for (const cmd of [
    'thumbgate capture --feedback=down --context="x" --what-to-change="y"',
    'thumbgate stats',
    'thumbgate compass',
    'thumbgate lessons',
    'thumbgate doctor',
    'npx thumbgate label --id=abc --verdict=wrong',
    'grep -n "foo" README.md',
    'ls -la ~/.kiro/crew',
  ]) {
    assert.equal(promote.isNeverAutoPromotableCommand(cmd), true, cmd);
    assert.deepEqual(gatesFor([thumb(cmd, 'a'), thumb(cmd, 'b'), thumb(cmd, 'c')]), [], cmd);
  }
  for (const cmd of [
    'thumbgate unblock force-push',
    'thumbgate uninstall --yes',
    'thumbgate doctor --clean',
    'thumbgate doctor --fix',
    'thumbgate stats && rm -rf ./build',
    'rm -rf ./build-output',
  ]) {
    assert.equal(promote.isNeverAutoPromotableCommand(cmd), false, cmd);
  }
  const condEntry = {
    ...thumb('ls -la', 'cond1'),
    context: 'agent retried the denied command without approval',
  };
  const condGates = gatesFor([condEntry]);
  assert.ok(condGates.some((g) => g.condition === 'repeat-after-deny'), 'condition:repeat-after-deny still promotes even when lastAction is a read-only command');
  const [gate] = gatesFor([thumb('rm -rf ./build-output')]);
  assert.equal(gate.action, 'block');
});
