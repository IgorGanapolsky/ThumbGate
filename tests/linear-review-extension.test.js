'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  RISK_LEVELS,
  buildOnBehalfOfPlugin,
  buildRiskScorePlugin,
  formatLinearExtensionComment,
  parseLinearExtensionComments,
  riskScoreFromThumbGateAudit,
} = require('../scripts/linear-review-extension');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'linear-review-extension.js');
const VALID_SHA = '0123456789abcdef0123456789abcdef01234567';

test('formats and round-trips combined riskScore + onBehalfOf Linear extension comment', () => {
  const comment = formatLinearExtensionComment({
    visible: true,
    plugins: [
      buildRiskScorePlugin({
        level: RISK_LEVELS.LOW,
        sha: VALID_SHA.toUpperCase(),
        override: true,
        explanations: ['Contained additive tooling with full test coverage'],
        areas: [
          { name: 'Verification', level: RISK_LEVELS.TYPICAL, explanation: 'Pending live Linear preview check' },
          { name: 'Rollback', level: RISK_LEVELS.LOW, explanation: 'Revert restores previous state cleanly' },
        ],
      }),
      buildOnBehalfOfPlugin({ agent: 'claude', model: 'claude-opus-4-6' }),
    ],
  });

  assert.ok(comment.startsWith('<!-- linear:extension '));
  assert.ok(comment.endsWith(' -->'));

  const parsed = parseLinearExtensionComments(`PR summary\n\n${comment}\n\nFooter`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].version, 1);
  assert.equal(parsed[0].visible, true);
  assert.equal(parsed[0].plugins.length, 2);
  assert.equal(parsed[0].plugins[0].sha, VALID_SHA);
  assert.equal(parsed[0].plugins[0].override, true);
  assert.equal(parsed[0].plugins[1].agent, 'claude');
});

test('strictly rejects unknown fields and out-of-spec values so Linear never drops scores', () => {
  assert.throws(
    () => buildRiskScorePlugin({ level: 2, extraField: 'nope' }),
    /unsupported field "extraField"/
  );
  assert.throws(
    () => buildRiskScorePlugin({ level: 2, areas: [{ name: 'Auth', level: 3, extra: 1 }] }),
    /unsupported field "extra"/
  );
  assert.throws(() => buildRiskScorePlugin({ level: 0 }), /integer between 1 and 4/);
  assert.throws(() => buildRiskScorePlugin({ level: 5 }), /integer between 1 and 4/);
  assert.throws(() => buildRiskScorePlugin({ level: 2.5 }), /integer between 1 and 4/);
  assert.throws(() => buildRiskScorePlugin({ level: 1, sha: 'short' }), /40-character hexadecimal/);
  assert.throws(
    () => buildRiskScorePlugin({ level: 1, explanations: Array(9).fill('x') }),
    /1 to 8 entries/
  );
  assert.throws(
    () => buildRiskScorePlugin({ level: 1, areas: [{ name: 'Line1\nLine2', level: 2 }] }),
    /single line/
  );
  assert.throws(
    () => buildRiskScorePlugin({ level: 1, areas: [{ name: 'a'.repeat(61), level: 2 }] }),
    /at most 60 characters/
  );
  assert.throws(
    () => buildOnBehalfOfPlugin({ agent: 'codex', model: 'm'.repeat(201) }),
    /at most 200 characters/
  );
});

test('escapes HTML comment breakout tokens safely while preserving parsed JSON values', () => {
  const comment = formatLinearExtensionComment({
    visible: true,
    plugins: [
      buildRiskScorePlugin({
        level: 2,
        explanations: ['Ensure --> and <!-- inside explanation cannot break HTML comments'],
      }),
    ],
  });

  const inner = comment.slice('<!-- linear:extension '.length, -' -->'.length);
  assert.equal(inner.includes('-->'), false);
  assert.equal(inner.includes('<!--'), false);

  const parsed = parseLinearExtensionComments(comment);
  assert.equal(parsed.length, 1);
  assert.equal(
    parsed[0].plugins[0].explanations[0],
    'Ensure --> and <!-- inside explanation cannot break HTML comments'
  );
});

