'use strict';

// Memory tool handler (adapters/claude-agent-sdk/memory-tool.js). Synthetic secrets only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMemoryTool, MEMORY_TOOL_DEFINITION, VIRTUAL_RULES } = require('../adapters/claude-agent-sdk/memory-tool');

const FAKE_KEY = ['sk', 'ant', 'api03', 'Qw7'.repeat(30)].join('-');

function setup(extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-memtool-'));
  const feedbackDir = path.join(base, 'feedback');
  const tool = createMemoryTool({ root: path.join(base, 'mem'), feedbackDir, cwd: base, ...extra });
  return { base, feedbackDir, tool };
}

test('definition is the memory_20250818 tool', () => {
  assert.deepEqual(MEMORY_TOOL_DEFINITION, { type: 'memory_20250818', name: 'memory' });
});

test('create, view, str_replace, insert, rename, delete round trip', () => {
  const { tool } = setup();
  let r = tool.execute({ command: 'create', path: '/memories/notes/progress.md', file_text: 'line one\nline two' });
  assert.equal(r.isError, false);
  assert.equal(r.content, 'File created successfully at: /memories/notes/progress.md');

  r = tool.execute({ command: 'view', path: '/memories/notes/progress.md' });
  assert.match(r.content, /^Here's the content of \/memories\/notes\/progress.md with line numbers:\n {5}1\tline one\n {5}2\tline two$/);

  r = tool.execute({ command: 'view', path: '/memories/notes/progress.md', view_range: [2, -1] });
  assert.match(r.content, / {5}2\tline two$/);
  assert.doesNotMatch(r.content, /line one/);

  r = tool.execute({ command: 'str_replace', path: '/memories/notes/progress.md', old_str: 'line two', new_str: 'line 2' });
  assert.match(r.content, /^The memory file has been edited\./);

  r = tool.execute({ command: 'insert', path: '/memories/notes/progress.md', insert_line: 0, insert_text: '# Progress' });
  assert.equal(r.content, 'The file /memories/notes/progress.md has been edited.');

  r = tool.execute({ command: 'view', path: '/memories' });
  assert.match(r.content, /^Here're the files and directories up to 2 levels deep in \/memories/);
  assert.match(r.content, /\t\/memories\/notes\/progress.md/);
  assert.match(r.content, /\t\/memories\/thumbgate-rules.md/);

  r = tool.execute({ command: 'rename', old_path: '/memories/notes/progress.md', new_path: '/memories/progress.md' });
  assert.equal(r.content, 'Successfully renamed /memories/notes/progress.md to /memories/progress.md');
  r = tool.execute({ command: 'view', path: '/memories/progress.md' });
  assert.match(r.content, /1\t# Progress\n {5}2\tline one\n {5}3\tline 2$/);

  r = tool.execute({ command: 'delete', path: '/memories/notes' });
  assert.equal(r.content, 'Successfully deleted /memories/notes');
  r = tool.execute({ command: 'view', path: '/memories/notes' });
  assert.equal(r.isError, true);
  assert.equal(r.content, 'The path /memories/notes does not exist. Please provide a valid path.');
});

test('refuses paths that leave /memories', () => {
  const { tool, base } = setup();
  fs.writeFileSync(path.join(base, 'secrets.env'), 'X=1');
  for (const bad of ['/memories/../secrets.env', '/memories/%2e%2e/secrets.env', '/etc/passwd', '/memories\\..\\x', '/memoriesX/a', 'memories/a', '/memories/./a']) {
    const r = tool.execute({ command: 'view', path: bad });
    assert.equal(r.isError, true, bad);
  }
  const r = tool.execute({ command: 'create', path: '/memories/%2e%2e/escape.md', file_text: 'x' });
  assert.equal(r.isError, true);
  assert.equal(fs.existsSync(path.join(base, 'escape.md')), false);
});

test('refuses a symlink that leads out of the folder', () => {
  const { tool, base } = setup();
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(tool.root, 'link'));
  const r = tool.execute({ command: 'create', path: '/memories/link/x.md', file_text: 'x' });
  assert.equal(r.isError, true);
  assert.equal(fs.existsSync(path.join(outside, 'x.md')), false);
});

test('refuses a dangling symlink that would let a write land outside', () => {
  const { tool, base } = setup();
  const target = path.join(base, 'planted.md');
  fs.symlinkSync(target, path.join(tool.root, 'dangling'));
  const r = tool.execute({ command: 'create', path: '/memories/dangling', file_text: 'x' });
  assert.equal(r.isError, true);
  assert.equal(fs.existsSync(target), false);
});

test('an edit that completes a secret is redacted in the saved file and the result', () => {
  const { tool } = setup();
  const value = ['synthetic', 'value', '1234567890'].join('');
  tool.execute({ command: 'create', path: '/memories/cfg.md', file_text: 'password=TODO' });
  const r = tool.execute({ command: 'str_replace', path: '/memories/cfg.md', old_str: 'TODO', new_str: value });
  assert.equal(r.isError, false);
  assert.equal(r.content.includes(value), false);
  assert.equal(fs.readFileSync(path.join(tool.root, 'cfg.md'), 'utf8').includes(value), false);
  tool.execute({ command: 'create', path: '/memories/cfg2.md', file_text: 'password=' });
  tool.execute({ command: 'insert', path: '/memories/cfg2.md', insert_line: 1, insert_text: `token=${value}` });
  assert.equal(fs.readFileSync(path.join(tool.root, 'cfg2.md'), 'utf8').includes(value), false);
});

test('the /memories root cannot be deleted or renamed', () => {
  const { tool } = setup();
  assert.equal(tool.execute({ command: 'delete', path: '/memories' }).isError, true);
  assert.equal(tool.execute({ command: 'rename', old_path: '/memories', new_path: '/memories/x' }).isError, true);
});

test('secrets are redacted before they are written, and the log never holds file text', () => {
  const { tool, feedbackDir } = setup();
  const r = tool.execute({ command: 'create', path: '/memories/env.md', file_text: `key is ${FAKE_KEY}` });
  assert.equal(r.isError, false);
  assert.match(r.content, /replaced 1 secret/);
  const saved = fs.readFileSync(path.join(tool.root, 'env.md'), 'utf8');
  assert.equal(saved.includes(FAKE_KEY), false);
  assert.match(saved, /\[REDACTED:/);

  tool.execute({ command: 'insert', path: '/memories/env.md', insert_line: 1, insert_text: `again ${FAKE_KEY}` });
  assert.equal(fs.readFileSync(path.join(tool.root, 'env.md'), 'utf8').includes(FAKE_KEY), false);

  const log = fs.readFileSync(path.join(feedbackDir, 'memory-tool-log.jsonl'), 'utf8');
  assert.equal(log.includes(FAKE_KEY), false);
  assert.equal(log.includes('key is'), false);
  const rows = log.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].command, 'create');
  assert.equal(rows[0].redacted, 1);
});

test('the rules file is read-only and renders even with no rules', () => {
  const { tool } = setup();
  const r = tool.execute({ command: 'view', path: VIRTUAL_RULES });
  assert.equal(r.isError, false);
  assert.match(r.content, /ThumbGate rules for this project/);
  for (const cmd of [
    { command: 'create', path: VIRTUAL_RULES, file_text: 'x' },
    { command: 'str_replace', path: VIRTUAL_RULES, old_str: 'a', new_str: 'b' },
    { command: 'delete', path: VIRTUAL_RULES },
  ]) assert.equal(tool.execute(cmd).isError, true, cmd.command);
});

test('thumbgateRules: false hides the rules file', () => {
  const { tool } = setup({ thumbgateRules: false });
  assert.doesNotMatch(tool.execute({ command: 'view', path: '/memories' }).content, /thumbgate-rules/);
});

test('error messages follow the documented wording', () => {
  const { tool } = setup();
  tool.execute({ command: 'create', path: '/memories/a.md', file_text: 'x\nx' });
  let r = tool.execute({ command: 'str_replace', path: '/memories/a.md', old_str: 'nope', new_str: 'y' });
  assert.equal(r.content, 'No replacement was performed, old_str `nope` did not appear verbatim in /memories/a.md.');
  r = tool.execute({ command: 'str_replace', path: '/memories/a.md', old_str: 'x', new_str: 'y' });
  assert.match(r.content, /^No replacement was performed\. Multiple occurrences of old_str `x` in lines: 1, 2\./);
  r = tool.execute({ command: 'insert', path: '/memories/a.md', insert_line: 9, insert_text: 'y' });
  assert.equal(r.content, 'Error: Invalid `insert_line` parameter: 9. It should be within the range of lines of the file: [0, 2]');
  tool.execute({ command: 'create', path: '/memories/b.md', file_text: 'b' });
  r = tool.execute({ command: 'rename', old_path: '/memories/a.md', new_path: '/memories/b.md' });
  assert.equal(r.content, 'Error: The destination /memories/b.md already exists');
  r = tool.execute({ command: 'launch' });
  assert.equal(r.isError, true);
});

test('size caps hold for writes and views', () => {
  const { tool } = setup({ maxFileChars: 50, maxViewChars: 40 });
  assert.equal(tool.execute({ command: 'create', path: '/memories/big.md', file_text: 'y'.repeat(60) }).isError, true);
  tool.execute({ command: 'create', path: '/memories/ok.md', file_text: 'z'.repeat(45) });
  assert.match(tool.execute({ command: 'view', path: '/memories/ok.md' }).content, /Use view_range to read the rest/);
});

test('pruneStale removes files untouched for N days and keeps fresh ones', () => {
  const { tool } = setup();
  tool.execute({ command: 'create', path: '/memories/old/a.md', file_text: 'old' });
  tool.execute({ command: 'create', path: '/memories/new.md', file_text: 'new' });
  const old = new Date(Date.now() - 200 * 86_400_000);
  fs.utimesSync(path.join(tool.root, 'old', 'a.md'), old, old);
  const removed = tool.pruneStale({ days: 90 });
  assert.deepEqual(removed, ['/memories/old/a.md']);
  assert.equal(fs.existsSync(path.join(tool.root, 'old')), false);
  assert.equal(fs.existsSync(path.join(tool.root, 'new.md')), true);
});
