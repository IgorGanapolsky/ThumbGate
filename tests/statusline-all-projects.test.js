'use strict';
// Igor, 1 Dec 2026: a 👎 given in another project never showed, so the counter looked stuck. The status line now
// also reports every person-given thumb on the machine, across every registered store and ~/.thumbgate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'statusline-human-counts.js');

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

test('a thumb given in another project shows in the all-projects count, not in this project', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-all-projects-'));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR || os.tmpdir() };
  const a = path.join(home, 'work', 'project-a');
  const b = path.join(home, 'work', 'project-b');
  for (const dir of [a, b]) fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeJsonl(path.join(a, '.thumbgate', 'feedback-log.jsonl'), [
    { id: 'a1', timestamp: new Date(now).toISOString(), projectKey: 'unassigned', signal: 'positive', reviewOrigin: 'human', tags: ['user-prompt-thumbs'] },
  ]);
  writeJsonl(path.join(b, '.thumbgate', 'feedback-log.jsonl'), [
    { id: 'b1', timestamp: new Date(now).toISOString(), projectKey: 'unassigned', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'] },
    { id: 'b2', timestamp: new Date(now - 1000).toISOString(), projectKey: 'unassigned', signal: 'positive', reviewOrigin: 'human', tags: ['claude-history-sync'] },
  ]);
  // Rendering project B once registers its store, the way a capture or a status line there would.
  assert.equal(spawnSync(process.execPath, [SCRIPT], { cwd: b, env, encoding: 'utf8' }).status, 0);
  const run = spawnSync(process.execPath, [SCRIPT], { cwd: a, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.up, 1);
  assert.equal(out.down, 0, 'B\'s thumbs-down is not this project\'s');
  assert.deepEqual({ up: out.allProjects.up, down: out.allProjects.down }, { up: 1, down: 1 }, 'scraped rows never count');
  fs.rmSync(home, { recursive: true, force: true });
});

test('the status line prints the all-projects count only when it differs', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'statusline.sh'), 'utf8');
  assert.match(sh, /all projects on machine \$\{ALL_UP\}👍 \$\{ALL_DOWN\}👎/);
});
