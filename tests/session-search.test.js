'use strict';

// Past-session search over Claude Code transcripts (scripts/session-search.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { projectDirName, searchSessions } = require('../scripts/session-search');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sessions-'));
  const cwd = path.join(root, 'work', 'app');
  fs.mkdirSync(cwd, { recursive: true });
  const transcripts = path.join(root, 'transcripts');
  const dir = path.join(transcripts, projectDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const line = (type, content, extra = {}) => JSON.stringify({ type, timestamp: '2026-12-01T10:00:00Z', message: { content }, ...extra });
  fs.writeFileSync(path.join(dir, 'sess-1.jsonl'), [
    line('user', 'Please run the database migration for billing'),
    line('assistant', [{ type: 'text', text: 'Running the migration now.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm run migrate -- --token=sk-live-abcdefghijklmnopqrstuvwx' } }]),
    line('user', '<system-reminder>migration injected text</system-reminder>'),
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'sess-2.jsonl'), line('user', 'fix the css on the landing page'));
  const other = path.join(transcripts, 'some-other-project');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'sess-3.jsonl'), line('user', 'migration in another project'));
  const feedbackDir = path.join(root, 'feedback');
  fs.mkdirSync(feedbackDir);
  fs.writeFileSync(path.join(feedbackDir, 'lesson-injections.jsonl'), `${JSON.stringify({ sessionId: 'sess-1', lessonId: 'L1' })}\n`);
  return { root, cwd, transcripts, feedbackDir };
}

test('finds this project’s matching sessions, with redacted snippets and the lessons each was shown', () => {
  const { cwd, transcripts, feedbackDir } = setup();
  const env = { THUMBGATE_TRANSCRIPTS_DIR: transcripts };
  const res = searchSessions({ query: 'migration', cwd, env, feedbackDir, rows: [{ id: 'L1', title: 'Dry-run migrations first' }] });
  assert.equal(res.sessions.length, 1);
  const [s] = res.sessions;
  assert.equal(s.sessionId, 'sess-1');
  assert.equal(s.matches, 2, 'the injected system-reminder text is not counted');
  assert.deepEqual(s.lessonsShown, [{ id: 'L1', title: 'Dry-run migrations first' }]);
  assert.ok(s.snippets.some((sn) => sn.role === 'user'));
  const migrate = searchSessions({ query: 'migrate token', cwd, env });
  assert.equal(migrate.sessions[0].snippets[0].role, 'ran Bash');
  assert.doesNotMatch(JSON.stringify(migrate), /sk-live-abcdefghijklmnop/);
});

test('a secret just before the match is redacted even when the snippet crops its prefix', () => {
  const { cwd, transcripts } = setup();
  const dir = path.join(transcripts, projectDirName(cwd));
  const pad = 'x'.repeat(30);
  fs.writeFileSync(path.join(dir, 'sess-4.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-12-01T11:00:00Z', message: { content: `${pad} password=abcdefghijklmnopqrstuvwx completed deploy` } }));
  const res = searchSessions({ query: 'deploy', cwd, env: { THUMBGATE_TRANSCRIPTS_DIR: transcripts } });
  assert.equal(res.sessions.length, 1);
  assert.doesNotMatch(JSON.stringify(res), /abcdefghijklmnopqrstuvwx/);
});

test('every term must match; --all-projects widens the search; empty query finds nothing', () => {
  const { cwd, transcripts } = setup();
  const env = { THUMBGATE_TRANSCRIPTS_DIR: transcripts };
  assert.equal(searchSessions({ query: 'migration css', cwd, env }).sessions.length, 0);
  assert.equal(searchSessions({ query: 'migration', cwd, env, allProjects: true }).sessions.length, 2);
  assert.equal(searchSessions({ query: '', cwd, env }).sessions.length, 0);
});

test('cli: thumbgate sessions <query> --json', () => {
  const { root, cwd, transcripts, feedbackDir } = setup();
  const env = { ...process.env, HOME: root, THUMBGATE_TRANSCRIPTS_DIR: transcripts, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'sessions', 'landing', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].sessionId, 'sess-2');
});
