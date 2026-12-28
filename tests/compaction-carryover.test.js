'use strict';

// Lessons re-shown after a Claude Code compaction (scripts/compaction-carryover.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const carry = require('../scripts/compaction-carryover');

function writeInjections(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lesson-injections.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

const LESSONS = [
  { id: 'l1', title: 'Run the migration dry-run before applying', content: 'Always run the migration dry-run before applying it to the shared database.', tags: ['db'] },
  { id: 'l2', title: 'Do not edit generated files', content: 'Generated client files get overwritten; change the schema instead.', tags: ['codegen'] },
  { id: 'l3', title: 'Voted down lesson', content: 'This lesson was voted down after it was shown.', upVotes: 0, downVotes: 2 },
];

test('lists this session’s lessons newest first, once each, skipping other sessions and voted-down lessons', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [
    { sessionId: 's1', lessonId: 'l1' },
    { sessionId: 's2', lessonId: 'l2' },
    { sessionId: 's1', lessonId: 'l3' },
    { sessionId: 's1', lessonId: 'l2' },
    { sessionId: 's1', lessonId: 'l1' },
  ]);
  assert.deepEqual(carry.sessionLessonIds(dir, 's1'), ['l1', 'l2', 'l3']);
  const chosen = carry.carryoverLessons({ feedbackDir: dir, sessionId: 's1', rows: LESSONS });
  assert.deepEqual(chosen.map((l) => l.id), ['l1', 'l2']);
  const lines = carry.formatCarryover(chosen);
  assert.match(lines[0], /re-shown because the conversation was compacted/);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^1\. .*dry-run/);
  assert.doesNotMatch(lines.join('\n'), /system-reminder/);
});

test('held-out rows (never shown) are not carried over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [{ sessionId: 's', lessonId: 'l1', heldOut: true }, { sessionId: 's', lessonId: 'l2' }]);
  assert.deepEqual(carry.sessionLessonIds(dir, 's'), ['l2']);
});

test('respects the limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [{ sessionId: 's', lessonId: 'l1' }, { sessionId: 's', lessonId: 'l2' }]);
  assert.equal(carry.carryoverLessons({ feedbackDir: dir, sessionId: 's', rows: LESSONS, limit: 1 }).length, 1);
});

test('only a compact SessionStart with a session id triggers it, and it can be turned off', () => {
  assert.deepEqual(carry.carryoverReminder({ hookInput: null }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'startup', session_id: 'x' } }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'compact' } }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'compact', session_id: 'x' }, env: { THUMBGATE_COMPACT_CARRYOVER: '0' } }), []);
});

test('readHookInput tolerates empty or plain text stdin', () => {
  assert.equal(carry.readHookInput(''), null);
  assert.equal(carry.readHookInput('hello'), null);
  assert.deepEqual(carry.readHookInput('{"source":"compact"}'), { source: 'compact' });
});

test('missing injection log gives nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  assert.deepEqual(carry.sessionLessonIds(dir, 's1'), []);
});

