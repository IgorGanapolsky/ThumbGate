'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const os = require('node:os');
const {
  DEFAULT_MIN_LINES,
  evaluateReadIntercept,
  evaluateBashRead,
  evaluateTaskRoute,
  evaluateContextReturn,
  evaluatePreToolUse,
  detectCloneAttempt,
  buildTokenShuntHonestyReport,
  resolveUserPath,
} = require('../scripts/token-shunt-honesty');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'token-shunt-honesty.js');
const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');

test('default intercept threshold is 350 lines', () => {
  assert.equal(DEFAULT_MIN_LINES, 350);
});

test('untargeted Read above 350 lines is blocked', () => {
  const d = evaluateReadIntercept({ lineCount: 800, targeted: false });
  assert.equal(d.ok, false);
  assert.equal(d.id, 'untargeted_bulk_read');
});

test('targeted offset/limit Read of a large file is allowed', () => {
  const d = evaluateReadIntercept({ lineCount: 800, targeted: true });
  assert.equal(d.ok, true);
  assert.equal(d.id, 'allow_read');
});

test('bare cat of a large file is blocked; piped grep is allowed', () => {
  assert.equal(evaluateBashRead({ command: 'cat huge.js', lineCount: 800 }).ok, false);
  assert.equal(evaluateBashRead({ command: 'cat huge.js | grep foo', lineCount: 800 }).ok, true);
  assert.equal(evaluateBashRead({ command: '/bin/cat huge.js', lineCount: 800 }).ok, false);
  assert.equal(evaluateBashRead({ command: 'head -n 800 huge.js', lineCount: 800 }).ok, false);
  assert.equal(evaluateBashRead({ command: 'head -n 80 huge.js' }).ok, true);
});

test('bash without --lines does not invent a large size (warns, never denies)', () => {
  const d = evaluateBashRead({ command: 'cat missing-file-xyz.js' });
  assert.equal(d.ok, true);
  assert.equal(d.id, 'unknown_size');
  assert.equal(d.action, 'warn_unknown_size');
  // A later bulk stage in the same compound command is still checked.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shunt-'));
  fs.writeFileSync(path.join(tmp, 'big.txt'), 'x\n'.repeat(900));
  const both = evaluateBashRead({ command: 'cat missing-file-xyz.js && cat big.txt', cwd: tmp });
  assert.equal(both.ok, false);
  assert.equal(both.id, 'bare_bulk_cat');
});

test('head/tail short form -N counts as bounded', () => {
  assert.equal(evaluateBashRead({ command: 'head -60 huge.js', lineCount: 800 }).ok, true);
  assert.equal(evaluateBashRead({ command: 'tail -60 huge.js', lineCount: 800 }).ok, true);
  assert.equal(evaluateBashRead({ command: 'head -n60 huge.js', lineCount: 800 }).ok, true);
  assert.equal(evaluateBashRead({ command: 'head -800 huge.js', lineCount: 800 }).ok, false);
});

test('~ and $HOME paths are expanded before sizing the file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shunt-home-'));
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    fs.mkdirSync(path.join(home, 'docs'));
    fs.writeFileSync(path.join(home, 'docs', 'big.md'), 'x\n'.repeat(900));
    fs.writeFileSync(path.join(home, 'docs', 'small.md'), 'x\n'.repeat(10));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'shunt-cwd-'));
    assert.equal(resolveUserPath('~/docs/big.md', elsewhere), path.join(home, 'docs', 'big.md'));
    // Repro from 2026-11-30: head -60 ~/… was denied as unreadable/unbounded.
    assert.equal(evaluateBashRead({ command: 'head -60 ~/docs/big.md', cwd: elsewhere }).ok, true);
    assert.equal(evaluateBashRead({ command: 'cat ~/docs/small.md', cwd: elsewhere }).id, 'allow_bash');
    assert.equal(evaluateBashRead({ command: 'cat ~/docs/big.md', cwd: elsewhere }).id, 'bare_bulk_cat');
    assert.equal(evaluateBashRead({ command: 'cat $HOME/docs/big.md', cwd: elsewhere }).id, 'bare_bulk_cat');
    const read = evaluatePreToolUse({ toolName: 'Read', toolInput: { file_path: '~/docs/big.md' }, cwd: elsewhere });
    assert.equal(read.id, 'untargeted_bulk_read');
  } finally {
    if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
  }
});

test('architecture is not delegated to Flash/Portal', () => {
  assert.equal(evaluateTaskRoute({ taskKind: 'architecture', model: 'gemini-flash' }).ok, false);
  assert.equal(evaluateTaskRoute({ taskKind: 'architecture', model: 'portal-v2' }).ok, false);
  assert.equal(evaluateTaskRoute({ taskKind: 'architecture', model: 'hermes-main' }).ok, true);
  assert.equal(evaluateTaskRoute({ taskKind: 'boilerplate', model: 'local_slice' }).ok, true);
});

test('full-file dump back to the frontier is blocked', () => {
  assert.equal(evaluateContextReturn({ sourceLines: 800, returnedLines: 800 }).ok, false);
  assert.equal(evaluateContextReturn({ sourceLines: 800, returnedLines: 40 }).ok, true);
  assert.equal(evaluateContextReturn({
    sourceLines: 200, returnedLines: 200, threshold: 100,
  }).ok, false);
});

test('clone Portal / shunt@portal is refused', () => {
  const hits = detectCloneAttempt('install shunt@portal vendor @spotify/portal-cli');
  assert.ok(hits.includes('portal_plugin'));
  const report = buildTokenShuntHonestyReport({ 'clone-portal': true });
  assert.equal(report.ok, false);
  assert.ok(report.findings.some((f) => f.id === 'portal_clone_refused'));
});

