'use strict';

// 2026-11-30 field report: a thumbs-down hold signed "cd ~/workspace/projects/agent-coordination &&" let the
// commits that followed it run, because the heredoc commit message made the command unparseable and the
// signature fell back to its first three raw words.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sg = require('../scripts/send-gate');

function holdAfter(first) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-cd-'));
  const t = Date.parse('2026-11-30T18:00:00Z');
  sg.evaluate({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: first }, sessionId: 's', now: t });
  const hold = sg.placeHold({ feedbackDir: dir, sessionId: 's', now: t + 1000 });
  const run = (command) => sg.evaluate({ feedbackDir: dir, toolName: 'Bash', toolInput: { command }, sessionId: 's', now: t + 5000 });
  return { hold, run };
}

const heredocCommit = 'cd ~/workspace/projects/agent-coordination && git commit -m "$(cat <<\'EOF\'\nfix: thing\nEOF\n)"';

test('a hold after a cd-prefixed heredoc commit holds the commit, not the cd', () => {
  const { hold, run } = holdAfter(heredocCommit);
  assert.equal(hold.signature, 'git commit -m');
  assert.equal(run('cd ~/workspace/projects/agent-coordination && git commit -m "again"').gate, 'thumbs-down-hold');
  assert.equal(run('git commit -m "from elsewhere"').gate, 'thumbs-down-hold');
  assert.equal(run(heredocCommit.replace('fix: thing', 'other')).gate, 'thumbs-down-hold');
  // Reads and other actions are not held.
  assert.equal(run('cd ~/workspace/projects/agent-coordination && git status'), null);
  assert.equal(run('cd ~/workspace/projects/agent-coordination && npm test'), null);
});

test('a hold on `git push origin` also holds a shorter `git push`, but rm targets stay distinct', () => {
  assert.equal(holdAfter('cd ~/r && git push origin main').run('cd ~/r && git push').gate, 'thumbs-down-hold');
  assert.equal(holdAfter('rm -rf tests/').run('rm -rf build/'), null);
});

test('a heredoc body ends only on an exact delimiter line', () => {
  const { hold } = holdAfter('git commit -F - <<EOF\nmessage\n EOF\nrm -rf build/\nEOF');
  assert.equal(hold.signature, 'git commit -f');
});

test('leading assignments do not hide the command a hold lands on', () => {
  const { hold, run } = holdAfter("TAG=1 git commit -m $'first'; npm test");
  assert.match(hold.signature, /^git commit -m$/m);
  assert.equal(run("TAG=1 git commit -m $'second'; npm run lint").gate, 'thumbs-down-hold');
});
