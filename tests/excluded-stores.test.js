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

const ECI = `local_${'e'.repeat(64)}`;
const MINE = `local_${'a'.repeat(64)}`;

test('the scorecard never lists, reads or counts an excluded folder, however it finds it', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-sc-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const tg = path.join(home, '.thumbgate');
  const work = path.join(home, 'workspace', 'projects');
  const mine = path.join(home, 'workspace', 'ThumbGate');
  for (const dir of [path.join(work, '.thumbgate'), path.join(mine, '.thumbgate'), path.join(tg, 'projects', ECI), path.join(tg, 'cache')]) fs.mkdirSync(dir, { recursive: true });
  const row = (id, projectKey) => `${JSON.stringify({ id, signal: 'negative', reviewOrigin: 'human', timestamp: new Date().toISOString(), context: 'thumbs down', projectKey })}\n`;
  fs.writeFileSync(path.join(work, '.thumbgate', 'feedback-log.jsonl'), row('w1', ECI));
  fs.writeFileSync(path.join(mine, '.thumbgate', 'feedback-log.jsonl'), row('m1', MINE));
  fs.writeFileSync(path.join(tg, 'projects', ECI, 'feedback-log.jsonl'), row('w2', ECI));
  fs.writeFileSync(path.join(tg, 'feedback-log.jsonl'), row('w3', ECI) + row('g1', MINE));
  fs.writeFileSync(path.join(tg, 'cache', 'project-identity.json'), JSON.stringify({ [`${path.join(work, 'repo')}\u0000\u0000`]: { stamp: 's', value: { projectKey: ECI } } }));
  const transcripts = path.join(home, '.claude', 'projects');
  const encode = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
  fs.mkdirSync(path.join(transcripts, encode(path.join(work, 'repo'))), { recursive: true });

  const sc = require('../scripts/proof-scorecard');
  const before = sc.listStores({ env });
  assert.ok(before.includes(path.join(work, '.thumbgate')), 'found by the home scan before any exclusion');

  fs.writeFileSync(path.join(tg, 'excluded-stores.txt'), '~/workspace/projects\n');
  const prev = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prev; });
  const stores = sc.listStores({ env });
  assert.ok(!stores.some((d) => d.startsWith(work)), `no store under the excluded folder: ${stores}`);
  assert.ok(!stores.includes(path.join(tg, 'projects', ECI)), 'nor its ~/.thumbgate/projects/<key> store');
  assert.ok(stores.includes(path.join(mine, '.thumbgate')));
  const ids = sc.loadThumbs(stores).map((r) => r.id).sort();
  assert.deepEqual(ids, ['g1', 'm1'], 'rows the shared store keeps for the excluded project are skipped');
  const { isExcludedTranscriptDir } = require('../scripts/feedback-store-registry');
  assert.equal(isExcludedTranscriptDir(encode(path.join(work, 'repo')), env), true);
  assert.equal(isExcludedTranscriptDir(encode(mine), env), false);
  const counts = require('../scripts/statusline-human-counts').computeAllProjectsCounts({ env, extraDirs: [path.join(work, '.thumbgate'), path.join(mine, '.thumbgate')] });
  assert.equal(counts.down, 2, `only m1 and g1 are counted: ${JSON.stringify(counts)}`);
});
