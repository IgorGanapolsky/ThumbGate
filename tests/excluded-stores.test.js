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
  // Every capture records where its project lives (project-origins.json); the owner's own project has captured before.
  fs.writeFileSync(path.join(tg, 'cache', 'project-origins.json'), JSON.stringify({ [MINE]: mine }));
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

test('with an exclusion set, a store or row whose project folder is unknown is skipped (fails closed)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-fc-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const tg = path.join(home, '.thumbgate');
  fs.mkdirSync(path.join(tg, 'cache'), { recursive: true });
  const registry = require('../scripts/feedback-store-registry');
  const mineDir = path.join(home, 'code', 'ThumbGate');
  const workDir = path.join(home, 'workspace', 'projects', 'payroll');
  // No exclusion: nothing is skipped, known or not.
  assert.equal(registry.isExcludedStore(path.join(tg, 'projects', 'payroll'), env), false);
  assert.equal(registry.projectKeyFilter(env)(ECI), false);
  fs.writeFileSync(path.join(tg, 'excluded-stores.txt'), '~/workspace/projects\n');
  registry.recordProjectOrigin(MINE, mineDir, env);
  registry.recordProjectOrigin(ECI, workDir, env);
  const skip = registry.projectKeyFilter(env);
  assert.equal(skip(MINE), false, 'a project known to be outside stays');
  assert.equal(skip(ECI), true, 'a project known to be inside is skipped');
  assert.equal(skip(`local_${'c'.repeat(64)}`), true, 'an unknown project is skipped while an exclusion is set');
  assert.equal(skip('unassigned'), false);
  assert.equal(registry.isExcludedStore(path.join(tg, 'projects', 'ThumbGate'), env), false, 'projects/<base name> of a known outside folder');
  assert.equal(registry.isExcludedStore(path.join(tg, 'projects', 'payroll'), env), true, 'projects/<base name> of an excluded folder');
  assert.equal(registry.isExcludedStore(path.join(tg, 'projects', 'mystery'), env), true, 'projects/<name> of an unknown folder');
});

test('a capture records its project folder even when git config uses includeIf (no identity cache)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-inc-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'workspace', 'projects', 'payroll');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[includeIf "gitdir:~/workspace/projects/"]\n\tpath = ~/.gitconfig-work\n');
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const prev = { HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.HOME = home; process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => { process.env.HOME = prev.HOME; if (prev.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prev.GIT_CONFIG_NOSYSTEM; });
  const project = require('../scripts/project-identity').projectForCapture({ cwd: repo }, { env });
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '~/workspace/projects\n');
  const registry = require('../scripts/feedback-store-registry');
  assert.equal(registry.projectKeyFilter(env)(project.projectKey), true, 'rows keyed to the excluded repo are skipped');
  assert.ok(registry.excludedProjectKeys(env).has(project.projectKey));
});

test('the dashboard and global status-line aggregator skip excluded stores and guessed thumbs (round 2 review, B2)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-agg-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tg = path.join(home, '.thumbgate');
  const mine = path.join(home, 'code', 'ThumbGate');
  const work = path.join(home, 'workspace', 'projects', 'payroll');
  for (const dir of [path.join(tg, 'projects', 'ThumbGate'), path.join(tg, 'projects', 'payroll'), path.join(tg, 'cache'), mine]) fs.mkdirSync(dir, { recursive: true });
  const row = (id, signal, extra = {}) => `${JSON.stringify({ id, signal, reviewOrigin: 'human', timestamp: new Date().toISOString(), context: 'x', ...extra })}\n`;
  fs.writeFileSync(path.join(tg, 'projects', 'ThumbGate', 'feedback-log.jsonl'), row('m1', 'positive', { projectKey: MINE }) + row('g1', 'positive', { projectKey: MINE, tags: ['auto-capture-fallback'] }));
  fs.writeFileSync(path.join(tg, 'projects', 'payroll', 'feedback-log.jsonl'), row('w1', 'negative', { projectKey: ECI }));
  fs.writeFileSync(path.join(tg, 'feedback-log.jsonl'), row('w2', 'negative', { projectKey: ECI }) + row('m2', 'negative', { projectKey: MINE }));
  fs.writeFileSync(path.join(tg, 'cache', 'project-origins.json'), JSON.stringify({ [MINE]: mine, [ECI]: work }));
  fs.writeFileSync(path.join(tg, 'excluded-stores.txt'), '~/workspace/projects\n');
  const env = { HOME: home, THUMBGATE_PROJECT_DIR: mine };
  const prev = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prev; });
  const agg = require('../scripts/feedback-aggregate');
  const stores = agg.listFeedbackStoreDirs({ env, cwd: mine });
  assert.ok(!stores.some((d) => d.endsWith(`${path.sep}payroll`)), `no excluded store: ${stores}`);
  const ids = agg.collectAggregateLogEntries('feedback-log.jsonl', { env, cwd: mine }).entries.map((e) => e.id).sort();
  assert.deepEqual(ids, ['g1', 'm1', 'm2']);
  const stats = agg.computeAggregateFeedbackStats({ env, cwd: mine });
  assert.equal(stats.totalPositive, 1, 'the guessed thumb is not counted');
  assert.equal(stats.totalNegative, 1);
});

