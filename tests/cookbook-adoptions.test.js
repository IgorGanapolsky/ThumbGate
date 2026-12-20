'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compilePolicy, parsePolicyText, evaluate } = require('../scripts/cookbook-policy-engine');
const { buildBatch, chunk, estimateCost, parseBatchResults } = require('../scripts/cookbook-message-batch');

test('policy: written policy compiles deterministically, same hash', () => {
  const text = 'deny: Bash command contains "rm -rf" -- destructive\nwarn: * url contains "prod" -- production';
  assert.equal(parsePolicyText(text).hash, parsePolicyText(text).hash);
  assert.throws(() => parsePolicyText('maybe block stuff'), /unparseable/);
});

test('policy: deny beats warn, verdict is auditable, no model called', () => {
  const p = parsePolicyText('deny: Bash command contains "rm -rf" -- destructive\nwarn: Bash command contains "rm" -- deletion');
  const v = evaluate(p, { tool: 'Bash', input: { command: 'rm -rf /tmp/x' } });
  assert.equal(v.verdict, 'deny');
  assert.deepEqual(v.matched, ['r1', 'r2']);
  assert.match(v.evidence.r1, /rm -rf/);
  assert.equal(v.modelCalled, false);
  assert.equal(evaluate(p, { tool: 'Read', input: { file_path: '/tmp/x' } }).verdict, 'allow');
});

test('policy: compile rejects bad rules before gate time', () => {
  assert.throws(() => compilePolicy([{ id: 'x', effect: 'deny', field: 'command', op: 'matches', value: '(' }]));
  assert.throws(() => compilePolicy([
    { id: 'x', effect: 'deny', field: 'command', op: 'contains', value: 'a' },
    { id: 'x', effect: 'warn', field: 'command', op: 'contains', value: 'b' },
  ]), /duplicate/);
});

const req = (id) => ({ id, model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'classify' }] });

test('batch: builds payload, rejects hot-path kinds and duplicates', () => {
  const b = buildBatch([req('a'), req('b')], { taskKind: 'eval' });
  assert.equal(b.count, 2);
  assert.equal(b.requests[0].params.max_tokens, 256);
  assert.throws(() => buildBatch([req('a')], { taskKind: 'irreversible' }), /not batchable/);
  assert.throws(() => buildBatch([req('a'), req('a')]), /duplicate/);
  assert.equal(chunk(new Array(25001).fill(0)).length, 3);
});

test('batch: 50% discount math and result parsing', () => {
  const c = estimateCost({ inputTokens: 1e6, outputTokens: 1e6, inputPerMTok: 1, outputPerMTok: 5 });
  assert.deepEqual([c.syncUsd, c.batchUsd, c.savedUsd], [6, 3, 3]);
  const r = parseBatchResults([
    JSON.stringify({ custom_id: 'a', result: { type: 'succeeded' } }),
    JSON.stringify({ custom_id: 'b', result: { type: 'errored' } }),
    JSON.stringify({ custom_id: 'c', result: { type: 'expired' } }),
  ].join('\n'));
  assert.deepEqual(r.counts, { succeeded: 1, errored: 1, expired: 1, canceled: 0 });
  assert.deepEqual(r.retryable, ['b']);
});
