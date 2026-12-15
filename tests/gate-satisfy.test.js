'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-gate-satisfy-'));
const originalEnv = {
  THUMBGATE_STATE_DIR: process.env.THUMBGATE_STATE_DIR,
  THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
};
process.env.XDG_STATE_HOME = path.join(fixtureDir, 'state');
process.env.THUMBGATE_STATE_DIR = path.join(fixtureDir, 'state', 'thumbgate');
process.env.THUMBGATE_FEEDBACK_DIR = path.join(fixtureDir, 'feedback');

const { satisfyGate } = require('../scripts/gate-satisfy');

test.after(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

test('satisfyGate returns the positional condition and evidence with a timestamp', () => {
  const startedAt = Date.now();
  const record = satisfyGate('fixture_evidence_ready', 'Synthetic fixture evidence', { cwd: fixtureDir });
  assert.equal(record.gate, 'fixture_evidence_ready');
  assert.equal(record.satisfied, true);
  assert.equal(record.evidence, 'Synthetic fixture evidence');
  assert.equal(Number.isSafeInteger(record.timestamp), true);
  assert.ok(record.timestamp >= startedAt && record.timestamp <= Date.now());
});

test('satisfyGate rejects a missing condition ID', () => {
  for (const gateId of [undefined, null, '']) {
    assert.throws(() => satisfyGate(gateId), /gate ID is required/);
  }
});

test('satisfyGate rejects object-shaped condition input', () => {
  for (const gateId of [{}, { gate: 'fixture_evidence_ready', evidence: 'Synthetic fixture evidence' }]) {
    assert.throws(() => satisfyGate(gateId), /conditionId must be a string/);
  }
});
