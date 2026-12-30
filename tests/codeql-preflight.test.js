'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { scanSource, runPreflight } = require('../scripts/codeql-preflight');

test('scanSource catches the historical CodeQL #725/#726/#727/#728/#729/#730 patterns', () => {
  const shellHit = scanSource('scripts/demo.js', `${'spawn'}(\'sh\', ['-c', 'exec "$@"', '_', 'git', ...args]);\n`);
  assert.equal(shellHit.length, 1);
  assert.equal(shellHit[0].rule, 'codeql/shell-command-injection');

  const redosHit = scanSource('scripts/demo.js', `const q = /^diff --git ("(${'?:\\\\.'}|[${'^"'}])+")$/.exec(line);\n`);
  assert.equal(redosHit.length, 1);
  assert.equal(redosHit[0].rule, 'codeql/redos-overlapping-escape');

  const urlHit = scanSource('app/page.tsx', `// ignored\n/* block */\nassert.ok(content\n  .${'includes'}(\n    '${'https:'}//thumbgate.ai'\n  ));\n`);
  assert.equal(urlHit.length, 1);
  assert.equal(urlHit[0].rule, 'codeql/incomplete-url-substring-sanitization');
  assert.equal(urlHit[0].line, 4);

  const multilineShell = scanSource('app/run.jsx', `const r = ${'spawn'}(\n  'sh',\n  ['-c', cmd]\n);\n`);
  assert.equal(multilineShell.length, 1);
  assert.equal(multilineShell[0].line, 1);

  const hashAdv = scanSource('scripts/oauth.js', `const r = appleOAuthFetch(u);\nconst h = crypto.${'createHash'}('sha256').update(e).digest('hex');\n`, { includeAdvisory: true });
  assert.equal(hashAdv.length, 1);
  assert.equal(hashAdv[0].rule, 'codeql/insufficient-password-hash-advisory');

  const polyTrim = scanSource('scripts/trim.js', `const s = raw.replace(/${'^_+'}|${'_+$'}/g, '');\n`);
  assert.equal(polyTrim.length, 1);
  assert.equal(polyTrim[0].rule, 'codeql/polynomial-redos-trim');

  const unescPipe = scanSource('scripts/md.js', `const s = val.${'replace'}(/${'\\|'}/g, '${'\\\\'}|');\n`);
  assert.equal(unescPipe.length, 1);
  assert.equal(unescPipe[0].rule, 'codeql/incomplete-escape-sanitization');

  const unrelatedBs = scanSource('scripts/md2.js', [
    `other.${'replace'}(/${'\\\\'}/g, '/');`,
    `val.${'replace'}(/${'\\|'}/g, '${'\\\\'}|');`,
  ].join('\n'));
  assert.equal(unrelatedBs.length, 1);
  assert.equal(unrelatedBs[0].rule, 'codeql/incomplete-escape-sanitization');

  const unrelatedDoubleBs = scanSource('scripts/md3.js', [
    `other.${'replace'}(/${'\\\\'}/g, '${'\\\\\\\\'}')`,
    `val.${'replace'}(/${'\\|'}/g, '${'\\\\'}|')`,
  ].join('\n'));
  assert.equal(unrelatedDoubleBs.length, 1);
  assert.equal(unrelatedDoubleBs[0].rule, 'codeql/incomplete-escape-sanitization');
});

test('scanSource stays clean on safe replacements and on codeql-preflight itself', () => {
  const safe = [
    "const res = spawn('git', ['diff', '--cached']);",
    'const safeRe = /"(?:\\\\.|[^"\\\\])+"/;',
    "const ok = new URL(raw).hostname === 'thumbgate.ai';",
    "const md = val.replace(/\\\\/g, '\\\\\\\\').replace(/\\|/g, '\\\\|');",
    "const ml = val\n  .replace(/\\\\/g, '\\\\\\\\')\n  .replace(/\\|/g, '\\\\|');",
  ].join('\n');
  assert.deepEqual(scanSource('scripts/safe.js', safe), []);

  const selfCheck = runPreflight({
    cwd: path.join(__dirname, '..'),
    files: ['scripts/codeql-preflight.js', 'scripts/pr-drain-triage.js', 'scripts/actions-queue-reaper.js'],
  });
  assert.equal(selfCheck.ok, true);
  assert.equal(selfCheck.errorCount, 0);
});

test('runPreflight reads staged index content when --staged is set, ignoring unstaged working-tree edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cq-staged-'));
  try {
    cp.execFileSync('git', ['init', '-q'], { cwd: dir });
    cp.execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    cp.execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    const file = path.join(dir, 'sample.js');
    fs.writeFileSync(file, 'const ok = 1;\n');
    cp.execFileSync('git', ['add', 'sample.js'], { cwd: dir });
    cp.execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

    fs.writeFileSync(file, `const bad = content.${'includes'}('${'https:'}//thumbgate.ai');\n`);
    cp.execFileSync('git', ['add', 'sample.js'], { cwd: dir });
    fs.writeFileSync(file, 'const cleanInWorktree = 2;\n');

    const res = runPreflight({ cwd: dir, staged: true, files: ['sample.js'] });
    assert.equal(res.ok, false);
    assert.equal(res.errorCount, 1);
    assert.equal(res.findings[0].rule, 'codeql/incomplete-url-substring-sanitization');

    const missing = runPreflight({ cwd: dir, files: ['missing.js'] });
    assert.equal(missing.ok, false);
    assert.equal(missing.checkedFiles, 0);
    assert.equal(missing.findings[0].rule, 'codeql/unreadable-target');

    const unicodeFile = path.join(dir, 'café.js');
    fs.writeFileSync(unicodeFile, `const bad2 = content.${'includes'}('${'https:'}//thumbgate.ai');\n`);
    cp.execFileSync('git', ['add', 'café.js'], { cwd: dir });
    const uniRes = runPreflight({ cwd: dir, staged: true });
    assert.equal(uniRes.ok, false);
    assert.equal(uniRes.errorCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
