'use strict';

// 9 Dec 2026 (Fujitsu long-context idea: a hook should not touch the whole store on every call). Profiling the
// UserPromptSubmit lesson hook showed readProjectRows rebuilding the per-file attribution (a copy of the account-wide
// id maps) for every row: 5,000 lessons cost about 3.9 s per prompt. It is built once per file now.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readProjectRows } = require('../scripts/project-catalog');
const { resolveLocalProject } = require('../scripts/project-identity');

function writeLessons(dir, count, projectKey) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = 0; i < count; i++) lines.push(JSON.stringify({ id: `m${i}`, projectKey, title: `Lesson ${i}`, content: `check the deploy health before row ${i}`, tags: ['deploy'], timestamp: new Date(1.7e12 + i * 1000).toISOString() }));
  fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${lines.join('\n')}\n`);
}

test('reading a large lesson log is linear, and every row keeps its project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-read-scaling-'));
  try {
    const projectKey = resolveLocalProject(dir).projectKey; // a real key, as the hook resolves it from the cwd
    writeLessons(dir, 6000, projectKey);
    const start = process.hrtime.bigint();
    const rows = readProjectRows(dir, 'memory-log.jsonl', { projectKey });
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(rows.length, 6000);
    assert.ok(rows.every((row) => row.projectKey === projectKey));
    // Per-row attribution took about 5.6 s for 6,000 rows; the linear read takes under 0.2 s. The cap leaves slow CI room.
    assert.ok(ms < 2000, `reading 6,000 lessons took ${Math.round(ms)} ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
