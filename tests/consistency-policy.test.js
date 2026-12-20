'use strict';
const assert = require('node:assert');
const { SETTINGS, FEW_SHOT, validateVerdict, parseVerdict, verdictPrompt } = require('../scripts/consistency-policy');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('verdict/classify/judge deterministic temp 0, structured, no prefill', () => {
  for (const k of ['verdict', 'classify', 'judge']) {
    assert.strictEqual(SETTINGS[k].temperature, 0);
    assert.strictEqual(SETTINGS[k].structuredOutput, true);
    assert.strictEqual(SETTINGS[k].prefill, false); // unsupported Claude 4.6+
  }
});
t('few-shot examples all schema-valid', () => {
  for (const e of FEW_SHOT) assert.strictEqual(validateVerdict(e.output).ok, true, JSON.stringify(e));
});
t('valid verdict parses', () => {
  const r = parseVerdict('{"verdict":"deny","gate":"g","reason":"r","evidenceTier":"Unknown"}');
  assert.strictEqual(r.ok, true);
});
t('preamble/prose rejected', () => {
  assert.strictEqual(parseVerdict('Sure! {"verdict":"allow","gate":"none","reason":"r","evidenceTier":"Unknown"}').ok, false);
});
t('extra/missing fields rejected', () => {
  assert.strictEqual(validateVerdict({ verdict: 'allow', gate: 'none', reason: 'r', evidenceTier: 'Unknown', extra: 1 }).ok, false);
  assert.strictEqual(validateVerdict({ verdict: 'allow' }).ok, false);
});
t('Verified without citation rejected; deny needs named gate', () => {
  assert.strictEqual(validateVerdict({ verdict: 'allow', gate: 'none', reason: 'r', evidenceTier: 'Verified' }).ok, false);
  assert.strictEqual(validateVerdict({ verdict: 'deny', gate: 'none', reason: 'r', evidenceTier: 'Unknown' }).ok, false);
});
t('prompt carries schema + examples + unknown rule', () => {
  const p = verdictPrompt();
  assert.ok(p.includes('additionalProperties') && p.includes('rm -rf') && p.includes('Unknown'));
});
console.log(`${n}/${n} pass`);
