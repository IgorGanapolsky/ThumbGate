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
  it('blocks ANSI/control secret bypasses, split-secret shrinkage, unclosed PEMs, minified JSON cuts, and partial markers', () => {
    const awsKey = dyn('AKIA', '1234567890ABCDEF');
    // Compound ANSI/OSC obfuscation (word-adjacent+interleaved, Basic auth, long prefix+assign, OSC-with-space cut at 8192).
    const ansiMsg = `denied\u001b[31m${dyn('AK', '\u001b[0m', 'IA1234567890ABCDEF')}\u001b[0m err\u001b[31m${dyn('sk_live_', '\u001b[0m', '1234567890abcdef')} err\u001b[31mAuthorization: Basic ${dyn('dXN', '\u001b[0m', 'lcjpwYXNz')} ${'a'.repeat(40)}\u001b[31mpassword=${dyn('My', '\u001b[0m', 'SuperSecret123456')}`;
    const cAnsi = gateBlame({ gateId: 'sec-test', decision: 'deny', agentId: '\u001b[31m', agent: 'claude', message: ansiMsg }, []);
    assert.equal(cAnsi.agent, 'claude');
    assert.ok(!cAnsi.message.includes('AKIA') && !cAnsi.message.includes('1234567890abcdef') && !cAnsi.message.includes('lcjpwYXNz') && !cAnsi.message.includes('SuperSecret'));
    assert.ok(!redact(`${'x'.repeat(8170)}\u001b[31m${dyn('AK', '\u001b[0m', 'IA1234567890ABCDEF')}`).includes('AKIA'));
    assert.ok(!redact(`${'x'.repeat(8170)}"${dyn('AKIA1234567890', '\u001b]0;foo bar\u0007', 'ABCDEF')}`).includes('AKIA'));
    assert.ok(!redact(`${'x'.repeat(8165)}"${dyn('AKIA1234567890', '\u001b]0;foo bar\u0007', 'ABCDEF12345')}`).includes('AKIA'));
    const cutCsi = redact(`${'x'.repeat(8174)}"${dyn('AKIA1234567890', '\u001b[31m', 'ABCDEF')}`);
    assert.ok(!cutCsi.includes('AKIA') && !cutCsi.includes('[3'));
    // Pre-truncated & special-char/space JSON credentials + closed ENCRYPTED PEM preserves tail.
    assert.ok(!redact(`{"password":"${dyn('MySuper', 'Secret1234567890')}`).includes('MySuper'));
    assert.ok(!redact(`{"password":"${dyn('MySuper', 'Secret1234567890! foo')}"}`).includes('MySuper'));
    const closedEnc = `${dyn('-----BEGIN ENCRYPTED ', 'PRIVATE KEY-----\nMIIE\n-----END ENCRYPTED PRIVATE KEY-----')} tail-ok`;
    assert.equal(redact(closedEnc), '[REDACTED:private_key_block] tail-ok');
    // Bounded 512-char whitespace lookback preserves leading diagnostics on >8KB blobs + straddling AKIA + expansion cap.
    const diagOut = redact(`Denied: {"reason":"force-push","diff":"${'a'.repeat(9000)}"}`);
    assert.ok(diagOut.includes('"reason":"force-push"'));
    const stradOut = redact(`${dyn('sk_live_', 'a'.repeat(300))} ${'x'.repeat(7870)} ${awsKey}`);
    assert.ok(stradOut.startsWith('[REDACTED] xxx') && !stradOut.includes('AKIA'));
    const expanded = redact(`${awsKey} `.repeat(390));
    assert.ok(expanded.length <= 8192 && !/\[RED[^\]]*$/.test(expanded));
    // Minified/escaped JSON credentials + publishable_key preservation + unclosed ENCRYPTED PEM.
    const minOutShort = redact(`{"a":"${'x'.repeat(8160)}","password":"${dyn('MySuper', 'Secret123456')}"}`);
    assert.ok(!minOutShort.includes('MySu') && minOutShort.endsWith('","password":"'));
    const minOutFit = redact(`{"a":"${'x'.repeat(8140)}","password":"${dyn('MySuper', 'Secret123456')}${'z'.repeat(30)}"}`);
    assert.ok(!minOutFit.includes('MySu') && minOutFit.includes('[REDACTED:secret_assignment]'));
    assert.equal(redact(`{\\"password\\":\\"${dyn('MySuper', 'Secret123456')}\\"}`), '{\\"password\\":\\"[REDACTED:secret_assignment]\\"}');
    assert.equal(redact('{"publishable_key":"pk_live_1234567890abcdef"}'), '{"publishable_key":"pk_live_1234567890abcdef"}');
    assert.equal(redact(dyn('-----BEGIN ENCRYPTED ', 'PRIVATE KEY-----\nMIIE_SECRET')), '[REDACTED:private_key_block]');
    const jwt = '\u0000'.repeat(7900) + dyn('eyJ', 'A'.repeat(40), '.', 'B'.repeat(520), '.', 'C'.repeat(40));
    assert.ok(!redact(jwt).includes('eyJAAA'));
    assert.equal(redact(`sig=${dyn('whsec', '_AbCdEfGh+/1234567890==')}`), 'sig=[REDACTED]');
    assert.ok(!gateBlame({ gateId: 'cut', decision: 'deny', message: `${'x'.repeat(235)} ${awsKey}` }, []).message.includes('[RED'));
    // Negative lookbehind preserves benign snake_case identifiers (`task_test_1`, `network_live_check`).
    assert.equal(redact('task_test_1 work_test_runner network_live_check'), 'task_test_1 work_test_runner network_live_check');
  });

  it('keeps leading-noise skip O(1)-bounded on 16K bare ESC + 500KB tail and strips redacted tag shards', () => {
    const t0 = Date.now();
    assert.equal(gateBlame({ gateId: 'g1', decision: 'deny', message: '\u001b'.repeat(16384) + 'a'.repeat(500000) }, []).message, null);
    assert.ok(Date.now() - t0 < 200);
    const aws1 = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame(
      { gateId: `leak-${aws1}`, decision: 'deny', toolName: '\u001b[31m', timestamp: `bad-${aws1}` },
      [{ signal: 'down', tags: ['access', 'key]', '[redacted:aws', '[redacted:aws_access_key]', '[redacted]'], timestamp: '2026-12-28T11:55:00Z' }]
    );
    assert.equal(c.feedback.length, 0);
    assert.ok(!c.behaviorTags.includes('access') && !c.behaviorTags.includes('tool:') && !c.behaviorTags.some((t) => t.includes('redacted')));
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

  it('enforces multi-token non-/pre- negation asymmetry, 81-120 char gateId non-truncation, tool:* exclusion, and fail-closed matching', () => {
    const neg = resolveGateBehaviorTags({ gateId: 'non-secret-exfiltration' });
    assert.ok(!neg.includes('secret') && !neg.includes('exfiltration'));
    assert.ok(!resolveGateBehaviorTags({ gateId: 'pre-prod-db' }).includes('prod') && resolveGateBehaviorTags({ gateId: 'pre-commit' }).includes('commit'));
    const longTags = resolveGateBehaviorTags({ gateId: `${'a'.repeat(90)}-force-push` });
    assert.ok(longTags.includes('cmd:git-push') && longTags.includes('git') && !longTags.includes('a'.repeat(80)));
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

  it('enforces tie-preserving maxFeedback capping, overrideWindowMs/ordering, session scope, and ANSI-only gateId fail-closed', () => {
    const fb = [
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'first' },
      { signal: 'down', gateId: 'g1', timestamp: '2026-12-28T10:00:00Z', excerpt: 'second' },
    ];
    const c = gateBlame({ gateId: 'g1', decision: 'deny', timestamp: '2026-12-28T12:00:00Z', overrideActor: 'stray' }, fb, { maxFeedback: 1 });
    assert.equal(c.overridden, false);
    assert.equal(c.overrideActor, null);
    assert.equal(c.feedback[0].excerpt, 'second');

    const events = [
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'before-same-ts', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'g1', decision: 'deny', sessionId: ' s1 ', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: '\u001b[31m', decision: 'deny', timestamp: '2026-12-28T12:01:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'expired', timestamp: '2026-12-28T14:00:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', overrideActor: 'igor', timestamp: '2026-12-28T12:10:00Z' },
    ];
    assert.equal(latestGateBlame(events, [], '\u001b[31m'), null);
    assert.equal(latestGateBlame(events, [], ' '.repeat(20000)).gateId, 'g1');
    const latest = latestGateBlame(events, []);
    assert.equal(latest.overridden, true);
    assert.equal(latest.overrideActor, 'igor');
    // Oversized > 256-char sessionId (including 16KB whitespace-padded) must fail closed.
    for (const badSess of ['s'.repeat(300), ' '.repeat(16384) + 'sess-A']) {
      const overSess = latestGateBlame([
        { gateId: 'g1', decision: 'deny', sessionId: badSess, timestamp: '2026-12-28T12:00:00Z' },
        { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      ], []);
      assert.equal(overSess.overridden, false);
    }
  });
});
