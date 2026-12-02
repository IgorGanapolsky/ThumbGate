'use strict';

// Memory controls: `thumbgate memory-export` (everything ThumbGate remembers, as Markdown, secrets redacted,
// read-only) and read-only access to the memory tool (THUMBGATE_MEMORY_TOOL=read / readOnly: true).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const { createMemoryTool } = require('../adapters/claude-agent-sdk/memory-tool');
const stdio = require('../adapters/mcp/server-stdio');

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
const fakeToken = () => ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // built at runtime for secret scanners

test('memory-export writes lessons, rules and notes as Markdown, redacted, and changes nothing', () => {
  const cwd = tmp('tg-mexport-');
  const feedbackDir = tmp('tg-mexport-fb-');
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const rows = [
    { id: 'l1', signal: 'negative', title: 'Never force-push main', content: `Use a branch. token=${fakeToken()}`, whatToChange: 'Open a PR instead', timestamp: '2026-12-01T10:00:00Z', tags: ['git'], projectKey },
    { id: 'l2', signal: 'positive', title: 'Ran tests first', content: 'Good: tests before commit.', timestamp: '2026-12-02T10:00:00Z', projectKey },
    { id: 'old', signal: 'negative', title: 'Demoted one', content: 'gone', demoted: true, projectKey },
    { id: 'theirs', signal: 'negative', title: 'Other project', content: 'not mine', projectKey: 'local_someoneelse' },
  ];
  const log = path.join(feedbackDir, 'memory-log.jsonl');
  fs.writeFileSync(log, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const before = fs.readFileSync(log, 'utf8');
  fs.mkdirSync(path.join(cwd, '.thumbgate', 'memories', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.thumbgate', 'memories', 'progress.md'), `step 2 done ${fakeToken()}\n`);
  fs.writeFileSync(path.join(cwd, '.thumbgate', 'memories', 'sub', 'notes.md'), 'nested note\n');

  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1' };
  for (const k of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_MEMORY_DIR']) delete env[k];
  const res = spawnSync(process.execPath, [CLI, 'memory-export', '--out', 'exp', '--json'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(res.status, 0, res.stderr);
  const summary = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
  assert.equal(summary.lessons, 2);
  assert.equal(summary.notes, 2);

  const out = path.join(cwd, 'exp');
  const lessonFiles = fs.readdirSync(path.join(out, 'lessons')).sort();
  assert.equal(lessonFiles.length, 2);
  const all = lessonFiles.map((f) => fs.readFileSync(path.join(out, 'lessons', f), 'utf8')).join('\n');
  assert.match(all, /# Never force-push main/);
  assert.match(all, /## What to change\n\nOpen a PR instead/);
  assert.match(all, /signal: down/);
  assert.doesNotMatch(all, /Demoted one|Other project/);
  assert.ok(!all.includes(fakeToken()), 'lesson secrets redacted');
  assert.ok(fs.existsSync(path.join(out, 'README.md')));
  assert.equal(fs.readFileSync(path.join(out, 'memories', 'sub', 'notes.md'), 'utf8'), 'nested note\n');
  assert.ok(!fs.readFileSync(path.join(out, 'memories', 'progress.md'), 'utf8').includes(fakeToken()), 'note secrets redacted');
  assert.equal(fs.readFileSync(log, 'utf8'), before, 'the store is untouched');

  const again = spawnSync(process.execPath, [CLI, 'memory-export', '--out', 'exp'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(again.status, 0, 'refuses to write into a non-empty folder');
  assert.match(again.stderr, /already exists/);
});

test('readOnly memory tool: view works, every write is refused', () => {
  const root = tmp('tg-mem-ro-');
  fs.writeFileSync(path.join(root, 'a.md'), 'hello\n');
  const tool = createMemoryTool({ root, feedbackDir: null, readOnly: true, telemetry: false });
  assert.match(tool.execute({ command: 'view', path: '/memories/a.md' }).content, /hello/);
  for (const input of [
    { command: 'create', path: '/memories/b.md', file_text: 'x' },
    { command: 'str_replace', path: '/memories/a.md', old_str: 'hello', new_str: 'bye' },
    { command: 'insert', path: '/memories/a.md', insert_line: 0, insert_text: 'x' },
    { command: 'delete', path: '/memories/a.md' },
    { command: 'rename', old_path: '/memories/a.md', new_path: '/memories/c.md' },
  ]) {
    const r = tool.execute(input);
    assert.equal(r.isError, true, input.command);
    assert.match(r.content, /read-only/);
  }
  assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'hello\n');
  assert.ok(!fs.existsSync(path.join(root, 'b.md')));
});

test('THUMBGATE_MEMORY_TOOL=read lists claude_memory and serves it read-only', async () => {
  const dir = tmp('tg-mcp-ro-');
  const saved = { t: process.env.THUMBGATE_MEMORY_TOOL, d: process.env.THUMBGATE_MEMORY_DIR, n: process.env.THUMBGATE_NO_TELEMETRY };
  process.env.THUMBGATE_MEMORY_TOOL = 'read';
  process.env.THUMBGATE_MEMORY_DIR = dir;
  process.env.THUMBGATE_NO_TELEMETRY = '1';
  try {
    assert.ok(stdio.getExposedTools().some((t) => t.name === 'claude_memory'));
    const created = await stdio.callTool('claude_memory', { command: 'create', path: '/memories/x.md', file_text: 'x' });
    assert.equal(created.isError, true);
    assert.ok(!fs.existsSync(path.join(dir, 'x.md')));
    const viewed = await stdio.callTool('claude_memory', { command: 'view', path: '/memories' });
    assert.ok(!viewed.isError, JSON.stringify(viewed));
  } finally {
    for (const [k, v] of [['THUMBGATE_MEMORY_TOOL', saved.t], ['THUMBGATE_MEMORY_DIR', saved.d], ['THUMBGATE_NO_TELEMETRY', saved.n]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('memory-export: front matter is redacted, rules are exported in full, and --out inside the store is refused', () => {
  const { lessonMarkdown, rulesMarkdown } = require('../scripts/memory-export');
  const { redactSecrets } = require('../scripts/secret-redaction');
  const md = lessonMarkdown({ id: 'x', signal: 'negative', title: 't', tags: [fakeToken()] }, (t) => redactSecrets(String(t)));
  assert.ok(!md.includes(fakeToken()), 'tags redacted');

  const long = `^git push .*${'a'.repeat(400)}$`;
  const gates = Array.from({ length: 45 }, (_, i) => ({ id: `g${i}`, action: 'block', pattern: i === 0 ? long : `p${i}`, message: `m${i}` }));
  const rules = rulesMarkdown({ gates, claims: [], prevention: [], lessons: [] });
  assert.ok(rules.includes(long), 'pattern not truncated');
  assert.match(rules, /\*\*g44\*\*/, 'more than 40 rules kept');

  const cwd = tmp('tg-mexport-in-');
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: tmp('tg-mexport-fb2-'), THUMBGATE_NO_TELEMETRY: '1' };
  for (const k of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_MEMORY_DIR']) delete env[k];
  fs.mkdirSync(path.join(cwd, '.thumbgate', 'memories'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.thumbgate', 'memories', 'a.md'), 'a\n');
  const res = spawnSync(process.execPath, [CLI, 'memory-export', '--out', '.thumbgate/memories/export'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /inside the ThumbGate store/);
  assert.ok(!fs.existsSync(path.join(cwd, '.thumbgate', 'memories', 'export')), 'nothing written into the store');
});
