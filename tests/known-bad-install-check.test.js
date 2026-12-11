'use strict';
// Opt-in, warn-only check against a local advisory list, and the OSV sync that fills it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateKnownBadInstall, installedPackages } = require('../scripts/known-bad-install-check');
const { lockfilePackages, buildAdvisories } = require('../scripts/advisories-sync');

function workdir(packages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-adv-'));
  fs.mkdirSync(path.join(dir, '.thumbgate'));
  fs.writeFileSync(path.join(dir, '.thumbgate', 'advisories.json'), JSON.stringify({ packages }));
  return dir;
}
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const ON = { THUMBGATE_ADVISORY_INSTALLS: '1' };
const LIST = [
  { ecosystem: 'npm', name: 'left-pad', versions: ['1.0.0'], id: 'GHSA-test-1' },
  { ecosystem: 'npm', name: '@scope/evil', allVersions: true, id: 'GHSA-test-2' },
  { ecosystem: 'PyPI', name: 'Some_Pkg', versions: ['2.0.1'], id: 'PYSEC-test' },
];

test('off by default, even with a matching list', () => {
  const cwd = workdir(LIST);
  assert.equal(evaluateKnownBadInstall(bash('npm install left-pad@1.0.0'), { env: {}, cwd }), null);
});

test('warns on a pinned listed version, not on another version or an unpinned install', () => {
  const cwd = workdir(LIST);
  const hit = evaluateKnownBadInstall(bash('npm install --save left-pad@1.0.0 && echo ok'), { env: ON, cwd });
  assert.equal(hit.decision, 'warn');
  assert.equal(hit.gate, 'known-bad-install');
  assert.match(hit.message, /left-pad@1\.0\.0.*GHSA-test-1/);
  assert.equal(evaluateKnownBadInstall(bash('npm install left-pad@1.0.1'), { env: ON, cwd }), null);
  assert.equal(evaluateKnownBadInstall(bash('npm install left-pad'), { env: ON, cwd }), null);
});

test('allVersions flags any install, scoped names and pip pins work', () => {
  const cwd = workdir(LIST);
  assert.ok(evaluateKnownBadInstall(bash('pnpm add @scope/evil'), { env: ON, cwd }));
  assert.ok(evaluateKnownBadInstall(bash('pip install some-pkg==2.0.1'), { env: ON, cwd }));
  assert.equal(evaluateKnownBadInstall(bash('pip install some-pkg==2.0.2'), { env: ON, cwd }), null);
});

test('reads the list from the input cwd, not the process directory', () => {
  const cwd = workdir(LIST);
  const previous = process.env.THUMBGATE_ADVISORY_INSTALLS;
  process.env.THUMBGATE_ADVISORY_INSTALLS = '1';
  try {
    assert.ok(evaluateKnownBadInstall({ ...bash('npm install left-pad@1.0.0'), cwd }));
  } finally {
    if (previous === undefined) delete process.env.THUMBGATE_ADVISORY_INSTALLS; else process.env.THUMBGATE_ADVISORY_INSTALLS = previous;
  }
});

test('ignores non-shell tools, non-install commands and a missing list', () => {
  const cwd = workdir(LIST);
  assert.equal(evaluateKnownBadInstall({ tool_name: 'Edit', tool_input: { command: 'npm install left-pad@1.0.0' } }, { env: ON, cwd }), null);
  assert.equal(evaluateKnownBadInstall(bash('echo left-pad@1.0.0'), { env: ON, cwd }), null);
  assert.equal(evaluateKnownBadInstall(bash('npm install left-pad@1.0.0'), { env: ON, cwd: os.tmpdir() }), null);
});

test('install parser reads versions and skips flags', () => {
  assert.deepEqual(installedPackages('npm i -D foo@1.2.3 @a/b@2.0.0 bar'), [
    { ecosystem: 'npm', name: 'foo', version: '1.2.3' },
    { ecosystem: 'npm', name: '@a/b', version: '2.0.0' },
    { ecosystem: 'npm', name: 'bar', version: null },
  ]);
});

test('sync reads a lockfile, asks OSV and groups affected versions; the gate path never imports the network', async () => {
  const lock = { packages: { '': { version: '1.0.0' }, 'node_modules/left-pad': { version: '1.0.0' }, 'node_modules/a/node_modules/left-pad': { version: '1.1.0' }, 'node_modules/ok': { version: '3.0.0' } } };
  const pkgs = lockfilePackages(lock);
  assert.equal(pkgs.length, 3);
  const seen = [];
  const advisories = await buildAdvisories(pkgs, {
    query: async (body) => { seen.push(body); return { results: body.queries.map((q) => ({ vulns: q.package.name === 'left-pad' ? [{ id: `GHSA-${q.version}` }] : [] })) }; },
  });
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify(seen[0]).includes(os.tmpdir()), 'only names and versions are sent');
  assert.deepEqual(advisories, [{ ecosystem: 'npm', name: 'left-pad', versions: ['1.0.0', '1.1.0'], id: 'GHSA-1.0.0, GHSA-1.1.0' }]);
  assert.ok(!/https?\.request|require\('https'\)/.test(fs.readFileSync(path.join(__dirname, '../scripts/known-bad-install-check.js'), 'utf8')));
});
