'use strict';
// Igor, 1 Dec 2026: "never access my ECI work in ~/workspace/projects". A store under an excluded folder is never
// listed (so the scorecard and status line never read it) and never registered.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerStore, listStores, isExcludedStore } = require('../scripts/feedback-store-registry');

test('a store under an excluded folder is never listed or registered', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const work = path.join(home, 'workspace', 'projects', '.thumbgate');
  const mine = path.join(home, 'workspace', 'ThumbGate', '.thumbgate');
  registerStore(work, env);
  registerStore(mine, env);
  assert.deepEqual(listStores(env).map((s) => s.dir).sort(), [mine, work].sort());
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '# employer work\n~/workspace/projects\n');
  assert.equal(isExcludedStore(work, env), true);
  assert.equal(isExcludedStore(path.join(home, 'workspace', 'projects-other'), env), false, 'a sibling with the same prefix is not excluded');
  assert.deepEqual(listStores(env).map((s) => s.dir), [mine]);
  registerStore(path.join(home, 'workspace', 'projects', 'repo', '.thumbgate'), env);
  assert.deepEqual(listStores(env).map((s) => s.dir), [mine]);
  assert.equal(isExcludedStore(mine, { HOME: home, THUMBGATE_EXCLUDED_STORES: path.join(home, 'workspace', 'ThumbGate') }), true);
});
