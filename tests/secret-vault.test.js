'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..');
const load = () => import('../.github/scripts/vault.mjs');
const flow = (name) => yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8'));

function capture(fn) {
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try { fn(); } finally { process.stdout.write = original; }
  return lines.join('');
}

function fakeVault(initial) {
  const state = { json: initial, adds: 0 };
  state.run = (args, input) => {
    if (args[2] === 'access') {
      if (state.json === null) throw Object.assign(new Error('x'), { stderr: 'NOT_FOUND: no versions' });
      return state.json;
    }
    state.adds += 1; state.json = input; return '';
  };
  return state;
}

test('copy saves GitHub values, keeps what is only in the vault, and prints no value', async () => {
  const { main } = await load();
  const vault = fakeVault(JSON.stringify({ STRIPE_WEBHOOK_SECRET: 'only-in-vault', STRIPE_PRICE_ID: 'old' }));
  const env = { STRIPE_SECRET_KEY: 'value-one', STRIPE_PRICE_ID: 'value-two', UNRELATED: 'value-three' };
  const out = capture(() => main(['copy', 'tg-payments'], env, vault.run));
  assert.deepEqual(JSON.parse(vault.json), { STRIPE_WEBHOOK_SECRET: 'only-in-vault', STRIPE_PRICE_ID: 'value-two', STRIPE_SECRET_KEY: 'value-one' });
  assert.doesNotMatch(out, /value-(one|two|three)|only-in-vault/);
  assert.match(out, /STRIPE_SECRET_KEY: changed/);
  capture(() => main(['copy', 'tg-payments'], env, vault.run));
  assert.equal(vault.adds, 1, 'a second run adds no version, so the free tier holds');
});

test('check never writes, and an empty vault is not an error', async () => {
  const { main } = await load();
  const vault = fakeVault(null);
  const out = capture(() => main(['check', 'tg-payments'], { STRIPE_SECRET_KEY: 'value-one' }, vault.run));
  assert.equal(vault.adds, 0);
  assert.match(out, /STRIPE_PRICE_ID: missing/);
});

test('a refused read stops the run instead of overwriting the bundle, and does not echo output', async () => {
  const { main } = await load();
  const calls = [];
  const run = (args) => { calls.push(args[2]); throw Object.assign(new Error('x'), { stderr: 'PERMISSION_DENIED value-one' }); };
  assert.throws(() => main(['copy', 'tg-payments'], { STRIPE_SECRET_KEY: 'value-one' }, run), (e) => /permission denied/.test(e.message) && !/value-one/.test(e.message));
  assert.deepEqual(calls, ['access']);
});

test('read masks the value before handing it on, and refuses a name from another bundle', async () => {
  const { main } = await load();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-')), 'out');
  const vault = fakeVault(JSON.stringify({ STRIPE_SECRET_KEY: 'value-one' }));
  const out = capture(() => main(['read', 'tg-payments', 'STRIPE_SECRET_KEY'], { GITHUB_OUTPUT: file }, vault.run));
  assert.equal(out.indexOf('::add-mask::value-one'), 0);
  assert.equal(out.split('value-one').length, 2, 'only the mask command carries the value');
  assert.equal(fs.readFileSync(file, 'utf8'), 'STRIPE_SECRET_KEY=value-one\n');
  assert.throws(() => capture(() => main(['read', 'tg-payments', 'GH_PAT'], { GITHUB_OUTPUT: file }, vault.run)), /not part of/);
});

test('the workflow runs by hand on main, offers every bundle and passes every name', async () => {
  const { BUNDLES } = await load();
  const doc = flow('secret-vault.yml');
  assert.deepEqual(Object.keys(doc.on), ['workflow_dispatch']);
  assert.deepEqual(doc.permissions, { contents: 'read', 'id-token': 'write' });
  assert.match(doc.jobs.vault.if, /refs\/heads\/main/);
  assert.deepEqual(doc.on.workflow_dispatch.inputs.bundle.options, Object.keys(BUNDLES));
  assert.ok(Object.keys(BUNDLES).length <= 6, 'six active versions are free');
  const env = doc.jobs.vault.steps.at(-1).env;
  for (const name of Object.values(BUNDLES).flat()) assert.equal(env[name], `\${{ secrets.${name} }}`);
});
