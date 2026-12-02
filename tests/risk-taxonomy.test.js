'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const taxonomy = require(path.join(root, 'config', 'risk-taxonomy.json'));
const gatesFile = require(path.join(root, 'config', 'gates', 'default.json'));
const tolerance = require(path.join(root, 'config', 'risk-tolerance.json'));

const gates = Array.isArray(gatesFile) ? gatesFile : gatesFile.gates;
const levels = Object.keys(tolerance.tolerance);

test('every default gate maps to exactly one named risk', () => {
  const seen = new Map();
  for (const risk of taxonomy.risks) {
    for (const id of risk.gates) {
      assert.ok(!seen.has(id), `${id} is in both ${seen.get(id)} and ${risk.id}`);
      seen.set(id, risk.id);
    }
  }
  const gateIds = gates.map((g) => g.id);
  const unmapped = gateIds.filter((id) => !seen.has(id));
  assert.deepEqual(unmapped, [], `add these gates to config/risk-taxonomy.json: ${unmapped.join(', ')}`);
  const stale = [...seen.keys()].filter((id) => !gateIds.includes(id));
  assert.deepEqual(stale, [], `these mapped gates no longer exist: ${stale.join(', ')}`);
});

test('every risk has a model, indicators, a known severity and an owner', () => {
  const ids = new Set();
  for (const risk of taxonomy.risks) {
    assert.ok(!ids.has(risk.id), `duplicate risk id ${risk.id}`);
    ids.add(risk.id);
    for (const field of ['name', 'model', 'kri', 'kci']) {
      assert.ok(typeof risk[field] === 'string' && risk[field].length >= 20, `${risk.id}.${field} is missing or too short`);
    }
    assert.ok(levels.includes(risk.severity), `${risk.id} severity ${risk.severity} is not in risk-tolerance.json`);
    assert.ok(taxonomy.owners[risk.severity] && taxonomy.owners[risk.severity].owner, `no owner for ${risk.severity}`);
    assert.ok(risk.gates.length > 0, `${risk.id} has no gate`);
  }
});

test('every severity level has an owner and a review rule', () => {
  for (const level of levels) {
    const o = taxonomy.owners[level];
    assert.ok(o, `no owner entry for ${level}`);
    assert.ok(o.owner && o.role && o.review, `${level} owner entry is incomplete`);
  }
});

test('a critical risk is never controlled only by log or warn gates', () => {
  const action = new Map(gates.map((g) => [g.id, g.action]));
  for (const risk of taxonomy.risks.filter((r) => r.severity === 'critical')) {
    const strong = risk.gates.filter((id) => ['block', 'approve'].includes(action.get(id)));
    assert.ok(strong.length > 0, `${risk.id} has no blocking or approval gate`);
  }
});
