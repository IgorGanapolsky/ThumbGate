'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionLessonLines } = require('../scripts/session-lessons');

const dirWith = (rows) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-lessons-'));
  fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  return dir;
};

test('session start shows the 3 most recent corrected mistakes, newest first, once each', () => {
  const dir = dirWith([
    { category: 'error', title: 'MISTAKE: Old one', whatToChange: 'never again' },
    { category: 'learning', title: 'SUCCESS: praise is not listed' },
    { category: 'error', title: 'MISTAKE: Pushed to main', whatToChange: 'run npm test first' },
    { category: 'error', title: 'MISTAKE: Pushed to main', whatToChange: 'duplicate' },
    { category: 'error', title: 'MISTAKE: Claimed live unchecked', howToAvoid: 'curl /health' },
    { category: 'error', title: 'MISTAKE: Forgot the changeset' },
  ]);
  const lines = sessionLessonLines(dir);
  assert.equal(lines.length, 4);
  assert.match(lines[1], /Forgot the changeset/);
  assert.match(lines[2], /Claimed live unchecked Do this: curl \/health/);
  assert.match(lines[3], /Pushed to main Do this: duplicate/);
  assert.doesNotMatch(lines.join('\n'), /Old one|praise/);
});

test('no saved mistakes means no lines', () => {
  assert.deepEqual(sessionLessonLines(dirWith([])), []);
  assert.deepEqual(sessionLessonLines('/nonexistent/folder'), []);
});

test('the fix is read from the stored content, and retired or voted-down lessons are not shown', () => {
  const dir = dirWith([
    { category: 'error', title: 'MISTAKE: Retired one', shared: true, demoted: true, content: 'How to avoid: should not appear' },
    { category: 'error', title: 'MISTAKE: Voted down', shared: true, upVotes: 0, downVotes: 2, content: 'How to avoid: should not appear' },
    { category: 'error', shared: true, title: 'MISTAKE: Skipped the changeset', content: 'What went wrong: x\nHow to avoid: add a .changeset file' },
  ]);
  const text = sessionLessonLines(dir, { cwd: dir }).join('\n');
  assert.match(text, /Skipped the changeset Do this: add a \.changeset file/);
  assert.doesNotMatch(text, /Retired one|Voted down|should not appear/);
});

test('a lesson saved for another project is not shown in this one', () => {
  const dir = dirWith([
    { category: 'error', metadata: { project: 'some-other-project' }, title: 'MISTAKE: Other project only', content: 'How to avoid: not here' },
    { category: 'error', shared: true, title: 'MISTAKE: Applies everywhere', content: 'How to avoid: always' },
  ]);
  const text = sessionLessonLines(dir, { cwd: dir }).join('\n');
  assert.match(text, /Applies everywhere/);
  assert.doesNotMatch(text, /Other project only/);
});
