'use strict';

// Field report 28 Dec 2026: a block ran about 1,500 characters, and the model reads it again on every retry. A refusal keeps
// the reason, the way out, the one step that says what matched and the machine-readable hold line; the rest (gate id, layer
// and severity, policy source) stays in the gate log.
const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run from an empty folder: a refusal lists the files the current branch changed, and that list must not move the length.
const testRoot = path.join(__dirname, '..');
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-block-length-')));
const engine = require(path.join(testRoot, 'scripts', 'gates-engine'));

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
  assert.match(reason, /Write or Edit tool/, 'a file that only quotes a push has a way through');
});

test('a refusal does not restate the gate id, layer, severity or policy source', async () => {
  const reason = await refusal(PUSH);
  assert.doesNotMatch(reason, /• Gate force-push \[block\]/);
  assert.doesNotMatch(reason, /layer: Execution/);
  assert.doesNotMatch(reason, /Manual policy rule/);
});