test('the scorecard home scan never lists the inside of an excluded folder under home (round 2 review, M6)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-scan-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const employer = path.join(home, 'employer');
  fs.mkdirSync(path.join(employer, 'repo', '.thumbgate'), { recursive: true });
  fs.mkdirSync(path.join(home, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '~/employer\n');
  const listed = [];
  const original = fs.readdirSync;
  fs.readdirSync = function spy(dir, ...rest) { listed.push(path.resolve(String(dir))); return original.call(this, dir, ...rest); };
  t.after(() => { fs.readdirSync = original; });
  require('../scripts/proof-scorecard').listStores({ env: { HOME: home } });
  fs.readdirSync = original;
  assert.ok(!listed.some((d) => d === employer || d.startsWith(employer + path.sep)), `listed inside the excluded folder: ${listed}`);
});

test('a transcript folder named through a symlinked root is still excluded (round 2 review, N6)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-link-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const real = path.join(home, 'disk', 'work');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(home, 'work'));
  fs.mkdirSync(path.join(home, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '~/work\n');
  const encode = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
  const { isExcludedTranscriptDir } = require('../scripts/feedback-store-registry');
  assert.equal(isExcludedTranscriptDir(encode(path.join(home, 'work', 'repo')), { HOME: home }), true, 'logical path');
  assert.equal(isExcludedTranscriptDir(encode(path.join(real, 'repo')), { HOME: home }), true, 'real path');
});

test('the all-projects status line and the project catalog never open a file in an excluded project store (round 3, B2)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-cat-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tg = path.join(home, '.thumbgate');
  const mine = path.join(home, 'code', 'ThumbGate');
  const work = path.join(home, 'workspace', 'projects', 'payroll');
  const workStore = path.join(tg, 'projects', 'payroll');
  for (const dir of [path.join(tg, 'projects', 'ThumbGate'), workStore, path.join(tg, 'cache')]) fs.mkdirSync(dir, { recursive: true });
  const row = (id, signal, extra = {}) => `${JSON.stringify({ id, signal, reviewOrigin: 'human', tags: ['user-prompt-thumbs'], timestamp: new Date().toISOString(), context: 'x', ...extra })}\n`;
  fs.writeFileSync(path.join(tg, 'projects', 'ThumbGate', 'feedback-log.jsonl'), row('m1', 'positive', { projectKey: MINE }));
  // No projectKey on this row: only the folder says whose it is.
  fs.writeFileSync(path.join(workStore, 'feedback-log.jsonl'), row('w1', 'negative'));
  fs.writeFileSync(path.join(workStore, 'memory-log.jsonl'), `${JSON.stringify({ id: 'l1', title: 'payroll lesson' })}\n`);
  fs.writeFileSync(path.join(tg, 'cache', 'project-origins.json'), JSON.stringify({ [MINE]: [mine], [ECI]: [work, path.join(home, 'elsewhere', 'payroll')] }));
  fs.writeFileSync(path.join(tg, 'excluded-stores.txt'), '~/workspace/projects\n');
  // A learned gate of the excluded project kept in the shared root store (round 4, NM1).
  fs.writeFileSync(path.join(tg, 'auto-promoted-gates.json'), JSON.stringify({ gates: [{ id: 'payroll-gate', projectKey: ECI, action: 'block', pattern: 'x', incidentContexts: ['payroll incident'] }] }));
  const env = { HOME: home, USERPROFILE: home };
  const prev = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prev; });
  // A second clone of the excluded project outside the folder does not un-exclude it (round 3, M3).
  assert.equal(require('../scripts/feedback-store-registry').projectKeyFilter(env)(ECI), true);
  const opened = [];
  const spy = (name) => { const original = fs[name]; fs[name] = function wrapped(file, ...rest) { opened.push(path.resolve(String(file))); return original.call(this, file, ...rest); }; return () => { fs[name] = original; }; };
  const restore = [spy('openSync'), spy('readFileSync'), spy('readdirSync')];
  let catalog;
  try {
    require('../scripts/statusline-human-counts').computeAllProjectsCounts({ env });
    catalog = require('../scripts/project-catalog').buildProjectCatalog(tg);
  } finally { restore.forEach((r) => r()); }
  assert.ok(!catalog.projects.some((p) => p.projectKey === ECI), 'the excluded project is not in the catalog');
  // An origin under the excluded root is never pushed out by 16 later outside folders (round 4, N-b).
  const registry = require('../scripts/feedback-store-registry');
  for (let i = 0; i < 20; i += 1) registry.recordProjectOrigin(ECI, path.join(home, 'clone', String(i)), env);
  assert.equal(registry.projectKeyFilter(env)(ECI), true, 'still excluded after 20 outside clones');
  assert.ok(!opened.some((f) => f === workStore || f.startsWith(workStore + path.sep)), `opened inside the excluded store: ${opened.filter((f) => f.includes('payroll'))}`);
});

test('an excluded store named as the feedback dir under the temp folder is not read (PR 5530 review)', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-excl-tmp-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = path.join(home, 'employer', '.thumbgate');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify({ id: 'p1', signal: 'negative', reviewOrigin: 'human', timestamp: new Date().toISOString(), context: 'private' })}\n`);
  const env = { HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: store, THUMBGATE_EXCLUDED_STORES: path.join(home, 'employer') };
  const agg = require('../scripts/feedback-aggregate');
  assert.deepEqual(agg.listFeedbackStoreDirs({ env, feedbackDir: store }), []);
  assert.deepEqual(agg.collectAggregateLogEntries('feedback-log.jsonl', { env, feedbackDir: store }).entries.map((e) => e.id), []);
});
