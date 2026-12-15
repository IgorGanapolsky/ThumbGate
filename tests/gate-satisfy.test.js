'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-satisfy-test-'));
process.env.THUMBGATE_STATE_DIR = dir;
process.env.HOME = dir;
process.env.USERPROFILE = dir;
delete process.env.THUMBGATE_SANDBOX_EVAL;

const { satisfyGate } = require('../scripts/gate-satisfy');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('satisfyGate returns and persists a record for a condition ID', () => {
  const result = satisfyGate('test-condition', 'test evidence', { cwd: dir });
  assert.equal(result.gate, 'test-condition');
  assert.equal(result.satisfied, true);
  assert.equal(result.evidence, 'test evidence');
  assert.equal(typeof result.timestamp, 'number');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'gate-state.json'), 'utf8'));
  assert.ok(Object.values(state.satisfiedByProject).some(
    (entries) => entries['test-condition']?.evidence === 'test evidence',
  ));
});

test('satisfyGate rejects missing and non-string condition IDs', () => {
  assert.throws(() => satisfyGate(), /gate ID is required/);
  assert.throws(() => satisfyGate({}), /conditionId must be a string/);
});
