'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  gateBlame, renderGateBlame, latestGateBlame, redact,
  resolveGateBehaviorTags, tsOf, hasGitPushCommand, hasRmRfCommand,
} = require('../scripts/gate-blame');

// Build test-only secret-shaped strings dynamically so literal secret scanners never trip.
const dyn = (...parts) => parts.join('');

describe('gate-blame hardening invariants', () => {
  it('redacts secrets across 8192-char lookahead, leading whitespace, and Base64 whsec_', () => {
    const awsKey = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame({ gateId: 'sec-test', decision: 'deny', message: ' '.repeat(8185) + awsKey + ' tail' }, []);
    assert.ok(!c.message.includes('AKIA') && c.message.includes('[REDACTED:aws_access_key]'));
    assert.ok(!redact('x '.repeat(4093) + awsKey).includes('AKIA'));
    assert.equal(redact(`sig=${dyn('whsec', '_AbCdEfGh+/1234567890==')}`), 'sig=[REDACTED]');
  });

  it('excludes both [REDACTED] and canonical [REDACTED:<id>] markers from tagged joins', () => {
    const aws1 = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame(
      { gateId: `leak-${aws1}`, decision: 'deny', timestamp: '2026-12-28T12:00:00Z' },
      [{ signal: 'down', tags: ['[redacted:aws_access_key]', '[redacted]'], timestamp: '2026-12-28T11:55:00Z', excerpt: aws1 }]
    );
    assert.equal(c.feedback.length, 0);
  });

  it('enforces strict epoch/ISO-8601-TZ timestamp parity and rejects host-TZ-naive or junk strings', () => {
    assert.equal(tsOf({ ts: 1700000000.5 }), 1700000000500);
    assert.equal(tsOf({ ts: '1700000000.5' }), 1700000000500);
    assert.equal(tsOf({ ts: '1700000000500' }), 1700000000500);
    assert.equal(tsOf({ ts: '0001700000000' }), null);
    assert.equal(tsOf({ ts: 1700000000000000 }), null);
    assert.equal(tsOf({ ts: '2026-12-28T12:00:00' }), null);
    assert.equal(tsOf({ ts: 'test 12' }), null);
    assert.equal(tsOf({ ts: '2026-12-28T12:00:00Z' }), Date.parse('2026-12-28T12:00:00Z'));
  });

  it('suppresses multi-token non- negation spans and preserves 81-120 char gateId suffixes', () => {
    const neg = resolveGateBehaviorTags({ gateId: 'non-secret-exfiltration' });
    assert.ok(!neg.includes('secret') && !neg.includes('exfiltration'));
    const longTags = resolveGateBehaviorTags({ gateId: `${'a'.repeat(90)}-force-push` });
    assert.ok(longTags.includes('cmd:git-push') && longTags.includes('git'));
  });

  it('handles linear O(L) command scanning, -- stop, & separator, and non-string inputs safely', () => {
    const t0 = Date.now();
    assert.equal(hasGitPushCommand(`git ${'-c a=b '.repeat(60)}push origin main`), true);
    assert.ok(Date.now() - t0 < 50);
    assert.equal(hasGitPushCommand('git -- push origin main'), false);
    assert.equal(hasRmRfCommand('echo ok & rm -rf /tmp/x'), true);
    assert.equal(hasGitPushCommand(Object.create(null)), false);
  });

  it('stays crash-proof, strips ANSI/newlines, and never invents attribution on hostile objects', () => {
    const np = Object.create(null);
    const out = renderGateBlame({
      gateId: 'g1\nFake: line', decision: '\u001b[31mdeny\u001b[0m', agent: np, overrideActor: Symbol('x'),
      overridden: true, feedback: [null, 'bad', { signal: 'down', excerpt: 'a\u2028b\u001b[2Jc' }],
      counts: { down: np, up: Symbol('u') }, strengthCounts: np,
    });
    assert.ok(out.split('\n').length <= 8);
    assert.ok(!out.includes('\u001b') && !out.includes('[object Object]') && !out.includes('\nFake: line'));
    assert.ok(out.includes('Agent: unattributed') && out.includes('overridden by an unattributed actor'));
    assert.equal(renderGateBlame([null]), 'Gate Blame: no gate event to explain.');
  });

  it('enforces tie-preserving maxFeedback capping, overrideActor gating, and session-scoped overrides', () => {
    const fb = [
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'first' },
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'second' },
      { signal: 'up', tags: ['security'], timestamp: '2026-12-28T10:05:00Z', excerpt: 'tagged' },
    ];
    const c = gateBlame({ gateId: 'g1', decision: 'deny', timestamp: '2026-12-28T12:00:00Z', overrideActor: 'stray' }, fb, { maxFeedback: 1 });
    assert.equal(c.overridden, false);
    assert.equal(c.overrideActor, null);
    assert.deepEqual(c.counts, { up: 0, down: 2 });
    assert.equal(c.feedback.length, 1);
    assert.equal(c.feedback[0].excerpt, 'second');

    const latest = latestGateBlame([
      { gateId: 'g1', decision: 'deny', sessionId: ' s1 ', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', overrideActor: 'igor', timestamp: '2026-12-28T12:10:00Z' },
    ], []);
    assert.equal(latest.overridden, true);
    assert.equal(latest.overrideActor, 'igor');
  });
});
