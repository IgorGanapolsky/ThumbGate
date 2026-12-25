'use strict';

// Bar 5 of the proof scorecard, as Igor hit it on 1 Dec 2026: one ~/workspace/projects store held thumbs under four
// project keys (an MCP server started in "/", a parent folder, a nested repo, the folder itself) and the status bar
// counted one of them. The bar and feedback_stats must count the same thumbs, every key in the project's own store.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-one-counter-'));
  const project = path.join(home, 'workspace', 'projects');
  const store = path.join(project, '.thumbgate');
  fs.mkdirSync(store, { recursive: true });
  const t0 = Date.parse('2026-12-01T15:25:44Z');
  const at = (s) => new Date(t0 + s * 1000).toISOString();
  const typed = { source: 'claude-user-prompt', key: 'fev_x' };
  fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), jsonl([
    // A typed 👎 from a session cd'd into a nested repo: stamped with that repo's key.
    { id: 'd1', signal: 'negative', reviewOrigin: 'human', projectKey: `repo_${'a'.repeat(64)}`, context: 'thumbs down', sourceEvent: typed, timestamp: at(0) },
    // The agent's own capture of that same thumb ten seconds later: the same thumb, not a second one.
    { id: 'd1b', signal: 'negative', reviewOrigin: 'automated', actionType: 'store-mistake', projectKey: `local_${'b'.repeat(64)}`, scope: { sessionId: 'session_1' }, context: 'I handed Igor a decision', timestamp: at(10) },
    // A typed 👍 whose context distillation rewrote, stamped with the parent folder's key.
    { id: 'u1', signal: 'positive', reviewOrigin: 'human', projectKey: `local_${'c'.repeat(64)}`, context: 'History-aware distillation found a successful pattern in recent chat', sourceEvent: typed, timestamp: at(8000) },
    { id: 'u1b', signal: 'positive', reviewOrigin: 'automated', actionType: 'store-learning', projectKey: `local_${'c'.repeat(64)}`, scope: { sessionId: 'session_2' }, context: 'Igor thumbs-up on the Pax assessment', timestamp: at(8017) },
    // A thumbs-up given through MCP from an MCP server started in "/" ("Local project").
    { id: 'u2', signal: 'positive', reviewOrigin: 'human', projectKey: `local_${'d'.repeat(64)}`, projectName: 'Local project', context: 'thumbs up: the honest Pax answer', timestamp: at(9000) },
  ]));
  return { home, project, store };
}

function run(args, f, feedbackDir = f.store) {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, THUMBGATE_PROJECT_DIR: f.project, THUMBGATE_FEEDBACK_DIR: feedbackDir, CLAUDE_PROJECT_DIR: f.project };
  const out = spawnSync(process.execPath, args, { cwd: f.project, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

test('the bar counts every key in the project store, once per thumb, and feedback_stats says the same', () => {
  const f = fixture();
  try {
    const bar = JSON.parse(run([path.join(ROOT, 'scripts', 'statusline-human-counts.js')], f));
    assert.deepEqual([bar.up, bar.down], [2, 1], JSON.stringify(bar));

    const stats = JSON.parse(run(['-e', `
      const { callTool } = require(${JSON.stringify(path.join(ROOT, 'adapters', 'mcp', 'server-stdio.js'))});
      callTool('feedback_stats', {}).then((r) => {
        const text = r.content.map((c) => c.text || '').join('');
        process.stdout.write(text.slice(text.indexOf('{')));
      }).catch((e) => { console.error(e); process.exit(1); });
    `], f));
    assert.deepEqual([stats.totalPositive, stats.totalNegative], [bar.up, bar.down], 'feedback_stats and the bar disagree');
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test('a capture with no explicit cwd is keyed to the project whose store it lands in, not the process cwd', () => {
  const f = fixture();
  try {
    const out = run(['-e', `
      const id = require(${JSON.stringify(path.join(ROOT, 'scripts', 'project-identity.js'))});
      process.chdir('/');
      const a = id.projectForCapture({}).projectKey;
      const b = id.resolveLocalProject(process.env.THUMBGATE_PROJECT_DIR).projectKey;
      process.stdout.write(JSON.stringify({ a, b }));
    `], f);
    const { a, b } = JSON.parse(out);
    assert.equal(a, b);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test('feedback_stats inside a hosted tenant scope reads only the tenant store', () => {
  const f = fixture();
  try {
    const tenantDir = path.join(f.home, 'tenant');
    fs.mkdirSync(tenantDir, { recursive: true });
    const out = run(['-e', `
      const { withDataScope } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'feedback-scope.js'))});
      const { callTool } = require(${JSON.stringify(path.join(ROOT, 'adapters', 'mcp', 'server-stdio.js'))});
      withDataScope({ kind: 'tenant', tenantId: 't1', feedbackDir: ${JSON.stringify(tenantDir)} }, () => callTool('feedback_stats', {}))
        .then((r) => { const text = r.content.map((c) => c.text || '').join(''); process.stdout.write(text.slice(text.indexOf('{'))); })
        .catch((e) => { console.error(e); process.exit(1); });
    `], f, tenantDir);
    const stats = JSON.parse(out);
    assert.equal(stats.allProjects, null);
    assert.deepEqual([stats.totalPositive || 0, stats.totalNegative || 0], [0, 0], 'a tenant must not see the project store');
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test('a thumb captured through a hosted connector counts for that account and carries a connector-relayed tag', () => {
  const f = fixture();
  try {
    const tenantDir = path.join(f.home, 'tenant-capture');
    fs.mkdirSync(tenantDir, { recursive: true });
    const out = run(['-e', `
      const { withDataScope } = require(${JSON.stringify(path.join(ROOT, 'scripts', 'feedback-scope.js'))});
      const { callTool } = require(${JSON.stringify(path.join(ROOT, 'adapters', 'mcp', 'server-stdio.js'))});
      const parse = (r) => { const t = r.content.map((c) => c.text || '').join(''); return JSON.parse(t.slice(t.indexOf('{'))); };
      withDataScope({ kind: 'tenant', tenantId: 't2', feedbackDir: ${JSON.stringify(tenantDir)} }, async () => {
        await callTool('capture_feedback', { signal: 'up', context: 'connector thumb', whatWorked: 'the fix landed', givenByPerson: true });
        await callTool('capture_feedback', { signal: 'up', context: 'agent own note', whatWorked: 'agent says it went well' });
        return parse(await callTool('feedback_stats', {}));
      }).then((s) => process.stdout.write(JSON.stringify(s)))
        .catch((e) => { console.error(e); process.exit(1); });
    `], f, tenantDir);
    const stats = JSON.parse(out);
    assert.equal(stats.totalPositive, 1, 'the person\'s thumb is counted, the agent\'s own capture is not');
    assert.equal(stats.excludedTotal, 1);
    const log = fs.readdirSync(tenantDir, { recursive: true }).filter((n) => String(n).endsWith('feedback-log.jsonl'));
    const rows = fs.readFileSync(path.join(tenantDir, log[0]), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(rows[0].tags.includes('connector-relayed'));
    assert.equal(rows[0].actor, 'relayed', 'its own source, not the person\'s direct label');
    assert.equal(stats.origin.relayed, 1);
    assert.match(stats.relayedLine, /1 thumbs: 0 direct, 1 passed on by Claude/);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});
