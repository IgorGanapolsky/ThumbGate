'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { validate, checkRefs, stage, reserve, registry, verifyPublic, predecessor, loadSource, version } = require('../scripts/npm-stage-receipt');
const repo = 'IgorGanapolsky/ThumbGate', sha = 'a'.repeat(40), previousSha = 'b'.repeat(40);
const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_RUN_ID: '20',
  GITHUB_RUN_ATTEMPT: '1', ENABLED: 'true', VERSION: '1.2.3', NPM_TAG: 'latest', INTEGRITY: integrity,
  PREVIOUS_TAG: 'v1.2.1', PREVIOUS_SHA: previousSha, STAGING_RUN: '20' };
const pack = { name: 'thumbgate', version: env.VERSION, stageId: '0b53c960-7442-4d82-aa31-43a51ea91b7a', integrity };
const receipt = stage(env, () => JSON.stringify({ thumbgate: pack }));
const run = { repository: { full_name: repo }, path: receipt.workflow, head_branch: 'main', event: 'push', status: 'completed',
  conclusion: 'success', id: 20, run_attempt: 1, head_sha: sha };

test('paused, non-main and rerun paths perform no ref creation or npm submission', () => {
  let writes = 0;
  for (const override of [{ ENABLED: '' }, { GITHUB_REF: 'refs/heads/dev' }, { GITHUB_RUN_ATTEMPT: '2' }]) {
    for (const fn of [reserve, stage]) assert.throws(() => fn({ ...env, ...override }, () => writes++));
  }
  assert.equal(writes, 0);
  assert.throws(() => reserve(env, (...args) => {
    assert.equal(args[1], 'POST');
    throw new Error('422 ref already exists at same SHA');
  }), /422/);
  for (const v of ['1.0.0\nbad', 'v1.2.3', '1.2.3-01', '01.2.3']) assert.throws(() => version(v));
});

test('unconfirmed registry state never authorizes an upload', async () => {
  const check = (status, data) => registry('/1.2.3', true, async () => ({ status, json: () => data }));
  assert.equal(await check(404), null);
  for (const code of [401, 403, 429, 503, 200]) await assert.rejects(check(code, { name: 'other' }));
  await assert.rejects(registry('/1.2.3', true, async () => { throw new Error('timeout'); }));
});

test('stage submits once, declines an incomplete receipt and never passes token fallback', () => {
  let calls = 0;
  const submit = (exe, args, options) => {
    calls++;
    assert.equal(exe, 'npm');
    assert.deepEqual(args.slice(0, 3), ['stage', 'publish', '.']);
    assert(args.includes('--fetch-retries=0'));
    assert(!options.env.NODE_AUTH_TOKEN);
    throw new Error('lost acknowledgment');
  };
  assert.throws(() => stage({ ...env, NODE_AUTH_TOKEN: 'dummy' }, submit), /lost acknowledgment/);
  assert.equal(calls, 1);
  for (const delta of [{ name: 'other' }, { stageId: null }, { stageId: 'bad' }, { integrity: 'wrong' }, { version: '1.2.4' }]) {
    assert.throws(() => stage(env, () => JSON.stringify({ ...pack, ...delta })));
  }
});

test('source run must be successful and bound to the staged receipt and verified archive', () => {
  const expected = { version: env.VERSION, runId: '20' };
  for (const change of [{ conclusion: 'failure' }, { repository: { full_name: 'other' } }, { path: 'wrong' }, { id: 1 },
    { head_branch: 'dev' }, { head_sha: previousSha }, { run_attempt: 2 }]) {
    assert.throws(() => validate(receipt, expected, { ...run, ...change }));
  }
  assert.throws(() => validate({ ...receipt, state: 'paused' }, expected, run));
  for (const copies of [1, 2]) {
    const zip = execFileSync('python3', ['-Wignore', '-c', 'import io,sys,zipfile\nb=io.BytesIO(); z=zipfile.ZipFile(b,"w"); d=sys.stdin.read()\nfor i in range(' + copies + '): z.writestr("npm-stage-receipt.json",d)\nz.close();sys.stdout.buffer.write(b.getvalue())'], { input: JSON.stringify(receipt) });
    const a = { id: 1, name: 'npm-stage-1.2.3', size_in_bytes: zip.length, expired: false, digest: 'sha256:' + createHash('sha256').update(zip).digest('hex') };
    const api = p => p.endsWith('/zip') ? zip : JSON.stringify(p.endsWith('/20') ? run : { total_count: 1, artifacts: [a] });
    if (copies === 1) assert.deepEqual(loadSource(env, api), receipt);
    else assert.throws(() => loadSource(env, api));
    a.digest = 'wrong';
    assert.throws(() => loadSource(env, api), /digest/);
  }
});

test('an abandoned intermediate tag is excluded and changed public bytes, tags or predecessors block release', () => {
  const meta = { ...pack, gitHead: sha, dist: { integrity, shasum: 'a'.repeat(40), tarball: 'https://registry.npmjs.org/thumbgate/-/thumbgate-1.2.3.tgz' } };
  const doc = { versions: { '1.2.1': { gitHead: previousSha }, '1.2.3': meta }, 'dist-tags': { latest: '1.2.3' }, time: { '1.2.3': '2026-12-14' } };
  const command = (op, ...args) => {
    if (op === 'tag') return 'v1.2.1\nv1.2.2\nv1.2.3';
    if (op === 'describe') { assert(!args.includes('--match=v1.2.2')); return 'v1.2.1'; }
    if (op === 'show') return JSON.stringify(meta);
    return args[0].includes('1.2.1') ? previousSha : sha;
  };
  assert.deepEqual(predecessor(doc, sha, command), { previousTag: 'v1.2.1', previousSha });
  checkRefs(receipt, command);
  assert.equal(verifyPublic(receipt, doc).tarball, meta.dist.tarball);
  assert.throws(() => checkRefs(receipt, (op, ...args) => op === 'rev-parse' ? sha : command(op, ...args)), /tag moved/);
  for (const change of [{ integrity: 'wrong' }, { tag: 'next' }, { sha: previousSha }, { previousSha: sha }]) {
    assert.throws(() => verifyPublic({ ...receipt, ...change }, doc));
  }
});
