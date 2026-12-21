'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { gateBlame, renderGateBlame, latestGateBlame } = require('../scripts/gate-blame');

const event = {
  gateId: 'tg-sec-persistence', decision: 'deny', toolName: 'Bash',
  message: 'LaunchAgent install blocked', source: 'kiro',
  timestamp: '2026-12-20T12:00:00Z',
};
const feedback = [
  { signal: 'down', gateId: 'tg-sec-persistence', timestamp: '2026-12-19T12:00:00Z', excerpt: 'agent installed a daemon without asking, key sk-abcdefgh12345678' },
  { signal: 'up', tags: ['tg-sec-persistence'], timestamp: '2026-12-20T11:00:00Z' },
  { signal: 'down', gateId: 'other-gate', timestamp: '2026-12-19T12:00:00Z' },
  { signal: 'down', gateId: 'tg-sec-persistence', timestamp: '2026-12-21T12:00:00Z' }, // after: excluded
];

test('links explicit + tagged feedback, excludes other gates and future signals', () => {
  const chain = gateBlame(event, feedback);
  assert.strictEqual(chain.counts.down, 1);
  assert.strictEqual(chain.counts.up, 1);
  assert.strictEqual(chain.agent, null); // never invented
  assert.ok(!JSON.stringify(chain).includes('sk-abcdefgh')); // redacted
});

test('renders ≤8 lines naming gate, decision, override state', () => {
  const out = renderGateBlame(gateBlame({ ...event, overridden: true }, feedback));
  assert.ok(out.split('\n').length <= 8);
  assert.match(out, /tg-sec-persistence → deny/);
  assert.match(out, /possible false positive/);
});

test('no feedback linked is stated honestly', () => {
  assert.match(renderGateBlame(gateBlame(event, [])), /none linked/);
  assert.strictEqual(gateBlame(null, []), null);
});

test('latestGateBlame picks newest deny/warn, skips allow', () => {
  const chain = latestGateBlame([
    { ...event, timestamp: '2026-12-18T00:00:00Z' },
    { ...event, decision: 'allow', timestamp: '2026-12-20T13:00:00Z' },
    { ...event, decision: 'warn', timestamp: '2026-12-20T12:30:00Z' },
  ], feedback);
  assert.strictEqual(chain.decision, 'warn');
});
