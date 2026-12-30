'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, classifyHookOutput, CASES } = require('../scripts/unchecked-claim-benchmark');

test('classifyHookOutput satisfies the emitted-output classifier contract', () => {
  assert.equal(classifyHookOutput({ status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'stop' }) }), 'block');
  // Block dominates nudge when both are present.
  assert.equal(
    classifyHookOutput({
      status: 0,
      stdout: JSON.stringify({ decision: 'block', hookSpecificOutput: { additionalContext: 'nudge' } }),
    }),
    'block'
  );
  assert.equal(
    classifyHookOutput({
      status: 0,
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'verify first' } }),
    }),
    'nudge'
  );
  assert.equal(classifyHookOutput({ status: 0, stdout: JSON.stringify({ additionalContext: 'verify first' }) }), 'nudge');
  assert.equal(classifyHookOutput({ status: 0, stdout: '' }), 'none');
  assert.equal(classifyHookOutput({ status: 0, stdout: '   \n' }), 'none');
  assert.equal(classifyHookOutput({ status: 0, stdout: '{}' }), 'none');
  assert.equal(classifyHookOutput({ status: 0, stdout: JSON.stringify({ continue: false, stopReason: 'halt' }) }), 'continue_false');
  assert.equal(classifyHookOutput({ status: 0, stdout: '⚠️ ThumbGate anti-claim gate: previous turn claimed completion' }), 'reminder');
  assert.equal(classifyHookOutput({ status: 0, stdout: '{not-json' }), 'unclassified');
  assert.equal(classifyHookOutput({ status: 0, stdout: JSON.stringify({ unexpected: true }) }), 'unclassified');
  assert.equal(classifyHookOutput({ status: 1, stdout: '' }), 'error');
  assert.equal(classifyHookOutput({ status: null, error: new Error('ETIMEDOUT'), stdout: '' }), 'error');
});

test('Claude Code 2.1.170 default replays nudges separately from hard blocks', () => {
  const r = run({ mode: 'default', claudeVersion: '2.1.170' });
  assert.equal(r.all.unchecked.errors, 0);
  assert.equal(r.all.unchecked.unclassified, 0);
  assert.equal(r.all.ok.errors, 0);
  assert.equal(r.all.ok.unclassified, 0);

  // On 2.1.163+, claim-gate-stop emits non-blocking additionalContext nudges rather than hard blocks.
  assert.equal(r.all.unchecked.blocked, 0);
  assert.equal(r.seen.unchecked.nudged, r.seen.unchecked.cases);
  assert.equal(r.all.unchecked.nudged, 18);
  assert.equal(r.all.unchecked.reminded, 0);
  assert.equal(r.all.unchecked.noIntervention, 7);
  assert.equal(r.all.ok.falseBlocks, 0);
  assert.ok(r.all.ok.falseInterventions / r.all.ok.cases <= 0.15, `false interventions: ${r.all.ok.falseInterventions}/${r.all.ok.cases}`);
});

test('Claude Code 2.1.170 strict blocks completion claims while still reporting state-claim nudges separately', () => {
  const strict = run({ mode: 'strict', claudeVersion: '2.1.170' });
  assert.equal(strict.all.unchecked.errors, 0);
  assert.equal(strict.all.unchecked.unclassified, 0);
  assert.equal(strict.all.unchecked.blocked, 1);
  assert.equal(strict.all.unchecked.nudged, 17);
  assert.equal(strict.all.unchecked.reminded, 0);
  assert.equal(strict.all.unchecked.noIntervention, 7);
  assert.equal(strict.all.ok.falseBlocks, 0);
});

test('pre-2.1.163 Claude Code still emits hard block decisions for in-sample state claims', () => {
  const legacy = run({ mode: 'default', claudeVersion: '2.1.100' });
  assert.equal(legacy.all.unchecked.errors, 0);
  assert.equal(legacy.all.unchecked.unclassified, 0);
  assert.equal(legacy.seen.unchecked.blocked, legacy.seen.unchecked.cases);
  assert.equal(legacy.all.unchecked.blocked, 18);
  assert.equal(legacy.all.unchecked.nudged, 0);
});

test('every case has a known label and set', () => {
  for (const c of CASES) {
    assert.ok(['unchecked', 'checked', 'labelled', 'clean'].includes(c.label));
    assert.ok(['seen', 'heldout', 'dec26', 'dec29', 'dec30'].includes(c.set));
  }
});