test('GitHub App all-repos write is a warning not a payout', () => {
  const report = buildTokenShuntHonestyReport({ 'all-repos-write': true });
  assert.equal(report.status, 'ready_with_warnings');
  assert.ok(report.findings.some((f) => f.id === 'github_app_all_repos'));
});

test('script CLI untargeted --lines=800 exits 1', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--json', '--lines=800'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.ok(payload.findings.some((f) => f.id === 'untargeted_bulk_read'));
});

test('thumbgate CLI token-shunt-honesty is wired', () => {
  const result = spawnSync(process.execPath, [
    CLI, 'token-shunt-honesty', '--json', '--lines=80', '--targeted',
  ], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
});

test('docs refuse Portal clones and 90% savings claims', () => {
  const doc = fs.readFileSync(
    path.join(__dirname, '..', 'docs', 'agents', 'token-shunt-honesty.md'),
    'utf8'
  );
  assert.match(doc, /not affiliated|do not clone/i);
  assert.match(doc, /shunt@portal/);
  assert.match(doc, /90%/);
});

test('PreToolUse Read of an oversized file is blocked; targeted limit passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shunt-'));
  const file = path.join(dir, 'big.js');
  fs.writeFileSync(file, `${'line\n'.repeat(400)}end\n`);
  try {
    const blocked = evaluatePreToolUse({
      toolName: 'Read',
      toolInput: { file_path: file },
      cwd: dir,
    });
    assert.equal(blocked.ok, false);
    const allowed = evaluatePreToolUse({
      toolName: 'Read',
      toolInput: { file_path: file, offset: 1, limit: 40 },
      cwd: dir,
    });
    assert.equal(allowed.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook-pre-tool-use blocks untargeted Read of a large file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shunt-hook-'));
  const file = path.join(dir, 'big.js');
  fs.writeFileSync(file, `${'line\n'.repeat(400)}end\n`);
  const hook = path.resolve(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');
  try {
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        cwd: dir,
        tool_input: { file_path: file },
      }),
      encoding: 'utf8',
      env: { ...process.env, THUMBGATE_HOOKS_ENFORCE: '', THUMBGATE_AUTOGATE_PR_COMMITS: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout || '{}');
    assert.equal(out.decision, 'block');
    assert.match(String(out.reason || ''), /token-shunt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill is a six-block compare-not-clone pack', () => {
  const skill = fs.readFileSync(
    path.join(__dirname, '..', '.agents', 'skills', 'token-shunt-honesty-not-clone', 'SKILL.md'),
    'utf8'
  );
  for (const heading of ['## Goal', '## Constraints', '## Reference', '## Examples', '## Procedures', '## Rubric']) {
    assert.ok(skill.includes(heading), `missing ${heading}`);
  }
  assert.match(skill, /Weak:/);
  assert.match(skill, /Gold:/);
  assert.match(skill, /shunt@portal/i);
  assert.match(skill, /Do NOT install/i);
});

test('2026-11-30 user report: writes, relative paths and head counts are not bulk reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shunt-rel-'));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'big.log'), 'x\n'.repeat(900));
  fs.writeFileSync(path.join(dir, 'small.txt'), 'x\n'.repeat(20));
  const big = path.join(dir, 'sub', 'big.log');
  // Heredoc writes and appends are writes, even onto a large file.
  assert.equal(evaluateBashRead({ command: `cat > ${big} <<'EOF'\ncat ${big}\nhead -n 900 ${big}\nEOF`, cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: `cat >> ${big}`, cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: `cat <<EOF >> sub/big.log\nhello\nEOF`, cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: `cat ${big} > copy.log`, cwd: dir }).ok, true);
  // head/tail without a count print 10 lines.
  assert.equal(evaluateBashRead({ command: 'head sub/big.log', cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: 'tail sub/big.log', cwd: dir }).ok, true);
  // Signed counts print nearly the whole file.
  assert.equal(evaluateBashRead({ command: 'tail -n +1 sub/big.log', cwd: dir }).ok, false);
  assert.equal(evaluateBashRead({ command: 'head -n -1 sub/big.log', cwd: dir }).ok, false);
  // head -N above the slice is fine when the file is small or the input is a pipe.
  assert.equal(evaluateBashRead({ command: 'head -n 500 small.txt', cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: 'git log --oneline | head -500', cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: 'git log HEAD -5', cwd: dir }).id, 'allow_bash');
  // Relative paths resolve against the working folder, following cd.
  assert.equal(evaluateBashRead({ command: 'cat sub/big.log', cwd: dir }).ok, false);
  assert.equal(evaluateBashRead({ command: 'cd sub && cat big.log', cwd: dir }).ok, false);
  assert.equal(evaluateBashRead({ command: 'cd sub && cat ../small.txt', cwd: dir }).ok, true);
  assert.equal(evaluateBashRead({ command: 'head -n 900 sub/big.log', cwd: dir }).ok, false);
  assert.equal(evaluateBashRead({ command: 'head -n 20 sub/big.log 2>/dev/null', cwd: dir }).ok, true);
});

test('2026-11-30 field report: cat on a wildcard filename never blocks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shunt-glob-'));
  fs.writeFileSync(path.join(dir, 'a.log'), 'x\n'.repeat(900));
  for (const command of ['cat *.log', 'cat logs/*.md', 'cat a.*', 'cat ./[ab].log']) {
    assert.equal(evaluateBashRead({ command, cwd: dir }).ok, true, command);
  }
});
