'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { scanSource, runPreflight } = require('../scripts/codeql-preflight');

test('scanSource catches the historical CodeQL #725/#726/#727/#728/#729/#730 patterns', () => {
  const shellHit = scanSource('scripts/demo.js', `${'spawn'}(\'sh\', ['-c', 'exec "$@"', '_', 'git', ...args]);\n`);
  assert.equal(shellHit.length, 1);
  assert.equal(shellHit[0].rule, 'codeql/shell-command-injection');

  const redosHit = scanSource('scripts/demo.js', `const q = /^diff --git ("(${'?:\\\\.'}|[${'^"'}])+")$/.exec(line);\n`);
  assert.equal(redosHit.length, 1);
  assert.equal(redosHit[0].rule, 'codeql/redos-overlapping-escape');

  const urlHit = scanSource('tests/demo.test.js', `assert.ok(content.${'includes'}('${'https:'}//thumbgate.ai'));\n`);
  assert.equal(urlHit.length, 1);
  assert.equal(urlHit[0].rule, 'codeql/incomplete-url-substring-sanitization');

  const hashAdv = scanSource('scripts/oauth.js', `const r = appleOAuthFetch(u);\nconst h = crypto.${'createHash'}('sha256').update(e).digest('hex');\n`, { includeAdvisory: true });
  assert.equal(hashAdv.length, 1);
  assert.equal(hashAdv[0].rule, 'codeql/insufficient-password-hash-advisory');
});

test('scanSource stays clean on safe replacements and on codeql-preflight itself', () => {
  const safe = [
    "const res = spawn('git', ['diff', '--cached']);",
    'const safeRe = /"(?:\\\\.|[^"\\\\])+"/;',
    "const ok = new URL(raw).hostname === 'thumbgate.ai';",
  ].join('\n');
  assert.deepEqual(scanSource('scripts/safe.js', safe), []);

  const selfCheck = runPreflight({
    cwd: path.join(__dirname, '..'),
    files: ['scripts/codeql-preflight.js', 'scripts/pr-drain-triage.js'],
  });
  assert.equal(selfCheck.ok, true);
  assert.equal(selfCheck.errorCount, 0);
});
