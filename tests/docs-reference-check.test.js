'use strict';
// scripts/docs-reference-check.js: a doc may not name a thumbgate command, npm script, script file or
// relative link that does not exist. Added 16 Dec 2026 after an audit found 49 such references in 16 docs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, loadTruth, checkFile, checkText } = require('../scripts/docs-reference-check');

function check(markdown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-ref-'));
  const file = path.join(dir, 'doc.md');
  fs.writeFileSync(file, markdown);
  try {
    return checkFile(file, loadTruth()).map((f) => `${f.kind}:${f.detail}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('every command, script, file and link in docs/ exists', () => {
  assert.deepEqual(run(), []);
});

test('flags a command the CLI does not handle', () => {
  assert.deepEqual(check('Run `npx thumbgate frobnicate` now.'), ['unknown-command:thumbgate frobnicate']);
});

test('accepts real commands and aliases', () => {
  assert.deepEqual(check('```bash\nnpx thumbgate capture --feedback=up\nthumbgate doctor\n```'), []);
});

test('accepts colon-delimited commands the CLI dispatches', () => {
  assert.deepEqual(check('Run `npx thumbgate billing:setup`.'), []);
});

test('does not accept explore sub-views as top-level commands', () => {
  assert.deepEqual(check('Run `npx thumbgate firings`.'), ['unknown-command:thumbgate firings']);
  assert.deepEqual(check('Run `npx thumbgate explore`.'), []);
});

test('flags an npm script that is not in package.json', () => {
  assert.deepEqual(check('Run `npm run no:such-script`.'), ['unknown-npm-script:npm run no:such-script']);
});

test('flags a script file that does not exist but accepts one that does', () => {
  assert.deepEqual(check('See `scripts/no-such-file.js` and `scripts/gates-engine.js`.'), ['missing-file:scripts/no-such-file.js']);
});

test('flags a relative link whose target is missing', () => {
  assert.deepEqual(check('[gone](./does-not-exist.md)'), ['broken-link:./does-not-exist.md']);
});

test('flags a release newer than the current one', () => {
  assert.deepEqual(check('Install thumbgate@999.0.0.').length, 1);
});

test('the ignore marker skips a line on purpose', () => {
  assert.deepEqual(check('`scripts/planned.js` <!-- docs-ref-ignore: planned -->'), []);
});

test('commands dispatched before the top-level switch are accepted', () => {
  const { loadTruth } = require('../scripts/docs-reference-check.js');
  const truth = loadTruth();
  assert.ok(truth.commands.has('daemon'), 'daemon is dispatched by an if-chain before the switch');
  assert.ok(truth.commands.has('serve-daemon'));
});

test('only the missing-path list in a generated audit row is evidence', () => {
  const row = '| example.md | 1 repo path(s) not found: scripts/absent-example.js; see scripts/absent-other.js |';
  const missing = (rel, text) => checkText(rel, text, loadTruth()).map((f) => f.detail);
  const both = ['scripts/absent-example.js', 'scripts/absent-other.js'];
  assert.deepEqual(missing('docs/DOCS-AUDIT.md', row), [both[1]]);
  assert.deepEqual(missing('docs/guide.md', row), both);
  assert.deepEqual(missing('docs/DOCS-AUDIT.md', row.slice(2)), both);
});