test('maps ThumbGate audit reports into valid Linear riskScore levels', () => {
  const low = riskScoreFromThumbGateAudit(
    { blockedActions: 0, highFindings: 0, testsPassed: true, codeqlPassed: true, prLines: 120 },
    { sha: VALID_SHA }
  );
  assert.equal(low.level, RISK_LEVELS.LOW);
  assert.equal(low.sha, VALID_SHA);

  const veryHigh = riskScoreFromThumbGateAudit({
    gateLogicTouched: true,
    billingTouched: true,
    blockedActions: 2,
    highFindings: 1,
    testsPassed: false,
    codeqlPassed: false,
    prLines: 1050,
  });
  assert.equal(veryHigh.level, RISK_LEVELS.VERY_HIGH);
  assert.ok(veryHigh.areas.some((a) => a.name === 'Security Surface' && a.level === RISK_LEVELS.VERY_HIGH));
  assert.ok(veryHigh.areas.some((a) => a.name === 'Diff Size' && a.level === RISK_LEVELS.VERY_HIGH));

  const empty = riskScoreFromThumbGateAudit({});
  assert.equal(empty.level, RISK_LEVELS.TYPICAL);
  assert.ok(empty.areas.some((a) => a.name === 'ThumbGate Audit' && /unknown|missing/i.test(a.explanation)));
  assert.ok(empty.areas.some((a) => a.name === 'Verification' && /unknown|missing/i.test(a.explanation)));
  assert.equal(empty.explanations.some((e) => /verified with zero/i.test(e)), false);

  const partial = riskScoreFromThumbGateAudit({ blockedActions: 0, highFindings: 0, testsPassed: true });
  assert.equal(partial.level, RISK_LEVELS.TYPICAL);
  assert.ok(partial.areas.some((a) => a.name === 'Verification' && /CodeQL.*unknown/i.test(a.explanation)));

  const partialHigh = riskScoreFromThumbGateAudit({ highFindings: 1, testsPassed: true, codeqlPassed: true });
  assert.equal(partialHigh.level, RISK_LEVELS.VERY_HIGH);
  assert.ok(partialHigh.areas.some((a) => a.name === 'ThumbGate Audit' && /1 high-severity finding/.test(a.explanation) && /unknown/.test(a.explanation)));

  const partialBlocked = riskScoreFromThumbGateAudit({ blockedActions: 2, testsPassed: true, codeqlPassed: true });
  assert.equal(partialBlocked.level, RISK_LEVELS.HIGH);
  assert.ok(partialBlocked.areas.some((a) => a.name === 'ThumbGate Audit' && /2 blocked action/.test(a.explanation) && /unknown/.test(a.explanation)));
});

test('CLI emits valid linear:extension HTML comment and rejects invalid input', () => {
  const out = execFileSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--level', '2',
      '--sha', VALID_SHA,
      '--agent', 'codex',
      '--model', 'gpt-5',
      '--explanation', 'Checked locally',
      '--area', 'Verification:1:Unit tests passed',
      '--visible',
    ],
    { encoding: 'utf8' }
  ).trim();

  const parsed = parseLinearExtensionComments(out);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].visible, true);
  assert.equal(parsed[0].plugins[0].plugin, 'riskScore');
  assert.equal(parsed[0].plugins[1].plugin, 'onBehalfOf');
  assert.equal(parsed[0].plugins[1].agent, 'codex');

  assert.throws(() => {
    execFileSync(process.execPath, [SCRIPT_PATH, '--level', '9'], { stdio: 'pipe' });
  });
  assert.throws(() => {
    execFileSync(process.execPath, [SCRIPT_PATH, '--area'], { stdio: 'pipe' });
  });
});
