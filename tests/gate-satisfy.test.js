'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { satisfyGate } = require('../scripts/gate-satisfy');

test('satisfyGate returns and persists a record for a condition ID', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-satisfy-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = satisfyGate('test-condition', 'test evidence', {
    feedbackDir: dir, cwd: dir, projectKey: 'test-project',
  });
  assert.equal(result.gate, 'test-condition');
  assert.equal(result.satisfied, true);
  assert.equal(result.evidence, 'test evidence');
  assert.equal(typeof result.timestamp, 'number');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'gate-state.json'), 'utf8'));
  assert.equal(state.satisfiedByProject['test-project']['test-condition'].evidence, 'test evidence');
});

test('satisfyGate rejects a missing or non-string condition ID', () => {
  assert.throws(() => satisfyGate(), /gate ID is required/);
  assert.throws(() => satisfyGate({}), /conditionId must be a string/);
});
