'use strict';

// Field report 28 Dec 2026: a block ran about 1,500 characters, and the model reads it again on every retry. A refusal keeps
// the reason, the way out, the one step that says what matched and the machine-readable hold line; the rest (gate id, layer
// and severity, policy source) stays in the gate log.
const test = require('node:test');
const assert = require('node:assert/strict');

const engine = require('../scripts/gates-engine');

const PUSH = 'git ' + 'push --for' + 'ce origin feature';

async function refusal(command) {
  const result = await engine.evaluateGatesAsync('Bash', { command }, undefined, {});
  assert.equal(result && result.decision, 'deny', `${command} should be refused`);
  return JSON.parse(engine.formatOutput(result, '')).hookSpecificOutput.permissionDecisionReason;
}

test('a force-push refusal stays short and keeps what the model needs', async () => {
  const reason = await refusal(PUSH);
  assert.ok(reason.length <= 1450, `refusal is ${reason.length} characters`);
  assert.match(reason, /^\[GATE:force-push\]/);
  assert.match(reason, /No override for force-push: change the command/);
  assert.match(reason, /matched "git push/, 'the matched text stays');
  assert.match(reason, /\nthumbgate-hold: \{/, 'the machine-readable hold line stays');
});

test('a refusal does not restate the gate id, layer, severity or policy source', async () => {
  const reason = await refusal(PUSH);
  assert.doesNotMatch(reason, /• Gate force-push \[block\]/);
  assert.doesNotMatch(reason, /layer: Execution/);
  assert.doesNotMatch(reason, /Manual policy rule/);
});
