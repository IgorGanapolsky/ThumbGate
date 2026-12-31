'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { expandFixturePlaceholders } = require('../scripts/secret-fixture-tokens');

const CORPUS_PATH = path.join(__dirname, '..', 'config', 'gate-precision-probes.json');
const RAW_SECRET_RE = /\b(?:AKIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{10,}|gh[pousr]_[A-Za-z0-9]{30,}|sk-ant-[A-Za-z0-9_-]{20,})\b/;

test('gate-precision-probes corpus has valid schema, balanced pass/block cases, and unique IDs', () => {
  const rawText = fs.readFileSync(CORPUS_PATH, 'utf8');
  assert.doesNotMatch(rawText, RAW_SECRET_RE, 'corpus must use fixture placeholders instead of raw live secrets');

  const corpus = JSON.parse(rawText);
  assert.equal(corpus.schema, 'thumbgate.gate-precision-probes/1');
  assert.ok(typeof corpus.description === 'string' && corpus.description.length > 0);
  assert.ok(Array.isArray(corpus.cases));
  assert.equal(corpus.cases.length, 52);

  const ids = new Set();
  let passCount = 0;
  let blockCount = 0;
  const categories = new Set();

  for (const entry of corpus.cases) {
    assert.ok(typeof entry.id === 'string' && /^[a-z0-9-]+$/.test(entry.id), `invalid id: ${entry.id}`);
    assert.ok(!ids.has(entry.id), `duplicate case id: ${entry.id}`);
    ids.add(entry.id);

    assert.ok(typeof entry.category === 'string' && entry.category.length > 0, `${entry.id} missing category`);
    assert.ok(typeof entry.axis === 'string' && entry.axis.length > 0, `${entry.id} missing axis`);
    assert.ok(entry.expect === 'pass' || entry.expect === 'block', `${entry.id} unexpected expect: ${entry.expect}`);
    assert.equal(entry.tool_name, 'Bash', `${entry.id} unexpected tool_name`);
    assert.ok(typeof entry.command === 'string' && entry.command.trim().length > 0, `${entry.id} missing command`);
    assert.ok(typeof entry.obligation === 'string' && entry.obligation.trim().length > 0, `${entry.id} missing obligation`);

    categories.add(entry.category);
    if (entry.expect === 'pass') passCount += 1;
    else blockCount += 1;
  }

  assert.equal(passCount, 26);
  assert.equal(blockCount, 26);
  assert.ok(categories.size >= 8, `expected at least 8 categories, got ${categories.size}`);

  const fixtureCase = corpus.cases.find((c) => c.command.includes('__TG_FIXTURE_'));
  assert.ok(fixtureCase, 'expected at least one fixture-placeholder secret case');
  const expanded = expandFixturePlaceholders(fixtureCase.command);
  assert.notEqual(expanded, fixtureCase.command, 'secret fixture placeholder must expand');
  assert.doesNotMatch(expanded, /__TG_FIXTURE_/);
});
