'use strict';

// 9 Dec 2026 (Fujitsu long-context idea: a hook should not touch the whole store on every call). Profiling the
// UserPromptSubmit lesson hook showed readProjectRows rebuilding the per-file attribution (a copy of the account-wide
// id maps) for every row: 5,000 lessons cost about 3.9 s per prompt. It is built once per file now.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const projectCatalog = require('../scripts/project-catalog');
const { accountAttribution, readProjectRows } = projectCatalog;
const { searchLessons } = require('../scripts/lesson-search');
const { searchFeedbackLog } = require('../scripts/filesystem-search');
const { projectFromRemote, resolveLocalProject } = require('../scripts/project-identity');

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

test('accountAttribution stays linear with populated id maps and session rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-attr-scaling-'));
  try {
    const project = projectFromRemote('https://github.com/fixture/alpha');
    const now = Date.now();
    fs.writeFileSync(
      path.join(dir, 'telemetry-pings.jsonl'),
      `${Array.from({ length: 10000 }, (_, i) => JSON.stringify({
        id: `ping_${i}`,
        receivedAt: new Date(now - i * 1000).toISOString(),
        timestamp: new Date(now - i * 1000).toISOString(),
        eventType: 'cli_init',
        machineId: 'm1',
        sessionId: `sess-${i % 500}`,
        clientType: 'cli',
      })).join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'feedback-log.jsonl'),
      `${Array.from({ length: 2000 }, (_, i) => JSON.stringify({
        ...project,
        id: `fb_${i}`,
        signal: 'negative',
        context: `err ${i}`,
        tags: ['git'],
        machineId: 'm1',
        sessionId: `sess-${i % 200}`,
        timestamp: new Date(now - i * 1000).toISOString(),
      })).join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'memory-log.jsonl'),
      `${Array.from({ length: 2000 }, (_, i) => JSON.stringify({
        ...project,
        id: `mem_${i}`,
        sourceFeedbackId: `fb_${i}`,
        title: `M ${i}`,
        content: `c ${i}`,
        tags: ['git'],
        machineId: 'm1',
        sessionId: `sess-${i % 200}`,
        timestamp: new Date(now - i * 1000).toISOString(),
      })).join('\n')}\n`,
    );
    const start = process.hrtime.bigint();
    const state = accountAttribution(dir, {});
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(state.feedbackById.size, 2000);
    assert.equal(state.lessonById.size, 2000);
    assert.equal([...state.sessionsByDirectory.values()][0]?.size, 400);
    assert.ok(ms < 1500, `accountAttribution took ${Math.round(ms)} ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchLessons and searchFeedbackLog share one accountAttribution scan', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shared-attr-'));
  try {
    const project = projectFromRemote('https://github.com/fixture/alpha');
    fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), `${JSON.stringify({ ...project, id: 'fb_1', signal: 'negative', context: 'deploy error', tags: ['deploy'], timestamp: new Date().toISOString() })}\n`);
    fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${JSON.stringify({ ...project, id: 'mem_1', sourceFeedbackId: 'fb_1', title: 'deploy error', content: 'check health', tags: ['deploy'], timestamp: new Date().toISOString() })}\n`);
    const spy = t.mock.method(projectCatalog, 'accountAttribution');
    searchLessons('deploy', { feedbackDir: dir, projectKey: project.projectKey, limit: 5 });
    assert.equal(spy.mock.callCount(), 1, 'searchLessons should build accountAttribution once');
    spy.mock.resetCalls();
    searchFeedbackLog('deploy', 5, { feedbackDir: dir, projectKey: project.projectKey, includeMemories: true });
    assert.equal(spy.mock.callCount(), 1, 'searchFeedbackLog should share accountAttribution across feedback and memory reads');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
