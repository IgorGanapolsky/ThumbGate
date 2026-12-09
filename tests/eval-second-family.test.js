'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractLabels, crossAgreement, labelWithSecondFamily } = require('../scripts/eval-second-family.js');
const { caseId } = require('../scripts/eval-blind-labels.js');

const cases = fs.readFileSync(path.join(__dirname, '..', 'evals', 'gate-decisions.golden.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('extractLabels tolerates prose around JSON and drops invalid verdicts', () => {
  assert.deepStrictEqual(extractLabels('Sure: {"labels":{"a":"ALLOW","b":"maybe"}} done'), { a: 'allow' });
  assert.deepStrictEqual(extractLabels('no json'), {});
});

test('crossAgreement compares only shared ids', () => {
  assert.deepStrictEqual(crossAgreement({ a: 'allow', b: 'warn' }, { a: 'allow', b: 'block', c: 'ask' }), { compared: 2, exactAgreement: 0.5 });
});

test('credential-free dry run reports provider none instead of throwing', async () => {
  const dry = await labelWithSecondFamily({ cases, send: false, env: {}, fetchImpl: () => { throw new Error('must not call'); } });
  assert.deepStrictEqual(dry.plan, { provider: 'none', model: '', sent: false });
});

test('dry run sends nothing; send batches the whole packet through the model', async () => {
  const env = { OPENROUTER_API_KEY: 'test' };
  const dry = await labelWithSecondFamily({ cases, send: false, env, fetchImpl: () => { throw new Error('must not call'); } });
  assert.strictEqual(dry.plan.sent, false);
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    const ids = JSON.parse(init.body).messages[0].content.match(/"n":(\d+)/g).map((s) => s.slice(4));
    const labels = Object.fromEntries(ids.map((id) => [id, 'allow']));
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ labels }) } }] }) };
  };
  const res = await labelWithSecondFamily({ cases, send: true, env, fetchImpl });
  assert.ok(calls >= 2);
  assert.strictEqual(Object.keys(res.labels).length, cases.length);
  assert.ok(cases.every((c) => caseId(c.toolName, c.command) in res.labels));
});

test('extractLabels falls back to line-format replies', () => {
  assert.deepStrictEqual(extractLabels('0: allow\n1 - BLOCK\n"2": "warn"'), { 0: 'allow', 1: 'block', 2: 'warn' });
});
