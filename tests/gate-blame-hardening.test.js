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
  it('redacts supplemental, canonical, PEM, and ANSI-interleaved secrets while preserving benign colored IDs and bounded cuts', () => {
    const awsKey = dyn('AKIA', '1234567890ABCDEF');
    for (const [inp, expected] of [
      [`\u001b${awsKey}`, '[REDACTED:aws_access_key]'],
      [dyn('sk_live', '\u001b', '_1234567890abcdef'), '[REDACTED]'],
      [dyn('sk_live', '_a', '\u001b[0m', 'bcdefghijklmnop'), '[REDACTED]'],
      [dyn('whsec', '_a', '\u001b[0m', 'bcdefghijklmnop'), '[REDACTED]'],
      [dyn('ghp', '_a', '\u001b[0m', 'bcdefghijklmnopqrstuvwxyz123456'), '[REDACTED]'],
      [dyn('sk-ant', '-1234567890123456', '\u001b[0m', '7890abcdef'), '[REDACTED:anthropic_api_key]'],
      [`Authorization: Basic ${dyn('dXNlcjpw', '\u001b[0m', 'YXNzMTIzNDU2')}`, 'Authorization: Basic [REDACTED:bearer_token]'],
      [`DB_PASSWORD=${dyn('1234567890123456', '\u001b[0m', '7890abcdef')}`, 'DB_PASSWORD=[REDACTED:secret_assignment]'],
      [dyn('eyJ12345678', '.eyJ12345678', '.12345678', '\u001b[0m', '90abcdef'), '[REDACTED:jwt]'],
      [dyn('-----BEGIN \u001b', 'PRIVATE KEY-----\nMIIE_SECRET'), '[REDACTED:private_key_block]'],
      [`{"api_key":"${awsKey}"}`, '{"api_key":"[REDACTED:aws_access_key]"}'],
      [`${dyn('-----BEGIN ENCRYPTED ', 'PRIVATE KEY-----\nMIIE\n-----END ENCRYPTED PRIVATE KEY-----')} tail-ok`, '[REDACTED:private_key_block] tail-ok'],
      [`${dyn('-----BEGIN PGP ', 'PRIVATE KEY BLOCK-----\nMIIE\n-----END PGP PRIVATE KEY BLOCK-----')} tail-ok`, '[REDACTED:private_key_block] tail-ok'],
      [dyn('-----BEGIN PGP ', 'PRIVATE KEY BLOCK-----\nMIIE_PGP'), '[REDACTED:private_key_block]'],
      ['\u001b[38;2;255;255;255;48;2;255;255;255;1mforce-push\u001b[0m', 'force-push'],
      ['Error: \u001b[31mnetwork_live_guard\u001b[0m: (\u001b[31mtask_test_1\u001b[0m).', 'Error: network_live_guard: (task_test_1).'],
      ['\u001b[32mOK\u001b[0m task_test_1 network_live_check public_test_api_key=1234567890abcdef1234', 'OK task_test_1 network_live_check public_test_api_key=1234567890abcdef1234'],
      [`sig=${dyn('whsec', '_AbCdEfGh+/1234567890==')}`, 'sig=[REDACTED]'],
    ]) assert.equal(redact(inp), expected);
    const pemShrink = `${dyn('-----BEGIN RSA ', 'PRIVATE KEY-----\n', 'M'.repeat(400), '\n-----END RSA PRIVATE KEY-----')} ${'x'.repeat(7700)} ${awsKey}`;
    assert.ok(pemShrink.length <= 8192 && redact(pemShrink).startsWith('[REDACTED:private_key_block]') && redact(pemShrink).endsWith('[REDACTED:aws_access_key]'));
    assert.ok(!redact(`${'x'.repeat(8180)} ${awsKey}`).includes('AKIA'));
    assert.equal(gateBlame({ gateId: 'sk-lint\u001b[31', decision: 'deny' }, []).gateId, 'sk-lint');
    assert.equal(gateBlame({ gateId: '\u001b[31mnetwork_live_guard\u001b[0m', decision: 'deny' }, []).gateId, 'network_live_guard');
    assert.ok(redact(`Denied: {"reason":"force-push","diff":"${'a'.repeat(9000)}"}`).includes('"reason":"force-push"'));
    assert.ok(!/\[RED[^\]]*$/.test(redact(`${awsKey} `.repeat(390))));
  });
  it('fails closed on standalone/reset/newline incomplete ANSI sequences, >80-char or secret event tags, >8KB/16KB gateIds, and Pass 1 PEM DoS', () => {
    const aws1 = dyn('AKIA', '1234567890ABCDEF');
    for (const badAnsi of ['\u001b[31', '  \u001b[31', '\u001b[31m\u001b[32', '\u001b]0;title', '\u001b[31\u001b[0m', '\u001b[31\n', '\u001b[31\t  ', '\u001b[31\u001b[32', '\u001b[31\u001b', '\u001b]0;a\u001b]1;b', '\u001b[38;2;255;255;255;48;2;255;255;255;1m']) {
      assert.equal(gateBlame({ gateId: badAnsi, decision: 'deny' }, []), null);
      assert.equal(latestGateBlame([{ gateId: 'g1', decision: 'deny' }], [], badAnsi), null);
    }
    const cFallback = gateBlame({ gateId: 'g1', decision: 'deny', agentId: '\u001b[31\u001b[32', agent: 'claude' }, []);
    assert.equal(cFallback.agent, 'claude');
    assert.equal(feedbackTags({ tags: ['\u001b[31\u001b[32'] }).size, 0);
    const tagDrop = resolveGateBehaviorTags({ gateId: 'g1', behaviorTags: [`${'a'.repeat(80)} suffix`, `${'b'.repeat(70)} ${aws1}`, 'ok-tag'] });
    assert.deepEqual(tagDrop, ['g1', 'ok-tag']);
    const t0 = performance.now();
    assert.equal(gateBlame({ gateId: 'g1', decision: 'deny', message: '\u001b'.repeat(16384) + 'a'.repeat(500000) }, []).message, null);
    const pemTags = Array.from({ length: 300 }, () => dyn('-----BEGIN ', 'PRIVATE KEY-----').repeat(300));
    assert.equal(resolveGateBehaviorTags({ gateId: 'g1', behaviorTags: pemTags, tags: pemTags }).length, 1);
    const pemGate = dyn('-----BEGIN ', 'PRIVATE KEY-----').repeat(250);
    const revBracket = Array.from({ length: 200 }, (_, i) => ({ gateId: `[team] ${pemGate}-${i}`, decision: 'deny', timestamp: 1700000000 + i })).reverse();
    const chronoRed = Array.from({ length: 200 }, (_, i) => ({ gateId: `[REDACTED:${'a'.repeat(115)}${pemGate}-${i}`, decision: 'deny', timestamp: 1700000000 + i }));
    assert.ok(latestGateBlame(revBracket, []) !== null && latestGateBlame(chronoRed, []) === null);
    assert.ok(performance.now() - t0 < 1000);
    const splitGate = 'force-push' + ' '.repeat(8182) + 'other-gate';
    const cOver = gateBlame({ gateId: 'force-push', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' }, [
      { signal: 'down', gateId: splitGate, tags: ['git'], timestamp: '2026-12-28T11:55:00Z' },
    ]);
    assert.equal(cOver.feedback.length, 0);
    assert.equal(latestGateBlame([
      { gateId: 'force-push', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'force-push' + ' '.repeat(20000), decision: 'override', actor: 'bad', timestamp: '2026-12-28T12:05:00Z' },
    ], []).overridden, false);
    assert.equal(gateBlame({ gateId: 'force-push\u001b[31', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' }, [
      { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T11:55:00Z' },
    ]).feedback.length, 1);
    const c = gateBlame({ gateId: `leak-${aws1}`, decision: 'deny', toolName: '\u001b[31m', timestamp: `bad-${aws1}` }, [
      { signal: 'down', tags: ['access', 'key]', '[redacted:aws', '[redacted]'], timestamp: '2026-12-28T11:55:00Z' },
    ]);
    assert.ok(c.feedback.length === 0 && !c.behaviorTags.includes('access') && !c.behaviorTags.includes('tool:') && !String(c.timestamp).includes('AKIA'));
    assert.ok(!resolveGateBehaviorTags({ gateId: `prod-${aws1}db` }).includes('database') && !resolveGateBehaviorTags({ gateId: `non-${aws1}-prod-db` }).includes('prod'));
    const ft = feedbackTags({ tags: ['\u001b[31m  Security \u001b[0m', ...Array.from({ length: 80 }, (_, i) => `t${i}`)] });
    assert.ok(ft.has('security') && ft.size === 64);
  });
  it('enforces epoch/ISO-8601-TZ parity, multi-token negation, 81-120 char gateIds, and >=16KB linear command scans', () => {
    for (const [ts, exp] of [
      [1700000000.001, 1700000000001], [1700000000.5, 1700000000500], ['1700000000.5', 1700000000500],
      ['0001700000000', null], [1700000000000000, null], ['2026-12-28T12:00:00', null], ['test 12', null],
      ['2026-12-28 12:00:00+0000', Date.parse('2026-12-28T12:00:00Z')],
    ]) assert.equal(tsOf({ ts }), exp);
    const neg = resolveGateBehaviorTags({ gateId: 'non-secret-exfiltration' });
    assert.ok(!neg.includes('secret') && !neg.includes('exfiltration'));
    assert.ok(!resolveGateBehaviorTags({ gateId: 'pre-prod-db' }).includes('prod') && resolveGateBehaviorTags({ gateId: 'pre-commit' }).includes('commit'));
    assert.ok(!resolveGateBehaviorTags({ gateId: 'guard non-prod-db' }).includes('database') && !resolveGateBehaviorTags({ gateId: 'guard pre-prod-db' }).includes('prod'));
    const longTags = resolveGateBehaviorTags({ gateId: `${'a'.repeat(90)}-force-push` });
    assert.ok(longTags.includes('cmd:git-push') && longTags.includes('git') && !longTags.includes('a'.repeat(80)));
    const t0 = performance.now();
    assert.ok(!hasGitPushCommand(`git ${'-c a=b '.repeat(2500)}push`) && !hasRmRfCommand(`rm ${'-v '.repeat(6000)}-rf /tmp/x`) && performance.now() - t0 < 1000);
    assert.ok(!hasGitPushCommand('git -- push origin main') && hasRmRfCommand('echo ok & rm -rf /tmp/x') && !hasGitPushCommand(Object.create(null)));
    assert.ok(hasRmRfCommand('command rm -rf /tmp/scratch') && hasGitPushCommand('env FOO=1 command -p git -C /repo push') && !hasRmRfCommand('command -v rm -rf'));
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
    assert.ok(!negOut.includes('NaN') && negOut.includes('0 thumbs-down, 0 thumbs-up') && renderGateBlame([null]) === 'Gate Blame: no gate event to explain.');
    const c = gateBlame({ gateId: 'force-push', decision: 'deny', toolName: 'Bash', timestamp: '2026-12-28T12:00:00Z', overrideActor: 'stray' }, [
      { signal: 'down', tags: ['tool:bash'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: ' '.repeat(16384) + 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:50:00Z' },
      { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T10:00:00Z', excerpt: 'exp-1' },
      { signal: 'up', tags: ['git'], timestamp: '2026-12-28T11:55:00Z', excerpt: 'tag-newer' },
    ], { maxFeedback: 1 });
    assert.ok(!c.overridden && c.overrideActor === null && c.feedback.length === 1 && c.feedback[0].excerpt === 'exp-1');
    assert.deepEqual(c.counts, { up: 1, down: 1 });
    assert.deepEqual(c.strengthCounts, { explicit: 1, tagged: 1 });
    const events = [
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'before', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: 'g1', decision: 'deny', sessionId: ' s1 ', timestamp: '2026-12-28T12:00:00Z' },
      { gateId: '\u001b[31m', decision: 'deny', timestamp: '2026-12-28T12:01:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', actor: 'expired', timestamp: '2026-12-28T14:00:00Z' },
      { gateId: 'g1', decision: 'override', sessionId: 's1', overrideActor: 'igor', timestamp: '2026-12-28T12:10:00Z' },
    ];
    assert.ok(latestGateBlame(events, [], '\u001b[31m') === null && latestGateBlame(events, [], ' '.repeat(20000)) === null && latestGateBlame(events, []).overrideActor === 'igor');
    for (const badSess of ['s'.repeat(300), ' '.repeat(16384) + 'sess-A']) {
      assert.equal(latestGateBlame([{ gateId: 'g1', decision: 'deny', sessionId: badSess, timestamp: '2026-12-28T12:00:00Z' }, { gateId: 'g1', decision: 'override', sessionId: 's2', actor: 'other', timestamp: '2026-12-28T12:05:00Z' }], []).overridden, false);
    }
  });
});
