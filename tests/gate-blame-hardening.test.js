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
  it('eliminates split-secret shrinkage leaks, unclosed PEMs, leading noise, Base64 whsec_, and partial markers', () => {
    const awsKey = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame({ gateId: 'sec-test', decision: 'deny', message: ' '.repeat(8185) + awsKey + ' tail' }, []);
    assert.ok(!c.message.includes('AKIA') && c.message.includes('[REDACTED:aws_access_key]'));
    // Shrinkage counterexample: earlier sk_live_ shrinks length <= 8192 without exposing trailing AKIA.
    const shrunk = redact(`${dyn('sk_live_', 'a'.repeat(8420))} ${awsKey}`);
    assert.equal(shrunk, '[REDACTED]');
    // Unclosed PEM on <= 8192 chars and \u0000-padded JWT.
    const pem = dyn('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIE_SECRET_DATA');
    assert.equal(redact(pem), '[REDACTED:private_key_block]');
    const jwt = `\u0000`.repeat(7900) + dyn('eyJ', 'A'.repeat(40), '.', 'B'.repeat(520), '.', 'C'.repeat(40));
    const cJwt = gateBlame({ gateId: 'jwt-test', decision: 'deny', message: jwt }, []);
    assert.ok(!cJwt.message.includes('eyJAAA') && cJwt.message.includes('[REDACTED:jwt]'));
    assert.ok(!redact(jwt).includes('eyJAAA'));
    // Base64 whsec_ & truncated [REDACTED marker trim.
    assert.equal(redact(`sig=${dyn('whsec', '_AbCdEfGh+/1234567890==')}`), 'sig=[REDACTED]');
    const cCut = gateBlame({ gateId: 'cut', decision: 'deny', message: `${'x'.repeat(235)} ${awsKey}` }, []);
    assert.ok(!cCut.message.includes('[RED'));
  });

  it('strips [REDACTED:<id>] markers before splitting so snake_case shards never pollute tags or joins', () => {
    const aws1 = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame(
      { gateId: `leak-${aws1}`, decision: 'deny', timestamp: `bad-${aws1}` },
      [{ signal: 'down', tags: ['access', 'key]', '[redacted:aws', '[redacted:aws_access_key]', '[redacted]'], timestamp: '2026-12-28T11:55:00Z' }]
    );
    assert.equal(c.feedback.length, 0);
    assert.ok(!c.behaviorTags.includes('access') && !c.behaviorTags.includes('key]') && !c.behaviorTags.some((t) => t.includes('redacted')));
    assert.ok(!String(c.timestamp).includes('AKIA'));
  });

  it('enforces deterministic epoch/ISO-8601-TZ timestamp parity and rejects host-TZ-naive or junk strings', () => {
    assert.equal(tsOf({ ts: 1700000000.5 }), 1700000000500);
    assert.equal(tsOf({ ts: '1700000000.5' }), 1700000000500);
    assert.equal(tsOf({ ts: '1700000000500' }), 1700000000500);
    assert.equal(tsOf({ ts: '0001700000000' }), null);
    assert.equal(tsOf({ ts: 1700000000000000 }), null);
    assert.equal(tsOf({ ts: '2026-12-28T12:00:00' }), null);
    assert.equal(tsOf({ ts: 'test 12' }), null);
    assert.equal(tsOf({ ts: '2026-12-28 12:00:00+0000' }), Date.parse('2026-12-28T12:00:00Z'));
  });

  it('enforces multi-token non- negation, 81-120 char gateId suffixes, tool:* exclusion, and fail-closed matching', () => {
    const neg = resolveGateBehaviorTags({ gateId: 'non-secret-exfiltration' });
    assert.ok(!neg.includes('secret') && !neg.includes('exfiltration'));
    const longTags = resolveGateBehaviorTags({ gateId: `${'a'.repeat(90)}-force-push` });
    assert.ok(longTags.includes('cmd:git-push') && longTags.includes('git'));
    const c = gateBlame({ gateId: 'force-push', decision: 'deny', toolName: 'Bash', timestamp: '2026-12-28T12:00:00Z' }, [
      { signal: 'down', tags: ['tool:bash'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'force-push' },
    ]);
    assert.equal(c.feedback.length, 0);
  });

  it('scans >= 16KB commands in linear time for git push and rm -rf, stopping on -- and handling & / non-strings', () => {
    const t0 = Date.now();
    assert.equal(hasGitPushCommand(`git ${'-c a=b '.repeat(2500)}push`), false);
    assert.equal(hasGitPushCommand(`git ${'-c a=b '.repeat(100)}push origin main`), true);
    assert.equal(hasRmRfCommand(`rm ${'-v '.repeat(6000)}-rf /tmp/x`), false);
    assert.equal(hasRmRfCommand('echo ok & rm -rf /tmp/x'), true);
    assert.ok(Date.now() - t0 < 200);
    assert.equal(hasGitPushCommand('git -- push origin main'), false);
    assert.equal(hasGitPushCommand(Object.create(null)), false);
  });

  it('stays crash-proof on hostile objects, NaN/negative counts, ANSI/newlines, and never invents attribution', () => {
    const np = Object.create(null);
    const out = renderGateBlame({
      gateId: 'g1\nFake: line', decision: '\u001b[31mdeny\u001b[0m', agent: np, overrideActor: Symbol('x'),
      overridden: true, feedback: [null, 'bad', { signal: 'down', excerpt: 'a\u2028b\u001b[2Jc' }],
      counts: { down: Number.NaN, up: -5 }, strengthCounts: { explicit: Infinity, tagged: np },
    });
    assert.ok(out.split('\n').length <= 8);
    assert.ok(!out.includes('\u001b') && !out.includes('[object Object]') && !out.includes('NaN') && !out.includes('\nFake: line'));
    assert.ok(out.includes('Agent: unattributed') && out.includes('overridden by an unattributed actor'));
    assert.equal(renderGateBlame([null]), 'Gate Blame: no gate event to explain.');
  });

  it('enforces tie-preserving maxFeedback capping, overrideWindowMs/ordering, session scope, and ANSI-only gateId skip', () => {
    const fb = [
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'first' },
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'second' },
    ];
    const c = gateBlame({ gateId: 'g1', decision: 'deny', timestamp: '2026-12-28T12:00:00Z', overrideActor: 'stray' }, fb, { maxFeedback: 1 });
    assert.equal(c.overridden, false);
    assert.equal(c.overrideActor, null);
    assert.equal(c.feedback[0].excerpt, 'second');

    const latest = latestGateBlame([
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'before-same-ts', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'g1', decision: 'deny', sessionId: ' s1 ', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: '\u001b[31m', decision: 'deny', timestamp: '2026-12-28T12:01:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'expired', timestamp: '2026-12-28T14:00:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', overrideActor: 'igor', timestamp: '2026-12-28T12:10:00Z' },
    ], []);
    assert.equal(latest.overridden, true);
    assert.equal(latest.overrideActor, 'igor');
  });
});