test('end to end: session-start after compaction re-shows the session’s lessons', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-proj-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${LESSONS.map((l) => JSON.stringify({ ...l, signal: 'negative', timestamp: '2026-12-01T00:00:00Z' })).join('\n')}\n`);
  writeInjections(feedbackDir, [{ sessionId: 'sess-9', lessonId: 'l2' }]);
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SELF_IMPROVE: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const run = (input) => spawnSync(process.execPath, [cli, 'session-start'], { cwd: project, env, input, encoding: 'utf8', timeout: 60000 });
  const after = run(JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'sess-9', cwd: project }));
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /re-shown because the conversation was compacted/);
  assert.match(after.stdout, /Generated client files/);
  const fresh = run(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-9', cwd: project }));
  assert.doesNotMatch(fresh.stdout, /re-shown because/);
});

test('SessionStart wires the digest for startup, clear, and compact', () => {
  function checkSources(entries, label, isDigest) {
    assert.ok(Array.isArray(entries), label + ' must declare SessionStart');
    const entry = entries.find((item) => item.hooks.some((hook) => hook.type === 'command' && isDigest(hook)));
    assert.ok(entry, label + ' must run session-start');
    assert.ok(entry.matcher === undefined || typeof entry.matcher === 'string', label + ' matcher must be optional text');
    const matcher = new RegExp(entry.matcher ?? '.*');
    for (const source of ['startup', 'clear', 'compact']) {
      assert.match(source, matcher, label + ' must accept ' + source);
    }
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  checkSources(manifest.hooks.SessionStart, 'plugin', (hook) => hook.command === 'node' && hook.args?.at(-1) === 'session-start');

  // The installer resolves the home shim at module load and checks settings in its cwd.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wire-ss-'));
  try {
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const installer = require.resolve('../scripts/auto-wire-hooks');
    const result = spawnSync(process.execPath, [installer, '--agent=claude-code'], {
      cwd: project,
      env: {
        HOME: home,
        USERPROFILE: home,
        THUMBGATE_NO_AUTO_UPDATE: '1',
        THUMBGATE_UPDATE_CHANNEL: '0', // no runtime download: this checks the wiring
        THUMBGATE_NO_TELEMETRY: '1',
        THUMBGATE_SKILL_SHELL_HOOK: '0',
      },
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(result.status, 0, result.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    checkSources(settings.hooks.SessionStart, 'installer', (hook) => /\s["']?session-start["']?$/.test(hook.command));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('end to end (TG-16): session-start digest re-injects on startup, clear, and compact, and resets budget + dedupe on clear and compact', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-digest-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-digest-proj-'));
  const feedbackDir = path.join(home, 'feedback');
  const dedupeDir = path.join(home, 'dedupe');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${LESSONS.map((l) => JSON.stringify({ ...l, signal: 'negative', timestamp: '2026-12-01T00:00:00Z' })).join('\n')}\n`);
  writeInjections(feedbackDir, [{ sessionId: 'sess-tg16', lessonId: 'l1' }]);
  fs.writeFileSync(
    path.join(project, 'gate-program.md'),
    '# Gate Program\n\n## Patterns to Block (Hard Stop)\n\n1. **Force push to main** — `git push --force` on `main`\n',
  );

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_CONTEXT_DEDUPE_DIR: dedupeDir,
    THUMBGATE_CONTEXT_BUDGET: '24000',
    THUMBGATE_COMPACT_CARRYOVER: '1',
    THUMBGATE_SELF_IMPROVE: '0',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_NO_AUTO_UPDATE: '1',
  };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const contextBudget = require('../scripts/context-budget');
  const sessionDedupe = require('../scripts/session-context-dedupe');

  const runSource = (source) => {
    const res = spawnSync(process.execPath, [cli, 'session-start'], {
      cwd: project,
      env,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'sess-tg16', cwd: project }),
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(res.status, 0, `${source} failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
    return parsed.hookSpecificOutput.additionalContext;
  };

  try {
    // 1. startup emits the digest
    const onStartup = runSource('startup');
    assert.match(onStartup, /<system-reminder>/);
    assert.match(onStartup, /Active ThumbGate hard-block rules:/);
    assert.match(onStartup, /git push --force/);
    assert.doesNotMatch(onStartup, /re-shown because the conversation was compacted/);

    // Seed both context-budget and session-context-dedupe for sess-tg16
    const lessonLine = 'Never force-push to main; open a PR instead and wait for green CI.';
    const staticCtx = '[ThumbGate] Recurring failure patterns:\n  - never force push';
    assert.match(contextBudget.budgetText(lessonLine, { sessionId: 'sess-tg16', env }).text, /force-push/);
    assert.equal(contextBudget.budgetText(lessonLine, { sessionId: 'sess-tg16', env }).text, '');
    assert.equal(sessionDedupe.dedupeSessionContext('sess-tg16', staticCtx, { dir: dedupeDir }), staticCtx);
    assert.equal(sessionDedupe.dedupeSessionContext('sess-tg16', staticCtx, { dir: dedupeDir }), null);

    // 2. clear re-injects the digest AND resets both context-budget and session-context-dedupe
    const onClear = runSource('clear');
    assert.match(onClear, /<system-reminder>/);
    assert.match(onClear, /Active ThumbGate hard-block rules:/);
    assert.match(onClear, /git push --force/);
    assert.doesNotMatch(onClear, /re-shown because the conversation was compacted/);
    assert.match(contextBudget.budgetText(lessonLine, { sessionId: 'sess-tg16', env }).text, /force-push/, 'clear must reset context-budget');
    assert.equal(sessionDedupe.dedupeSessionContext('sess-tg16', staticCtx, { dir: dedupeDir }), staticCtx, 'clear must reset session-context-dedupe');

    // Re-verify dedupe is active again before compact
    assert.equal(contextBudget.budgetText(lessonLine, { sessionId: 'sess-tg16', env }).text, '');
    assert.equal(sessionDedupe.dedupeSessionContext('sess-tg16', staticCtx, { dir: dedupeDir }), null);

    // 3. compact re-injects the digest + prior session lessons AND resets both context-budget and session-context-dedupe
    const onCompact = runSource('compact');
    assert.match(onCompact, /<system-reminder>/);
    assert.match(onCompact, /Active ThumbGate hard-block rules:/);
    assert.match(onCompact, /git push --force/);
    assert.match(onCompact, /re-shown because the conversation was compacted/);
    assert.match(onCompact, /migration dry-run/);
    assert.match(contextBudget.budgetText(lessonLine, { sessionId: 'sess-tg16', env }).text, /force-push/, 'compact must reset context-budget');
    assert.equal(sessionDedupe.dedupeSessionContext('sess-tg16', staticCtx, { dir: dedupeDir }), staticCtx, 'compact must reset session-context-dedupe');
  } finally {
    // The detached `update --check` may still write .thumbgate/update-notice.json here: retry instead of failing with ENOTEMPTY.
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
