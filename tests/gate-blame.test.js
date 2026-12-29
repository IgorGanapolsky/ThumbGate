'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  gateBlame,
  renderGateBlame,
  latestGateBlame,
  redact,
  resolveGateBehaviorTags,
  tsOf,
  feedbackTags,
  hasGitPushCommand,
  hasRmRfCommand,
} = require('../scripts/gate-blame');

const dyn = (...parts) => parts.join('');

test('links explicit + tagged feedback, excludes other gates and future signals', () => {
  const event = {
    gateId: 'force-push',
    decision: 'deny',
    toolName: 'Bash',
    agentId: 'claude-code',
    source: 'pre-tool-use',
    timestamp: '2026-12-28T12:00:00Z',
    message: 'Refused force push to main',
    toolInput: { command: 'git push --force origin main' },
  };
  const feedback = [
    { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T10:00:00Z', agent: 'igor', excerpt: 'never force push main' },
    { signal: 'down', tags: ['cmd:git-push'], timestamp: '2026-12-28T11:00:00Z', excerpt: 'blocked git push regression' },
    { signal: 'up', tags: ['git'], timestamp: '2026-12-28T11:30:00Z', excerpt: 'good catch' },
    { signal: 'down', gateId: 'other-gate', tags: ['git'], timestamp: '2026-12-28T11:15:00Z', excerpt: 'wrong gate' },
    { signal: 'down', tags: ['tool:bash'], timestamp: '2026-12-28T11:20:00Z', excerpt: 'coarse tool tag only' },
    { signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T13:00:00Z', excerpt: 'future signal' },
    { signal: 'down', gateId: 'force-push', timestamp: '2026-11-01T00:00:00Z', excerpt: 'expired beyond 30d' },
  ];

  const chain = gateBlame(event, feedback);
  assert.ok(chain);
  assert.equal(chain.gateId, 'force-push');
  assert.equal(chain.decision, 'deny');
  assert.equal(chain.agent, 'claude-code');
  assert.equal(chain.source, 'pre-tool-use');
  assert.deepEqual(chain.counts, { up: 1, down: 2 });
  assert.deepEqual(chain.strengthCounts, { explicit: 1, tagged: 2 });
  assert.equal(chain.feedback.length, 3);
  assert.deepEqual(chain.feedback.map((f) => f.strength), ['explicit', 'tagged', 'tagged']);
  assert.equal(chain.feedback[0].agent, 'igor');
  assert.equal(chain.feedback[2].excerpt, 'good catch');
});

test('renders ≤8 lines naming gate, decision, override state', () => {
  const chain = gateBlame(
    {
      gateId: 'force-push',
      decision: 'deny',
      toolName: 'Bash',
      agentId: 'codex',
      source: 'hook',
      timestamp: '2026-12-28T12:00:00Z',
      message: 'Force push blocked',
      overridden: true,
      overrideActor: 'igor',
    },
    [{ signal: 'down', gateId: 'force-push', timestamp: '2026-12-28T11:00:00Z', excerpt: 'keep main safe' }],
  );
  const rendered = renderGateBlame(chain);
  const lines = rendered.split('\n');
  assert.ok(lines.length <= 8);
  assert.match(lines[0], /Gate Blame: force-push → deny on Bash at 2026-12-28T12:00:00Z/);
  assert.match(lines[1], /Agent: codex \(source: hook\)/);
  assert.match(rendered, /Why: Force push blocked/);
  assert.match(rendered, /1 thumbs-down, 0 thumbs-up linked \(1 explicit\)/);
  assert.match(rendered, /Latest signal \(down\): "keep main safe"/);
  assert.match(rendered, /Override: overridden by igor — count it as a possible false positive\./);
});

test('no feedback linked is stated honestly', () => {
  const chain = gateBlame({ gateId: 'rm-rf', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' }, []);
  const rendered = renderGateBlame(chain);
  assert.match(rendered, /Agent: unattributed/);
  assert.match(rendered, /Feedback history: none linked — this gate has no recorded thumbs behind it yet\./);
  assert.match(rendered, /Override: none recorded\./);
  assert.ok(!rendered.includes('Latest signal'));
});

test('latestGateBlame picks newest deny/warn, skips allow', () => {
  const events = [
    { gateId: 'g1', decision: 'deny', timestamp: '2026-12-28T10:00:00Z' },
    { gateId: 'g2', decision: 'warn', timestamp: '2026-12-28T11:00:00Z' },
    { gateId: 'g3', decision: 'allow', timestamp: '2026-12-28T12:00:00Z' },
  ];
  const chain = latestGateBlame(events, []);
  assert.ok(chain);
  assert.equal(chain.gateId, 'g2');
  assert.equal(chain.decision, 'warn');

  const filtered = latestGateBlame(events, [], 'g1');
  assert.ok(filtered);
  assert.equal(filtered.gateId, 'g1');
});

test('canonical redactor: Stripe + fine-grained GitHub secrets never render', () => {
  const stripeLive = dyn('sk_live', '_51AbCdEfGhIjKlMnOpQrStUvWxYz123456');
  const stripeRestricted = dyn('rk_live', '_51ZyXwVuTsRqPoNmLkJiHgFeDcBa987654');
  const webhookSecret = dyn('whsec', '_AbCdEfGhIjKlMnOpQrStUvWxYz+/1234==');
  const ghFineGrained = dyn('github_pat', '_11ABCDEFG0123456789_abcdefghijklmnop');
  const ghServer = dyn('ghs', '_0123456789abcdefghijklmnopqrstuvwxyz');
  const awsAccess = dyn('AKIA', 'IOSFODNN7EXAMPLE');

  const chain = gateBlame(
    {
      gateId: 'secret-exfiltration',
      decision: 'deny',
      timestamp: '2026-12-28T12:00:00Z',
      message: `leaked ${stripeLive} and ${ghFineGrained} and ${webhookSecret}`,
    },
    [
      {
        signal: 'down',
        gateId: 'secret-exfiltration',
        timestamp: '2026-12-28T11:00:00Z',
        excerpt: `keys ${stripeRestricted} ${ghServer} ${awsAccess}`,
      },
    ],
  );
  const rendered = renderGateBlame(chain);
  for (const secret of [stripeLive, stripeRestricted, webhookSecret, ghFineGrained, ghServer, awsAccess]) {
    assert.ok(!rendered.includes(secret), `must not render ${secret.slice(0, 8)}`);
    assert.ok(!redact(secret).includes(secret), `redact() must scrub ${secret.slice(0, 8)}`);
  }
  assert.match(rendered, /\[REDACTED\]/);
  assert.match(rendered, /\[REDACTED:aws_access_key\]/);
});

test('override record is not the deny candidate; actor attributed honestly', () => {
  const events = [
    { gateId: 'tg-sec-persistence', decision: 'deny', sessionId: 'sess-1', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'tg-sec-persistence', decision: 'override', sessionId: 'sess-1', actor: 'igor', timestamp: '2026-12-28T12:05:00Z' },
  ];
  const chain = latestGateBlame(events, []);
  assert.ok(chain);
  assert.equal(chain.decision, 'deny');
  assert.equal(chain.overridden, true);
  assert.equal(chain.overrideActor, 'igor');

  const anonEvents = [
    { gateId: 'tg-sec-persistence', decision: 'blocked', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'tg-sec-persistence', decision: 'override', timestamp: '2026-12-28T12:02:00Z' },
  ];
  const anonChain = latestGateBlame(anonEvents, []);
  assert.equal(anonChain.overridden, true);
  assert.equal(anonChain.overrideActor, null);
  assert.match(renderGateBlame(anonChain), /overridden by an unattributed actor/);
});

test('behavior tags resolve existing capture shapes (tool:/cmd:/domain, no gateId)', () => {
  const tags = resolveGateBehaviorTags({
    gateId: 'tg-sec-persistence',
    toolName: 'Bash',
    command: '   ',
    toolInput: { command: 'rm -rf /tmp/build && git -C /repo push origin main' },
  });
  assert.ok(tags.includes('tg-sec-persistence'));
  assert.ok(tags.includes('security'));
  assert.ok(tags.includes('persistence'));
  assert.ok(tags.includes('tool:bash'));
  assert.ok(tags.includes('cmd:rm-rf'));
  assert.ok(tags.includes('cmd:git-push'));

  const chain = gateBlame(
    {
      gateId: 'tg-sec-persistence',
      decision: 'deny',
      toolName: 'Bash',
      timestamp: '2026-12-28T12:00:00Z',
    },
    [
      { signal: 'thumbs_down', behaviorTags: ['persistence'], createdAt: '2026-12-28T11:30:00Z', excerpt: 'launchagent rule' },
      { signal: '👎', richContext: { domain: 'security' }, ts: '2026-12-28T11:45:00Z', excerpt: 'domain match' },
      { signal: 'positive', domain: 'daemon', timestamp: '2026-12-28T11:50:00Z', excerpt: 'top-level domain' },
    ],
  );
  assert.deepEqual(chain.counts, { up: 1, down: 2 });
  assert.deepEqual(chain.strengthCounts, { explicit: 0, tagged: 3 });
});

test('exhaustive edge cases: renderGateBlame shapes, commandOf fallback, untimestamped/zero-window/tie-break rules', () => {
  for (const invalid of [null, undefined, 'bad', 42, [], [null]]) {
    assert.equal(renderGateBlame(invalid), 'Gate Blame: no gate event to explain.');
  }
  const withNullFb = renderGateBlame({ gateId: 'g1', decision: 'deny', feedback: [null] });
  assert.match(withNullFb, /Gate Blame: g1 → deny/);
  assert.match(withNullFb, /Feedback history: none linked/);

  const truncatedRender = renderGateBlame({
    gateId: 'g1',
    decision: 'deny',
    counts: { down: 4, up: 1 },
    strengthCounts: { explicit: 3, tagged: 2 },
    feedback: [{ signal: 'down', strength: 'explicit', excerpt: 'newest shown' }],
  });
  assert.match(truncatedRender, /4 thumbs-down, 1 thumbs-up linked \(3 explicit, 2 tagged, showing 1 of 5\)\./);

  const derivedCounts = renderGateBlame({
    gateId: 'g1',
    decision: 'warn',
    feedback: [
      { signal: 'positive', strength: 'tagged' },
      { signal: 'negative', strength: 'explicit' },
    ],
  });
  assert.match(derivedCounts, /1 thumbs-down, 1 thumbs-up linked \(1 explicit, 1 tagged\)\./);

  // commandOf whitespace fallback: blank command falls through to toolInput.command, then input.command
  assert.ok(resolveGateBehaviorTags({ gateId: 'g1', command: ' \t ', input: { command: '/usr/bin/git --git-dir /tmp/.git push' } }).includes('cmd:git-push'));
  assert.ok(resolveGateBehaviorTags({ gateId: 'g1', command: '   ', toolInput: { command: '  ' }, input: { command: '/bin/rm --recursive --force /tmp/x' } }).includes('cmd:rm-rf'));

  // Untimestamped-only latestGateBlame selects highest-index deny/warn, fails closed on overrides
  const untimestamped = [
    { gateId: 'g1', decision: 'deny', message: 'first' },
    { gateId: 'g1', decision: 'warn', message: 'second' },
    { gateId: 'g1', decision: 'override', actor: 'igor' },
  ];
  const latestUnts = latestGateBlame(untimestamped, [{ signal: 'down', gateId: 'g1', excerpt: 'also untimestamped' }]);
  assert.equal(latestUnts.message, 'second');
  assert.equal(latestUnts.overridden, false);
  assert.equal(latestUnts.feedback.length, 1);

  // Equal-timestamp override picks lowest index strictly after candidateIdx
  const equalTsEvents = [
    { gateId: 'g1', decision: 'override', actor: 'before-candidate', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'g1', decision: 'deny', sessionId: '  ', session_id: 'sess-fb', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'g1', decision: 'override', sessionId: 'SESS-FB', actor: 'wrong-case', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'g1', decision: 'override', session_id: 'sess-fb', actor: 'first-after', timestamp: '2026-12-28T12:00:00Z' },
    { gateId: 'g1', decision: 'override', session_id: 'sess-fb', actor: 'second-after', timestamp: '2026-12-28T12:00:00Z' },
  ];
  const eqChain = latestGateBlame(equalTsEvents, [], null, { overrideWindowMs: 0 });
  assert.equal(eqChain.overridden, true);
  assert.equal(eqChain.overrideActor, 'first-after');

  // windowMs: 0 and overrideWindowMs: 0 exact boundary checks
  const zeroWin = gateBlame(
    { gateId: 'g1', decision: 'deny', timestamp: 1700000000000 },
    [
      { signal: 'down', gateId: 'g1', timestamp: 1700000000000, excerpt: 'exact' },
      { signal: 'down', gateId: 'g1', timestamp: 1699999999999, excerpt: '1ms-earlier' },
    ],
    { windowMs: 0 },
  );
  assert.deepEqual(zeroWin.feedback.map((f) => f.excerpt), ['exact']);

  const zeroOvMiss = latestGateBlame(
    [
      { gateId: 'g1', decision: 'deny', timestamp: 1700000000000 },
      { gateId: 'g1', decision: 'override', actor: 'late', timestamp: 1700000000001 },
    ],
    [],
    null,
    { overrideWindowMs: 0 },
  );
  assert.equal(zeroOvMiss.overridden, false);

  // Timestamp fallback order & signal aliases
  assert.equal(tsOf({ timestamp: 'not-a-date', ts: 1700000000 }), 1700000000000);
  assert.equal(tsOf({ timestamp: null, ts: '', createdAt: '2026-12-28' }), Date.parse('2026-12-28'));
  const fbFallback = gateBlame(
    { gateId: 'g1', decision: 'deny', timestamp: '2026-12-28T12:00:00Z' },
    [
      { signal: 'x'.repeat(70), feedback: 'thumbs-up', timestamp: '2026-12-28T11:50:00Z', gateId: 'g1' },
      { thumb: '👍', timestamp: '2026-12-28T11:55:00Z', gateId: 'g1' },
    ],
  );
  assert.deepEqual(fbFallback.counts, { up: 2, down: 0 });

  // Command scanners: path-qualified, env prefixes, wrappers, non-matching commands
  assert.ok(hasGitPushCommand('FOO=1 /usr/bin/git --exec-path push origin main'));
  assert.ok(hasGitPushCommand('exec -a g /usr/bin/git -c user.name=a push'));
  assert.ok(!hasGitPushCommand('git status'));
  assert.ok(hasRmRfCommand('nohup /bin/rm -Rfv /tmp/a'));
  assert.ok(!hasRmRfCommand('rm -r /tmp/a'));
  assert.ok(!hasRmRfCommand('rm -- -rf /tmp/a'));
  assert.equal(feedbackTags(null).size, 0);
});
