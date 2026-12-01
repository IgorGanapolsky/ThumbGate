'use strict';

// 2026-11-30 field report: a hold on `python3 -` must not be dodged by switching form (-c, heredoc, pipe).
// 1 Dec 2026: and it must not catch unrelated inline scripts, so the code itself is part of the action.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sg = require('../scripts/send-gate');

function holdAfter(first) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-inline-'));
  const t = Date.parse('2026-11-30T20:00:00Z');
  sg.evaluate({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: first }, sessionId: 's', now: t });
  const hold = sg.placeHold({ feedbackDir: dir, sessionId: 's', now: t + 1000 });
  const run = (command) => sg.evaluate({ feedbackDir: dir, toolName: 'Bash', toolInput: { command }, sessionId: 's', now: t + 5000 });
  return { dir, hold, run };
}

const stdinScript = "python3 - <<'PY'\nimport json\nprint(1)\nPY";

// 1 Dec 2026 (Claude's review): the hold is scoped to the script the person disliked. The same code is held in every
// form; different inline code is not.
test('a hold on an inline script holds that script in every form, and only that script', () => {
  const { hold, run } = holdAfter(stdinScript);
  assert.match(hold.signature, /^python <inline-code> #[0-9a-f]{10}$/);
  for (const command of [
    "python3 - <<'PY'\nimport json\nprint(1)\nPY",
    "cd ~/repo && python3 -u - <<'PY'\nimport json\nprint(1)\nPY",
    "python3 -c 'import json\nprint(1)'",
    "python - <<'PY' > out.txt\nimport json\nprint(1)\nPY",
  ]) {
    assert.equal((run(command) || {}).gate, 'thumbs-down-hold', command);
  }
  for (const command of [
    "python3 - <<'PY'\nprint('other body')\nPY",
    "python3 -c 'print(2)'",
    'echo "print(3)" | python3',
  ]) {
    assert.equal(run(command), null, `unrelated inline Python is not held: ${command}`);
  }
});

test('the inline hold leaves scripts, modules, other interpreters and reads alone', () => {
  const { run } = holdAfter(stdinScript);
  assert.equal(run('python3 -m pytest tests/'), null);
  assert.equal(run('python3 scripts/report.py'), null);
  assert.equal(run('node -e "console.log(1)"'), null);
  assert.equal(run('cat README.md'), null);
});

test('node -e and node - holding the same code are one action', () => {
  const { hold, run } = holdAfter("node -e 'console.log(1)'");
  assert.match(hold.signature, /^node <inline-code> #[0-9a-f]{10}$/);
  assert.equal(run("node - <<'JS'\nconsole.log(1)\nJS").gate, 'thumbs-down-hold');
  assert.equal(run("node -e 'console.log(2)'"), null);
  assert.equal(run('node scripts/build.js'), null);
});

test('a hold saved before this change as `python3 -` still holds `python3 -c`', () => {
  const { dir, run } = holdAfter('echo prep > /dev/null');
  const file = fs.readdirSync(dir).find((f) => f.endsWith('.json'));
  const state = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  state.holds = [{ id: 'hold_legacy', createdAt: new Date(Date.parse('2026-11-30T20:00:00Z')).toISOString(), kind: 'action', toolName: 'Bash', signature: 'python3 -' }];
  fs.writeFileSync(path.join(dir, file), JSON.stringify(state));
  assert.equal(run("python3 -c 'print(1)'").gate, 'thumbs-down-hold');
});

test('options before the code are read per interpreter (CodeRabbit review on #5413)', () => {
  const { run } = holdAfter("python3 -c 'print(2)'");
  assert.equal(run("python3 -O -c 'print(2)'").gate, 'thumbs-down-hold');
  assert.equal(run("python3 -Oc 'print(2)'").gate, 'thumbs-down-hold');
  assert.equal(run("python3 -W ignore -c 'print(2)'").gate, 'thumbs-down-hold');
  assert.equal(run('python3 -E scripts/report.py'), null);
  assert.equal(run('python3 -W ignore scripts/report.py'), null);
  const node = holdAfter('node -e "1"');
  assert.equal(node.run('node -r ./setup.js scripts/build.js'), null);
  assert.equal(node.run('node --require=./setup.js -e "1"').gate, 'thumbs-down-hold');
});
