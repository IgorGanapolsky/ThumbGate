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

const withEnv = (name, value, fn) => {
  const before = process.env[name];
  process.env[name] = value;
  try { fn(); } finally {
    if (before === undefined) delete process.env[name]; else process.env[name] = before;
  }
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

test('a mistake buried under 400 newer non-mistake rows is still found', () => {
  const rows = [{ category: 'error', shared: true, title: 'MISTAKE: Buried one', content: 'How to avoid: scan further' }];
  for (let i = 0; i < 400; i++) rows.push({ category: 'learning', title: `SUCCESS: ok ${i}` });
  const dir = dirWith(rows);
  assert.match(sessionLessonLines(dir, { cwd: dir }).join('\n'), /Buried one/);
});

test('a repeated correction ranks by its latest update, not by file position', () => {
  const dir = dirWith([
    { category: 'error', shared: true, title: 'MISTAKE: Older row, corrected again', timestamp: '2026-12-01T00:00:00Z', lastUpdated: '2026-12-25T00:00:00Z' },
    { category: 'error', shared: true, title: 'MISTAKE: Newer row', timestamp: '2026-12-10T00:00:00Z' },
  ]);
  const lines = sessionLessonLines(dir, { cwd: dir, max: 1 });
  assert.match(lines[1], /Older row, corrected again/);
});

test('a lesson with a different project key is not shown', () => {
  const sameName = require('../scripts/project-scope').resolveProjectFromCwd(path.resolve(__dirname, '..'));
  const dir = dirWith([
    { category: 'error', metadata: { project: sameName }, projectKey: 'git:github.com/other/repo', title: 'MISTAKE: Other repo, same name' },
    { category: 'error', metadata: { project: sameName }, title: 'MISTAKE: No key recorded' },
  ]);
  const text = sessionLessonLines(dir, { cwd: path.resolve(__dirname, '..') }).join('\n');
  assert.doesNotMatch(text, /Other repo, same name/);
  assert.match(text, /No key recorded/);
});

test('nothing is injected at session start while a lesson holdout test is running', () => {
  const dir = dirWith([{ category: 'error', shared: true, title: 'MISTAKE: Held out' }]);
  withEnv('THUMBGATE_LESSON_HOLDOUT', '0.1', () => assert.deepEqual(sessionLessonLines(dir, { cwd: dir }), []));
});

test('a command with > in the fix is kept intact, and a global lesson from another repo is kept', () => {
  const dir = dirWith([
    { category: 'error', shared: true, projectKey: 'git:github.com/other/repo', scope: { projectId: 'global' }, title: 'MISTAKE: Global rule', content: 'How to avoid: save with git diff > changes.patch' },
  ]);
  const text = sessionLessonLines(dir, { cwd: path.resolve(__dirname, '..') }).join('\n');
  assert.match(text, /git diff > changes\.patch/);
});

test('nothing is injected at session start while the lesson dose experiment is on', () => {
  const dir = dirWith([{ category: 'error', shared: true, title: 'MISTAKE: Dose arm' }]);
  withEnv('THUMBGATE_LESSON_DOSE', 'on', () => assert.deepEqual(sessionLessonLines(dir, { cwd: dir }), []));
});

test('a feedback folder the owner excluded shows no lessons at session start', () => {
  const dir = dirWith([{ category: 'error', shared: true, title: 'MISTAKE: Excluded work', whatToChange: 'never show' }]);
  assert.match(sessionLessonLines(dir, { cwd: dir }).join('\n'), /Excluded work/);
  withEnv('THUMBGATE_EXCLUDED_STORES', dir, () => assert.deepEqual(sessionLessonLines(dir, { cwd: dir }), []));
});
