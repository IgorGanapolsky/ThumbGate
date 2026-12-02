'use strict';

// Lesson drift report (scripts/lesson-drift.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { referencedPaths, findDriftedLessons } = require('../scripts/lesson-drift');

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'live.js'), '');
  return dir;
}

test('finds paths in action, rich context and lesson text, ignoring URLs', () => {
  const paths = referencedPaths({
    lastAction: { file: 'src/a.js' },
    richContext: { filePaths: ['src/b.ts'] },
    content: 'Edit `config/gates/default.json`, not https://docs.invalid/x/y.html or plain words.',
  });
  assert.deepEqual(paths.sort(), ['config/gates/default.json', 'src/a.js', 'src/b.ts']);
});

test('flags a lesson only when every named project file is gone', () => {
  const cwd = project();
  const { checked, drifted } = findDriftedLessons([
    { id: 'gone', content: 'Never hand-edit src/old-router.js' },
    { id: 'mixed', content: 'Keep src/live.js and src/removed.js in sync' },
    { id: 'live', lastAction: { file: 'src/live.js' } },
    { id: 'none', content: 'Run the tests before saying done' },
    { id: 'outside', lastAction: { file: '/somewhere/else/file.js' } },
    { id: 'pruned', pruned: true, content: 'src/also-gone.js' },
  ], { cwd });
  assert.equal(checked, 3);
  assert.deepEqual(drifted.map((d) => d.id), ['gone']);
  assert.deepEqual(drifted[0].missing, ['src/old-router.js']);
});

test('cli: lesson-drift --json prints a report', () => {
  const cwd = project();
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-fb-'));
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${JSON.stringify({ id: 'x1', signal: 'negative', content: 'Do not touch src/deleted.js', timestamp: '2026-12-01T00:00:00Z' })}\n`);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'lesson-drift', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
  assert.ok(Number.isInteger(report.checked));
  assert.ok(Array.isArray(report.drifted));
});
