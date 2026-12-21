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
  { signal: 'down', gateId: 'tg-sec-persistence', timestamp: '2026-12-19T12:00:00Z', excerpt: 'agent installed a daemon without asking, key sk-abcdefgh1234567890abcd' },
  { signal: 'up', tags: ['tg-sec-persistence'], timestamp: '2026-12-20T11:00:00Z' },
  { signal: 'down', gateId: 'other-gate', timestamp: '2026-12-19T12:00:00Z' },
  { signal: 'down', gateId: 'tg-sec-persistence', timestamp: '2026-12-21T12:00:00Z' }, // after: excluded
];

test('links explicit + tagged feedback, excludes other gates and future signals', () => {
  const chain = gateBlame(event, feedback);
  assert.strictEqual(chain.counts.down, 1);
  assert.strictEqual(chain.counts.up, 1);
  assert.strictEqual(chain.agent, null); // never invented
  assert.ok(!JSON.stringify(chain).includes('sk-abcdefgh1234567890abcd')); // redacted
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

test('canonical redactor: Stripe + fine-grained GitHub secrets never render', () => {
  const { redact } = require('../scripts/gate-blame');
  assert.ok(!redact('k sk_live_synthetic1234567890').includes('sk_live_'));
  assert.ok(!redact('k github_pat_11ABCDEFG0aBcDeFgHiJkL').includes('github_pat_'));
  const chain = gateBlame(event, [{ signal: 'down', gateId: event.gateId, timestamp: '2026-12-19T00:00:00Z', excerpt: 'x'.repeat(195) + ' sk_live_synthetic1234567890' }]);
  assert.ok(!JSON.stringify(chain).includes('sk_live_'));
});

test('override record is not the deny candidate; actor attributed honestly', () => {
  const chain = latestGateBlame([
    { ...event, timestamp: '2026-12-20T12:00:00Z' },
    { gateId: event.gateId, decision: 'override', toolName: 'gate-override', timestamp: '2026-12-20T12:05:00Z', override: { actor: 'agent', source: 'cli' } },
  ], feedback);
  assert.strictEqual(chain.decision, 'deny');
  assert.strictEqual(chain.overridden, true);
  assert.strictEqual(chain.overrideActor, 'agent');
  assert.match(renderGateBlame(chain), /overridden by agent/);
  assert.ok(!/human overrode/.test(renderGateBlame(chain)));
});

test('behavior tags resolve existing capture shapes (tool:/cmd:/domain, no gateId)', () => {
  const push = { gateId: 'force-push-guard', decision: 'deny', toolName: 'Bash', toolInput: { command: 'git push --force origin main' }, timestamp: '2026-12-20T12:00:00Z' };
  const chain = gateBlame(push, [
    { signal: 'down', tags: ['tool:bash', 'cmd:git-push'], timestamp: '2026-12-19T00:00:00Z' },
    { signal: 'down', tags: ['git'], richContext: { domain: 'git' }, timestamp: '2026-12-19T01:00:00Z' },
    { signal: 'up', tags: ['reply:asked-question'], timestamp: '2026-12-19T02:00:00Z' },
  ]);
  assert.strictEqual(chain.counts.down, 2);
  assert.strictEqual(chain.counts.up, 0);
  const sec = gateBlame(event, [{ signal: 'down', tags: ['security'], timestamp: '2026-12-19T00:00:00Z' }]);
  assert.strictEqual(sec.counts.down, 1);
});
