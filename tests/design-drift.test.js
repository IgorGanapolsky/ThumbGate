'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findDrift } = require('../scripts/design-drift.js');

test('reports cited paths that no longer exist and ignores globs and review files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-'));
  fs.mkdirSync(path.join(root, 'docs', 'designs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'here.js'), '');
  fs.writeFileSync(path.join(root, 'docs', 'designs', 'a.md'), 'Uses `scripts/here.js`, `scripts/gone.js` and `scripts/*.js`.');
  fs.writeFileSync(path.join(root, 'docs', 'designs', 'a.review.md'), '`scripts/ignored.js`');
  assert.deepStrictEqual(findDrift(root), [{ doc: 'docs/designs/a.md', missing: ['scripts/gone.js'] }]);
  fs.rmSync(root, { recursive: true, force: true });
});
