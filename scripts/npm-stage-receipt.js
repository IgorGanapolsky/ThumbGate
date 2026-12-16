'use strict';
// CI-only. Everything needed to validate a dispatch must work before npm ci.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { strict: assert } = require('node:assert');
const repo = 'IgorGanapolsky/ThumbGate';
const workflow = '.github/workflows/publish-npm.yml';
const positive = /^[1-9]\d{0,15}$/;
const versionRE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*)\.)*(?:0|[1-9]\d*|\d*[a-zA-Z-][\da-zA-Z-]*))?$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (...args) => execFileSync('gh', ['api', ...args], { maxBuffer: 1024 * 1024 });
const file = name => join(process.env.RUNNER_TEMP, name);
const outputs = fields => {
  for (const [key, value] of Object.entries(fields)) {
    assert(!/[\r\n]/.test(String(value)), 'invalid output');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
  }
};
function version(v) {
  assert(typeof v === 'string' && v.length < 128 && versionRE.test(v), 'invalid release version');
  return v;
}
function checkAttempt(env) {
  assert.equal(env.GITHUB_REPOSITORY, repo);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.ENABLED, 'true', 'staging paused');
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1', 'do not retry a staging run');
}
function validate(r, expected, run) {
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.repository, repo);
  assert.equal(r.workflow, workflow);
  assert.equal(r.state, 'staged');
  assert.equal(r.operation, 'stage');
  assert.equal(r.package, 'thumbgate');
  assert.equal(version(r.version), version(expected.version));
  assert.equal(r.tag, r.version.includes('-') ? 'next' : 'latest');
  assert.match(r.stageId, uuid);
  assert.match(r.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  assert.match(r.sha, /^[0-9a-f]{40}$/);
  assert.match(r.previousSha, /^[0-9a-f]{40}$/);
  assert.notEqual(r.previousSha, r.sha);
  assert.notEqual(r.previousTag, 'v' + r.version);
  assert.equal('v' + version(r.previousTag.slice(1)), r.previousTag);
  assert.match(r.runId, positive);
  assert.equal(r.runId, expected.runId);
  assert.equal(r.runAttempt, '1');
  if (run) {
    assert.equal(run.repository.full_name, repo);
    assert.equal(run.path, workflow);
    assert.equal(run.head_branch, 'main');
    assert(['push', 'workflow_dispatch'].includes(run.event));
    assert.equal(run.status, 'completed');
    assert.equal(run.conclusion, 'success');
    assert.equal(String(run.id), r.runId);
    assert.equal(String(run.run_attempt), r.runAttempt);
    assert.equal(run.head_sha, r.sha);
  }
  return r;
}
async function registry(suffix = '', allow404 = false, fetchImpl = fetch) {
  const res = await fetchImpl('https://registry.npmjs.org/thumbgate' + suffix,
    { signal: AbortSignal.timeout(30000), redirect: 'error', headers: { accept: 'application/json' } });
  if (allow404 && res.status === 404) return null;
  assert.equal(res.status, 200, 'registry unavailable');
  const doc = await res.json();
  assert.equal(doc.name, 'thumbgate');
  if (suffix) assert.equal(doc.version, suffix.slice(1));
  return doc;
}
function predecessor(doc, sha, command = git) {
  // A version tag alone can identify an abandoned stage. Only public history counts.
  const candidates = command('tag', '--merged', sha, '--list', 'v*').split('\n').filter(tag => {
    if (!/^v/.test(tag) || !versionRE.test(tag.slice(1))) return false;
    const published = doc.versions[tag.slice(1)]?.gitHead;
    return published && published !== sha && published === command('rev-parse', tag + '^{commit}');
  });
  assert(candidates.length, 'no confirmed public predecessor');
  const previousTag = command('describe', '--tags', '--abbrev=0', ...candidates.map(t => '--match=' + t), sha);
  assert(candidates.includes(previousTag));
  return { previousTag, previousSha: doc.versions[previousTag.slice(1)].gitHead };
}
function checkRefs(r, command = git) {
  command('merge-base', '--is-ancestor', r.sha, 'origin/main');
  command('merge-base', '--is-ancestor', r.previousSha, r.sha);
  for (const [tag, sha] of [['v' + r.version, r.sha], ['npm-stage-v' + r.version, r.sha], [r.previousTag, r.previousSha]]) {
    assert.equal(command('rev-parse', 'refs/tags/' + tag + '^{commit}'), sha, 'tag moved: ' + tag);
  }
  const pkg = JSON.parse(command('show', r.sha + ':package.json'));
  assert.equal(pkg.name, 'thumbgate');
  assert.equal(pkg.version, r.version);
}
function verifyPublic(r, doc) {
  const p = doc.versions[r.version];
  assert.equal(p.name, 'thumbgate');
  assert.equal(p.version, r.version);
  assert.equal(p.gitHead, r.sha);
  assert.equal(p.dist.integrity, r.integrity);
  assert.equal(doc['dist-tags'][r.tag], r.version);
  assert.equal(doc.versions[r.previousTag.slice(1)].gitHead, r.previousSha);
  assert.match(p.dist.shasum, /^[a-f0-9]{40}$/);
  assert.equal(p.dist.tarball, 'https://registry.npmjs.org/thumbgate/-/thumbgate-' + r.version + '.tgz');
  assert(Number.isFinite(Date.parse(doc.time[r.version])));
  return { shasum: p.dist.shasum, tarball: p.dist.tarball, published_at: doc.time[r.version] };
}
function readArchive(bytes, digest) {
  assert(bytes.length <= 1048576);
  assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), digest, 'receipt digest mismatch');
  const output = execFileSync('python3', ['-c', [
    'import io,sys,zipfile',
    'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
    'f, = z.infolist()',
    'if f.filename != "npm-stage-receipt.json" or f.file_size > 32768 or f.flag_bits & 1: sys.exit(1)',
    'sys.stdout.buffer.write(z.read(f))',
  ].join('\n')], { input: bytes, maxBuffer: 32768, stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(output);
}
function loadSource(env, api = gh) {
  const runId = env.STAGING_RUN;
  assert.match(runId, positive);
  const v = version(env.VERSION);
  const base = 'repos/' + repo + '/actions/';
  const path = base + 'runs/' + runId;
  const run = JSON.parse(api(path));
  const list = JSON.parse(api(path + '/artifacts?per_page=100'));
  assert.equal(list.total_count, list.artifacts.length);
  assert(list.total_count <= 100);
  const matches = list.artifacts.filter(a => a.name === 'npm-stage-' + v);
  assert.equal(matches.length, 1);
  const [a] = matches;
  assert.equal(a.expired, false);
  assert.match(String(a.id), positive);
  assert(a.size_in_bytes > 0 && a.size_in_bytes <= 1048576);
  const receipt = readArchive(api(base + 'artifacts/' + a.id + '/zip'), a.digest);
  return validate(receipt, { runId, version: v }, run);
}
function reserve(env, api = gh) {
  checkAttempt(env);
  const ref = 'refs/tags/npm-stage-v' + version(env.VERSION);
  // Create only. GitHub rejects an existing ref even if the SHA is identical.
  const result = JSON.parse(api('--method', 'POST', 'repos/' + repo + '/git/refs',
    '-f', 'ref=' + ref, '-f', 'sha=' + env.GITHUB_SHA));
  assert.equal(result.ref, ref);
  assert.equal(result.object.sha, env.GITHUB_SHA);
  assert.equal(result.object.type, 'commit');
}
function stage(env, submit = execFileSync) {
  checkAttempt(env);
  const v = version(env.VERSION);
  assert.equal(env.NPM_TAG, v.includes('-') ? 'next' : 'latest');
  const config = { ...env };
  delete config.NODE_AUTH_TOKEN;
  delete config.NPM_TOKEN;
  const output = submit('npm', ['stage', 'publish', '.', '--tag', env.NPM_TAG, '--provenance',
    '--json', '--ignore-scripts', '--fetch-retries=0'], { env: config, maxBuffer: 16 * 1024 * 1024 });
  const result = JSON.parse(output);
  const p = result.thumbgate || result;
  assert.equal(p.name, 'thumbgate');
  assert.equal(p.integrity, env.INTEGRITY, 'staged bytes differ from preflight');
  assert.equal(p.version, v);
  return validate({ schemaVersion: 1, state: 'staged', operation: 'stage', package: 'thumbgate', version: v,
    tag: env.NPM_TAG, sha: env.GITHUB_SHA, integrity: env.INTEGRITY, stageId: p.stageId,
    previousTag: env.PREVIOUS_TAG, previousSha: env.PREVIOUS_SHA, repository: repo, workflow,
    runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT }, { runId: env.GITHUB_RUN_ID, version: v });
}
async function main(op, env) {
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_REPOSITORY, repo);
  if (op === 'source' || op === 'public') {
    const r = loadSource(env);
    checkRefs(r);
    if (op === 'source') return outputs({ sha: r.sha, previous: r.previousTag });
    assert.equal(git('rev-parse', 'HEAD'), r.sha);
    const fields = verifyPublic(r, await registry());
    outputs(fields);
    fs.writeFileSync('thumbgate-' + r.version + '-published.json', JSON.stringify({ ...r, ...fields, state: 'published' }));
    return;
  }
  const v = version(env.VERSION);
  if (op === 'presence') return outputs({ published: Boolean(await registry('/' + v, true)) });
  if (op === 'preflight') {
    const [pack] = JSON.parse(fs.readFileSync(file('pack.json')));
    assert.equal(pack.name, 'thumbgate');
    assert.equal(pack.version, v);
    assert.equal(pack.filename, 'thumbgate-' + v + '.tgz');
    const integrity = 'sha512-' + createHash('sha512').update(fs.readFileSync(file(pack.filename))).digest('base64');
    assert.equal(integrity, pack.integrity);
    return outputs({ integrity, ...predecessor(await registry(), env.GITHUB_SHA) });
  }
  checkAttempt(env);
  assert.equal(git('rev-parse', 'HEAD'), env.GITHUB_SHA);
  if (op === 'guard') return;
  if (op === 'reserve') {
    assert.equal(git('rev-parse', 'refs/tags/v' + v + '^{commit}'), env.GITHUB_SHA);
    reserve(env);
    fs.writeFileSync(file('intent.json'), JSON.stringify({ state: 'reserved', version: v, sha: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID, integrity: env.INTEGRITY, tag: env.NPM_TAG }));
    return;
  }
  assert.equal(op, 'stage');
  assert.equal(git('rev-parse', 'refs/tags/npm-stage-v' + v + '^{commit}'), env.GITHUB_SHA);
  const r = stage(env);
  fs.writeFileSync(file('npm-stage-receipt.json'), JSON.stringify(r));
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
    '## Awaiting maintainer review and 2FA',
    'Wait for this run to succeed. Inspect with npm stage view ' + r.stageId + ' and npm stage download ' + r.stageId + '.',
    'Check thumbgate@' + v + ', tag ' + r.tag + ', stage ID and downloaded SHA512 against ' + r.integrity + '.',
    'Immediately check npm view thumbgate dist-tags. Reject a superseded stage. Approve only a newer, matching candidate in npm.',
    'Owner command after review only — npm stage approve ' + r.stageId, '',
  ].join('\n'));
}
module.exports = { validate, checkRefs, verifyPublic, loadSource, readArchive, predecessor, registry, reserve, stage, version };
if (require.main === module) main(process.argv[2], process.env).catch(err => {
  console.error('Release stopped:', err.message);
  process.exitCode = 1;
});
