'use strict';

// 2026-11-30 field report: "Predicted workflow risk is elevated before execution. No explicit file blast radius
// detected" fired on routine calls and taught everyone to ignore warnings. Medium risk with nothing at stake is quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { isQuietSentinelWarn } = require('../scripts/gates-engine');

// A caller's own THUMBGATE_SENTINEL_VERBOSE must not decide these tests, and must survive them.
const savedVerbose = process.env.THUMBGATE_SENTINEL_VERBOSE;
delete process.env.THUMBGATE_SENTINEL_VERBOSE;
test.after(() => {
  if (savedVerbose === undefined) delete process.env.THUMBGATE_SENTINEL_VERBOSE;
  else process.env.THUMBGATE_SENTINEL_VERBOSE = savedVerbose;
});

const base = { decision: 'warn', band: 'medium', blastRadius: { affectedFiles: [] }, decisionControl: { reversibility: 'two_way_door' }, executionSurface: { shouldSandbox: false } };

test('a medium warning with no files, no one-way door and no blockers is quiet', () => {
  assert.equal(isQuietSentinelWarn(base), true);
});

test('high risk, files at stake, one-way doors, sandbox-worthy commands and denies still show', () => {
  assert.equal(isQuietSentinelWarn({ ...base, band: 'high' }), false);
  assert.equal(isQuietSentinelWarn({ ...base, blastRadius: { affectedFiles: ['src/a.js'] } }), false);
  assert.equal(isQuietSentinelWarn({ ...base, decisionControl: { reversibility: 'one_way_door' } }), false);
  assert.equal(isQuietSentinelWarn({ ...base, executionSurface: { shouldSandbox: true } }), false);
  assert.equal(isQuietSentinelWarn({ ...base, operationalIntegrity: { blockers: [{ message: 'x' }] } }), false);
  assert.equal(isQuietSentinelWarn({ ...base, decision: 'deny' }), false);
});

test('THUMBGATE_SENTINEL_VERBOSE=1 shows every warning', () => {
  process.env.THUMBGATE_SENTINEL_VERBOSE = '1';
  try { assert.equal(isQuietSentinelWarn(base), false); } finally { delete process.env.THUMBGATE_SENTINEL_VERBOSE; }
  assert.equal(isQuietSentinelWarn({ ...base, band: 'very_high' }), false);
});

test('a checkpoint that asks for a person is never quiet (Codex review on #5413)', () => {
  assert.equal(isQuietSentinelWarn({ ...base, decisionControl: { reversibility: 'reviewable', requiresHumanApproval: true } }), false);
  assert.equal(isQuietSentinelWarn({ ...base, actionProfile: { backgroundAgent: true, customerSystemAction: true } }), false);
});
