'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
  gateBlame, renderGateBlame, latestGateBlame, redact,
  resolveGateBehaviorTags, tsOf, feedbackTags, hasGitPushCommand, hasRmRfCommand,
} = require('../scripts/gate-blame');
const dyn = (...parts) => parts.join('');

describe('gate-blame hardening invariants', () => {
  it('blocks bare-ESC, ANSI/OSC compound obfuscation, truncated JSON/special/space credentials, and preserves benign colored IDs', () => {
    const awsKey = dyn('AKIA', '1234567890ABCDEF');
    // Bare ESC before secret prefix/keyword must never consume the next ASCII letter or `_`.
    assert.equal(redact(`\u001b${awsKey}`), '[REDACTED:aws_access_key]');
    assert.equal(redact(dyn('sk_live', '\u001b', '_1234567890abcdef')), '[REDACTED]');
    assert.ok(!redact(dyn('Authorization: \u001bBearer ', 'mySecretToken1234567890')).includes('mySecret'));
    assert.equal(redact(dyn('-----BEGIN \u001b', 'PRIVATE KEY-----\nMIIE_SECRET')), '[REDACTED:private_key_block]');
    assert.equal(redact(`{"\u001bPassword":"${dyn('MySuper', 'Secret123456')}"}`), '{"Password":"[REDACTED:secret_assignment]"}');
    // Compound word-adjacent + interleaved ANSI/OSC + truncated special/space/ANSI credentials at 8192.
    const ansiMsg = `denied\u001b[31m${dyn('AK', '\u001b[0m', 'IA1234567890ABCDEF')}\u001b[0m err\u001b[31mAuthorization: Basic ${dyn('dXN', '\u001b[0m', 'lcjpwYXNz')}`;
    const cAnsi = gateBlame({ gateId: 'sec-test', decision: 'deny', agentId: '\u001b[31m', agent: 'claude', message: ansiMsg }, []);
    assert.equal(cAnsi.agent, 'claude');
    assert.ok(!cAnsi.message.includes('AKIA') && !cAnsi.message.includes('lcjpwYXNz'));
    assert.ok(!redact(`${'x'.repeat(8170)}\u001b[31m${dyn('AK', '\u001b[0m', 'IA1234567890ABCDEF')}`).includes('AKIA'));
    assert.ok(!redact(`${'x'.repeat(8170)}"${dyn('AKIA1234567890', '\u001b]0;foo bar\u0007', 'ABCDEF')}`).includes('AKIA'));
    assert.ok(!redact(`${'x'.repeat(8160)}","password":"${dyn('P@ssw0rd!', '1234567890')}"`).includes('P@ss'));
    assert.ok(!redact(`${'x'.repeat(8165)} {"password":"${dyn('MySecret12345', ' 67890')}"}`).includes('MySecret'));
    assert.ok(!redact(`${'x'.repeat(8168)}\u001b[31m${dyn('pass', '\u001b[0m', 'word=MySuperSecret123456')}`).includes('MySupe'));
    // Cross-quoted, backslash, escaped-JSON, truncated quote/Bearer/Basic, and earlier-PEM shrinkage at 8192.
    assert.ok(!redact(`DB_PASSWORD='${dyn('P@ss"w0rd!', '1234567890')}'`).includes('P@ss'));
    assert.ok(!redact(`DB_PASSWORD='${dyn('My\\Secret', '1234567890')}'`).includes('Secret123'));
    assert.ok(!redact(`{\\"password\\":\\"${dyn("O'BrienSecret", '1234567890')}\\"}`).includes('Brien'));
    assert.ok(!redact(`${'x'.repeat(8165)} {"password":"${dyn("O'BrienSecret", ' 67890')}"}`).includes('Brien'));
    assert.ok(!redact(`${'x'.repeat(8133)} ${'a'.repeat(35)}pass\u001b[31mword="${dyn('MySecret', ' 1234567890')}"`).includes('MySecret'));
    assert.ok(!redact(`${'x'.repeat(8162)} Bearer ${dyn('mySecretToken12', '\u001b]0;aaa b\u0007', '3456')}`).includes('mySecret'));
    const pemShrink = `${dyn('-----BEGIN RSA ', 'PRIVATE KEY-----\n', 'M'.repeat(400), '\n-----END RSA PRIVATE KEY-----')} ${'x'.repeat(7720)} ${awsKey}`;
    assert.ok(!redact(pemShrink).includes('AKIA') && redact(pemShrink).startsWith('[REDACTED:private_key_block]'));
    assert.equal(gateBlame({ gateId: 'sk-lint\u001b[31', decision: 'deny' }, []).gateId, 'sk-lint');
    assert.ok(!redact(`export DB_PASSWORD="${dyn('P@ssw0rd!', '1234567890')}"`).includes('P@ss'));
    assert.ok(!redact(`DB_PASSWORD=${dyn('P@ssw0rd!', '1234567890')}`).includes('P@ss'));
    assert.ok(!redact(`{"password":"${dyn('My\\"Super', 'Secret1234567890')}"}`).includes('SuperSecret'));
    assert.equal(redact('Error: \u001b[31mnetwork_live_guard\u001b[0m: (\u001b[31mtask_test_1\u001b[0m).'), 'Error: network_live_guard: (task_test_1).');
    assert.equal(redact(`{"api_key":"${awsKey}"}`), '{"api_key":"[REDACTED:aws_access_key]"}');
    assert.equal(redact(`${dyn('-----BEGIN ENCRYPTED ', 'PRIVATE KEY-----\nMIIE\n-----END ENCRYPTED PRIVATE KEY-----')} tail-ok`), '[REDACTED:private_key_block] tail-ok');
    assert.equal(redact('\u001b[32mOK\u001b[0m task_test_1 network_live_check public_test_api_key=1234567890abcdef1234'), 'OK task_test_1 network_live_check public_test_api_key=1234567890abcdef1234');
    assert.equal(gateBlame({ gateId: '\u001b[31mnetwork_live_guard\u001b[0m', decision: 'deny' }, []).gateId, 'network_live_guard');
    assert.ok(redact(`Denied: {"reason":"force-push","diff":"${'a'.repeat(9000)}"}`).includes('"reason":"force-push"'));
    assert.ok(!redact(`{"password":"${dyn('MySuper', 'Secret1234567890! foo')}"}`).includes('MySuper'));
    assert.equal(redact(`sig=${dyn('whsec', '_AbCdEfGh+/1234567890==')}`), 'sig=[REDACTED]');
    assert.ok(!/\[RED[^\]]*$/.test(redact(`${awsKey} `.repeat(390))));
  });
  it('bounds leading-noise & oversized event tags, aligns truncated-ANSI gateId keys, and caps feedbackTags', () => {
    const t0 = performance.now();
    assert.equal(gateBlame({ gateId: 'g1', decision: 'deny', message: '\u001b'.repeat(16384) + 'a'.repeat(500000) }, []).message, null);
    const pemTags = Array.from({ length: 300 }, () => dyn('-----BEGIN ', 'PRIVATE KEY-----').repeat(300));
    assert.equal(resolveGateBehaviorTags({ gateId: 'g1', behaviorTags: pemTags, tags: pemTags }).length, 1);
    assert.ok(performance.now() - t0 < 1000);
    const truncEv = gateBlame({ gateId: 'force-push\u001b[31', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' }, [
      { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T11:55:00Z' },
    ]);
    assert.equal(truncEv.feedback.length, 1);
    const aws1 = dyn('AKIA', '1234567890ABCDEF');
    const c = gateBlame(
      { gateId: `leak-${aws1}`, decision: 'deny', toolName: '\u001b[31m', timestamp: `bad-${aws1}` },
      [{ signal: 'down', tags: ['access', 'key]', '[redacted:aws', '[redacted]'], timestamp: '2026-12-28T11:55:00Z' }]
    );
    assert.equal(c.feedback.length, 0);
    assert.ok(!c.behaviorTags.includes('access') && !c.behaviorTags.includes('tool:') && !String(c.timestamp).includes('AKIA'));
    const ft = feedbackTags({ tags: ['\u001b[31m  Security \u001b[0m', ...Array.from({ length: 80 }, (_, i) => `t${i}`)] });
    assert.ok(ft.has('security') && ft.size === 64);
  });
  it('enforces deterministic epoch/ISO-8601-TZ timestamp parity and rejects host-TZ-naive or junk strings', () => {
    assert.equal(tsOf({ ts: 1700000000.001 }), 1700000000001);
    assert.equal(tsOf({ ts: 1700000000.5 }), 1700000000500);
    assert.equal(tsOf({ ts: '1700000000.5' }), 1700000000500);
    assert.equal(tsOf({ ts: '0001700000000' }), null);
    assert.equal(tsOf({ ts: 1700000000000000 }), null);
    assert.equal(tsOf({ ts: '2026-12-28T12:00:00' }), null);
    assert.equal(tsOf({ ts: 'test 12' }), null);
    assert.equal(tsOf({ ts: '2026-12-28 12:00:00+0000' }), Date.parse('2026-12-28T12:00:00Z'));
  });
  it('enforces multi-token negation, 81-120 char gateId non-truncation, tool:* exclusion, and >=16KB linear command scans', () => {
    const neg = resolveGateBehaviorTags({ gateId: 'non-secret-exfiltration' });
    assert.ok(!neg.includes('secret') && !neg.includes('exfiltration'));
    assert.ok(!resolveGateBehaviorTags({ gateId: 'pre-prod-db' }).includes('prod') && resolveGateBehaviorTags({ gateId: 'pre-commit' }).includes('commit'));
    const longTags = resolveGateBehaviorTags({ gateId: `${'a'.repeat(90)}-force-push` });
    assert.ok(longTags.includes('cmd:git-push') && longTags.includes('git') && !longTags.includes('a'.repeat(80)));
    const t0 = performance.now();
    assert.equal(hasGitPushCommand(`git ${'-c a=b '.repeat(2500)}push`), false);
    assert.equal(hasRmRfCommand(`rm ${'-v '.repeat(6000)}-rf /tmp/x`), false);
    assert.ok(performance.now() - t0 < 1000);
    assert.equal(hasGitPushCommand('git -- push origin main'), false);
    assert.equal(hasRmRfCommand('echo ok & rm -rf /tmp/x'), true);
    assert.equal(hasGitPushCommand(Object.create(null)), false);
  });
  it('stays crash-proof on hostile objects, prioritizes explicit over tagged under maxFeedback, and enforces session/override bounds', () => {
    const np = Object.create(null);
    const out = renderGateBlame({
      gateId: 'g1\nFake: line', decision: '\u001b[31mdeny\u001b[0m', agent: np, overrideActor: Symbol('x'),
      overridden: true, feedback: [null, 'bad', { signal: 'down', excerpt: 'a\u2028b\u001b[2Jc' }],
      counts: { down: 1e308, up: 1e308 }, strengthCounts: { explicit: Infinity, tagged: np },
    });
    assert.ok(out.split('\n').length <= 8 && !out.includes('\u001b') && !out.includes('Infinity') && !out.includes('\nFake: line'));
    const negOut = renderGateBlame({ gateId: 'g1', decision: 'deny', counts: { down: Number.NaN, up: -5 }, strengthCounts: { explicit: '-5', tagged: Number.NaN }, feedback: [{ signal: 'down' }] });
    assert.ok(!negOut.includes('NaN') && negOut.includes('0 thumbs-down, 0 thumbs-up'));
    assert.equal(renderGateBlame([null]), 'Gate Blame: no gate event to explain.');
    const c = gateBlame({ gateId: 'force-push', decision: 'deny', toolName: 'Bash', timestamp: '2026-12-28T12:00:00Z', overrideActor: 'stray' }, [
      { signal: 'down', tags: ['tool:bash'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: ' '.repeat(16384) + 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T10:00:00Z', excerpt: 'exp-1' },
      { signal: 'up', tags: ['git'], timestamp: '2026-12-28T11:55:00Z', excerpt: 'tag-newer' },
    ], { maxFeedback: 1 });
    assert.equal(c.overridden, false);
    assert.equal(c.overrideActor, null);
    assert.deepEqual(c.counts, { up: 1, down: 1 });
    assert.deepEqual(c.strengthCounts, { explicit: 1, tagged: 1 });
    assert.equal(c.feedback.length, 1);
    assert.equal(c.feedback[0].excerpt, 'exp-1');
    const events = [
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'before', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'g1', decision: 'deny', sessionId: ' s1 ', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: '\u001b[31m', decision: 'deny', timestamp: '2026-12-28T12:01:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'expired', timestamp: '2026-12-28T14:00:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', overrideActor: 'igor', timestamp: '2026-12-28T12:10:00Z' },
    ];
    assert.equal(latestGateBlame(events, [], '\u001b[31m'), null);
    assert.equal(latestGateBlame(events, [], ' '.repeat(20000)), null);
    assert.equal(latestGateBlame(events, []).overrideActor, 'igor');
    for (const badSess of ['s'.repeat(300), ' '.repeat(16384) + 'sess-A']) {
      assert.equal(latestGateBlame([
        { gateId: 'g1', decision: 'deny', sessionId: badSess, timestamp: '2026-12-28T12:00:00Z' },
        { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      ], []).overridden, false);
    }
  });
});
