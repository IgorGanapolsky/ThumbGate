const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { bandFor, ARTIFACT_CHAIN, validateIntent } = require('../scripts/sdlc-bands');
test('bands: tiers', () => {
  assert.equal(bandFor(10,10,2).action,'none');
  assert.equal(bandFor(13,10,2).action,'log');
  assert.equal(bandFor(15,10,2).action,'diagnose-readonly');
  assert.equal(bandFor(17,10,2).action,'pr-only');
  assert.equal(bandFor(NaN,10,2).band,'unknown');
});
test('artifact chain complete', () => assert.equal(ARTIFACT_CHAIN.length,6));
test('intent template validates', () => {
  const t = fs.readFileSync(path.join(__dirname,'..','intent','TEMPLATE.md'),'utf8');
  assert.deepEqual(validateIntent(t),[]);
});
test('sdlc doc covers six stages', () => {
  const d = fs.readFileSync(path.join(__dirname,'..','docs','AI-NATIVE-SDLC.md'),'utf8');
  for (const s of ['Plan','Design','Build','Test','Deploy','Maintain']) assert.ok(d.includes(s),s);
});
