'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  COOLDOWN_MS,
  PRICING_URL,
  TEAM_URL,
  STATE_FILE,
  buildLine,
  PROOF_BLOCKS,
  FIRST_SHOW_BLOCKS,
  PLUGIN_CHANNEL,
  upsellChannel,
  maybeUpsell,
  attachUpsell,
  withFirstBlockUpsell,
  gateIdFromReason,
  noteFloorDeny,
} = require('../scripts/first-block-upsell');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-11-19T12:00:00Z');
const notExempt = () => null;

function freshDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-upsell-'));
}

function denyOutput(gate = 'force-push') {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[GATE:${gate}] blocked`,
    },
  });
}

test('shown once on the first real block, naming what was stopped, with the checkout link', () => {
  const stateDir = freshDir();
  const result = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt });
  assert.equal(result.show, true);
  assert.match(result.line, /^ThumbGate just stopped a force push\. That check is free and stays on\. Pro \(\$19\/mo\) keeps every learned check active \(Free keeps 3\) and adds recall of every lesson - https:\/\/thumbgate\.ai\/checkout\/pro\?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_upsell&utm_content=force-push \| Protecting a whole team\? Team is \$24\/user\/month, 5 seats minimum - https:\/\/thumbgate\.ai\/pricing\?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_team#team-seats$/);
  assert.ok(result.line.includes(PRICING_URL));
  assert.ok(!result.line.includes('\n'), 'one line');
  const again = maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 1000, stateDir, exempt: notExempt });
  assert.deepEqual({ show: again.show, reason: again.reason }, { show: false, reason: 'cooldown' });
});

test('not shown again within 7 days, shown again once 7 days have passed', () => {
  const stateDir = freshDir();
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt }).show, true);
  const justBefore = maybeUpsell({ gate: 'git-reset-hard', env: {}, now: T0 + COOLDOWN_MS - 1, stateDir, exempt: notExempt });
  assert.equal(justBefore.show, false);
  const atSeven = maybeUpsell({ gate: 'git-reset-hard', env: {}, now: T0 + 7 * DAY, stateDir, exempt: notExempt });
  assert.equal(atSeven.show, true);
  assert.match(atSeven.line, /a hard reset/);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8'));
  assert.equal(state.shownCount, 2);
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 7 * DAY + 1000, stateDir, exempt: notExempt }).show, false);
});

test('never shown in CI, and a CI block does not use up the first showing', () => {
  const stateDir = freshDir();
  for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'JENKINS_URL']) {
    const result = maybeUpsell({ gate: 'force-push', env: { [name]: 'true' }, now: T0, stateDir, exempt: notExempt });
    assert.deepEqual({ show: result.show, reason: result.reason }, { show: false, reason: 'ci' }, name);
  }
  assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE)), false, 'no state written in CI');
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt }).show, true);
});

test('THUMBGATE_NO_UPSELL=1 turns it off and writes nothing', () => {
  const stateDir = freshDir();
  const result = maybeUpsell({ gate: 'force-push', env: { THUMBGATE_NO_UPSELL: '1' }, now: T0, stateDir, exempt: notExempt });
  assert.deepEqual({ show: result.show, reason: result.reason }, { show: false, reason: 'opt-out' });
  assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE)), false);
});

test('never writes to stdout or stderr (the line is data for the host, not terminal output)', () => {
  const stateDir = freshDir();
  const writes = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt });
    withFirstBlockUpsell(denyOutput(), { env: {}, now: T0 + 8 * DAY, stateDir, exempt: notExempt });
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  assert.deepEqual(writes, []);
});

test('a paying, creator or owner install never sees it and keeps its first showing', () => {
  const stateDir = freshDir();
  for (const reason of ['paid', 'creator', 'owner']) {
    const result = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: () => reason });
    assert.deepEqual({ show: result.show, reason: result.reason }, { show: false, reason });
  }
  assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE)), false);
});

test('stays quiet when the once-per-7-days state cannot be written', () => {
  const blocker = path.join(freshDir(), 'a-file');
  fs.writeFileSync(blocker, 'x');
  const result = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir: path.join(blocker, 'sub'), exempt: notExempt });
  assert.deepEqual({ show: result.show, reason: result.reason }, { show: false, reason: 'state-unwritable' });
});

test('corrupt state stays quiet and restarts the 7-day clock', () => {
  const stateDir = freshDir();
  fs.writeFileSync(path.join(stateDir, STATE_FILE), '{not json');
  const first = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt });
  assert.deepEqual({ show: first.show, reason: first.reason }, { show: false, reason: 'state-corrupt' });
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 3 * DAY, stateDir, exempt: notExempt }).show, false);
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 7 * DAY, stateDir, exempt: notExempt }).show, true);
});

test('the line names the stopped action from a fixed phrase, never the command', () => {
  assert.match(buildLine('secret-exfiltration'), /a secret being sent out of your machine/);
  assert.match(buildLine('some-learned-gate-with-secret-sk-123'), /^ThumbGate just stopped a risky tool call\./);
  assert.ok(!buildLine('some-learned-gate-with-secret-sk-123').includes('sk-123'));
});

test('deny output gains a systemMessage; the reason the model reads is unchanged', () => {
  const stateDir = freshDir();
  const original = denyOutput('force-push');
  const out = JSON.parse(withFirstBlockUpsell(original, { env: {}, now: T0, stateDir, exempt: notExempt }));
  assert.match(out.systemMessage, /^ThumbGate just stopped a force push\. That check is free and stays on\. Pro \(\$19\/mo\) keeps every learned check active \(Free keeps 3\) and adds recall of every lesson - /);
  assert.equal(out.hookSpecificOutput.permissionDecisionReason, JSON.parse(original).hookSpecificOutput.permissionDecisionReason);
  assert.ok(!JSON.stringify(out.hookSpecificOutput).includes(PRICING_URL), 'marketing never reaches the model');
});

test('a gate warning gains the line too ("flagged"), sharing the once-per-7-days budget', () => {
  const stateDir = freshDir();
  const opts = { env: {}, now: T0, stateDir, exempt: notExempt };
  const warn = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[GATE:git-reset-hard] WARNING: y' } });
  const out = JSON.parse(withFirstBlockUpsell(warn, opts));
  assert.match(out.systemMessage, /^ThumbGate just flagged a hard reset that would discard your work\. That check is free and stays on\. Pro \(\$19\/mo\) keeps every learned check active \(Free keeps 3\) and adds recall of every lesson - /);
  assert.equal(out.hookSpecificOutput.additionalContext, '[GATE:git-reset-hard] WARNING: y', 'the model reads the same warning');
  assert.equal(withFirstBlockUpsell(denyOutput('force-push'), { ...opts, now: T0 + DAY }), denyOutput('force-push'), 'cooldown is shared with denies');
});

test('allow, plain context, approval and financial-control outputs are returned untouched', () => {
  const stateDir = freshDir();
  const opts = { env: {}, now: T0, stateDir, exempt: notExempt };
  const outputs = [
    JSON.stringify({}),
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Recent feedback: be careful' } }),
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: '[GATE:x] WARNING: y' } }),
    JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:x] APPROVAL REQUIRED: y' } }),
    denyOutput('financial-control'),
    'not json at all',
  ];
  for (const output of outputs) assert.equal(withFirstBlockUpsell(output, opts), output);
  assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE)), false, 'none of these used up the first showing');
});

test('attachUpsell handles a hook response object and a block with no gate id via override', () => {
  const stateDir = freshDir();
  const response = {
    decision: 'block',
    reason: 'learned risk',
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'learned risk' },
  };
  const out = attachUpsell(response, { gateOverride: 'learned-lesson', env: {}, now: T0, stateDir, exempt: notExempt });
  assert.match(out.systemMessage, /a repeat of a mistake you told ThumbGate about/);
  assert.equal(gateIdFromReason('[GATE:force-push] x'), 'force-push');
  assert.equal(gateIdFromReason('no prefix'), null);
});

test('gates-engine runAsync is the wired path: opt-out leaves its output without a systemMessage', async () => {
  const feedbackDir = freshDir();
  const saved = { ...process.env };
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_NO_UPSELL = '1';
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  try {
    const { runAsync } = require('../scripts/gates-engine');
    const output = await runAsync({ tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
    const parsed = JSON.parse(output);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(parsed.systemMessage, undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('the upsell link is clickable, opens checkout directly, and names the gate', () => {
  const { upsellUrl } = require('../scripts/first-block-upsell');
  assert.match(PRICING_URL, /^https:\/\/thumbgate\.ai\/checkout\/pro\?utm_source=cli&utm_medium=first_block/);
  assert.equal(upsellUrl('force-push'), `${PRICING_URL}&utm_content=force-push`);
  assert.equal(upsellUrl('unknown-gate-sk-123'), PRICING_URL, 'only fixed gate ids reach the URL');
  assert.ok(buildLine('force-push').includes(`${PRICING_URL}&utm_content=force-push | `));
  assert.ok(buildLine('force-push').endsWith(TEAM_URL));
});

test('each showing reports first_block_upsell_shown; quiet paths report nothing', () => {
  const stateDir = freshDir();
  const calls = [];
  const track = (eventType, metadata) => calls.push({ eventType, metadata });
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt, track }).show, true);
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + DAY, stateDir, exempt: notExempt, track }).show, false);
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 8 * DAY, stateDir, exempt: notExempt, track }).show, true);
  assert.deepEqual(calls, [
    { eventType: 'first_block_upsell_shown', metadata: { gateId: 'force-push', shownCount: 1, kind: 'deny', offers: 'pro,team' } },
    { eventType: 'first_block_upsell_shown', metadata: { gateId: 'force-push', shownCount: 2, kind: 'deny', offers: 'pro,team' } },
  ]);
});

test('the Pro line names the learned-rule count once the free cap is hit', () => {
  assert.match(buildLine('force-push', 'deny', 5), /^ThumbGate just stopped a force push\. You have 5 useful checks; Free keeps 3 active\. Pro keeps all 5 active - /);
});

test('an install under the rule cap takes the first-real-stop path, not the cap line', (t) => {
  t.mock.method(require('../scripts/pro-local-dashboard'), 'isCreatorDev', () => false);
  t.mock.method(require('../scripts/license'), 'isProLicensed', () => false);
  t.mock.method(require('../scripts/cli-telemetry'), 'classifyInstall', () => 'real_user');
  const { defaultExempt } = require('../scripts/first-block-upsell');
  assert.equal(defaultExempt({}, 0), 'under-cap');
  assert.equal(defaultExempt({}, 3), 'under-cap');
  assert.notEqual(defaultExempt({}, 4), 'under-cap');
  assert.equal(defaultExempt({ THUMBGATE_API_KEY: 'test-key' }, 0), 'paid');
});

test('under the rule cap, the line shows on the first real stop, then leads with the count', () => {
  const stateDir = freshDir();
  const calls = [];
  const track = (eventType, metadata) => calls.push({ eventType, metadata });
  const underCap = () => 'under-cap';
  const first = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: underCap, track });
  assert.equal(first.show, true);
  assert.match(first.line, /^ThumbGate just stopped a force push\. That check is free and stays on\. Pro /);
  assert.ok(first.line.includes('utm_content=force-push'));
  const second = maybeUpsell({ gate: 'git-reset-hard', env: {}, now: T0 + 1000, stateDir, exempt: underCap, track });
  assert.equal(second.show, false, 'cooldown after showing, but the stop is still counted');
  const later = maybeUpsell({ gate: 'git-reset-hard', env: {}, now: T0 + 8 * DAY, stateDir, exempt: underCap, track });
  assert.equal(later.show, true);
  assert.match(later.line, /^ThumbGate has now stopped 3 risky tool calls on this machine, latest a hard reset that would discard your work\. That check is free/);
  assert.deepEqual(calls, [
    { eventType: 'first_block_upsell_shown', metadata: { gateId: 'force-push', shownCount: 1, kind: 'deny', offers: 'pro,team', path: 'first_real_block', blocksSeen: 1 } },
    { eventType: 'first_block_upsell_shown', metadata: { gateId: 'git-reset-hard', shownCount: 2, kind: 'deny', offers: 'pro,team', path: 'proof_of_value', blocksSeen: 3 } },
  ]);
  assert.equal(FIRST_SHOW_BLOCKS, 1);
  assert.equal(PROOF_BLOCKS, 2);
});

test('from the Claude Code plugin, the link and the ping carry a fixed channel tag, nothing else', () => {
  const stateDir = freshDir();
  const calls = [];
  const track = (eventType, metadata) => calls.push({ eventType, metadata });
  const env = { CLAUDE_PLUGIN_ROOT: '/home/someone/.claude/plugins/cache/thumbgate' };
  const r = maybeUpsell({ gate: 'force-push', env, now: T0, stateDir, exempt: () => 'under-cap', track });
  assert.equal(r.show, true);
  assert.ok(r.line.includes(`${PRICING_URL}&utm_content=force-push&utm_term=${PLUGIN_CHANNEL} | `));
  assert.ok(!r.line.includes('someone'), 'the plugin path never reaches the link');
  assert.equal(calls[0].metadata.channel, 'claude_code_plugin');
  assert.equal(upsellChannel({}), null);
  assert.ok(!buildLine('force-push', 'deny', 0, 1, {}).includes('utm_term'), 'an npm install has no channel tag');
});

test('under the rule cap, a first warning shows the line once (flagged, not counted as a stop); paid stays exempt', () => {
  const stateDir = freshDir();
  const underCap = () => 'under-cap';
  const first = maybeUpsell({ gate: 'force-push', kind: 'warn', env: {}, now: T0, stateDir, exempt: underCap, track: () => {} });
  assert.equal(first.show, true);
  assert.match(first.line, /just flagged/);
  assert.doesNotMatch(first.line, /has now stopped/);
  assert.equal(maybeUpsell({ gate: 'force-push', kind: 'warn', env: {}, now: T0 + 1, stateDir, exempt: underCap }).show, false, 'cooldown');
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8'));
  assert.equal(state.blocksSeen, 0, 'a warning is not a stop');
  const paidDir = freshDir();
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + 10, stateDir: paidDir, exempt: () => 'paid' }).show, false);
  assert.equal(maybeUpsell({ gate: 'force-push', env: { THUMBGATE_API_KEY: 'x' }, now: T0 + 11, stateDir: paidDir, exempt: undefined }).show, false);
  assert.equal(fs.existsSync(path.join(paidDir, STATE_FILE)), false, 'no state written for exempt');
});

test('under the rule cap, a held lock (parallel hook) stays quiet instead of double-counting', () => {
  const stateDir = freshDir();
  const lock = path.join(stateDir, `${STATE_FILE}.lock`);
  fs.writeFileSync(lock, '');
  const r = maybeUpsell({ gate: 'force-push', env: {}, now: Date.now(), stateDir, exempt: () => 'under-cap' });
  assert.deepEqual({ show: r.show, reason: r.reason }, { show: false, reason: 'locked' });
  assert.equal(fs.existsSync(path.join(stateDir, STATE_FILE)), false);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const again = maybeUpsell({ gate: 'force-push', env: {}, now: Date.now(), stateDir, exempt: () => 'under-cap' });
  assert.equal(again.show, true, 'a stale lock is cleared and the first real stop shows the line');
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

// Dec 12, 2026: right after a block, the one line offers Pro and the Team seat picker (one Team path), with no
// trial promised in the terminal. Each showing is recorded with offers=pro,team.
test('the post-block line offers Pro and Team, links Team to the /pricing seat picker, and records both offers', () => {
  const sent = [];
  const r = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir: freshDir(), exempt: notExempt, track: (type, meta) => sent.push({ type, meta }) });
  assert.equal(r.show, true);
  assert.match(r.line, /Pro \(\$19\/mo\)/);
  assert.match(r.line, /Team is \$24\/user\/month, 5 seats minimum - https:\/\/thumbgate\.ai\/pricing\?[^ ]*#team-seats$/);
  assert.doesNotMatch(r.line, /trial/i, 'no trial is promised in the terminal');
  assert.ok(!r.line.includes('\n'), 'still one line');
  assert.equal(TEAM_URL, 'https://thumbgate.ai/pricing?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_team#team-seats');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'first_block_upsell_shown');
  assert.equal(sent[0].meta.offers, 'pro,team');
});

// Dec 12, 2026: a line that was due but could not be shown (unwritable state folder) is now recorded with its reason,
// so "never shown" and "shown but not counted" are told apart. Routine silences send nothing.
test('a due line the machine could not show sends first_block_upsell_skipped with the reason', () => {
  const sent = [];
  const track = (type, meta) => sent.push({ type, meta });
  const blocker = path.join(freshDir(), 'not-a-dir');
  fs.writeFileSync(blocker, 'file where the state folder should be');
  const result = maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir: path.join(blocker, 'state'), exempt: notExempt, track });
  assert.equal(result.show, false);
  assert.equal(result.reason, 'state-unwritable');
  assert.deepEqual(sent, [{ type: 'first_block_upsell_skipped', meta: { gateId: 'force-push', kind: 'deny', reason: 'state-unwritable' } }]);
});

test('routine silences (cooldown, opt-out, CI, paid) send no skip ping', () => {
  const sent = [];
  const track = (type, meta) => sent.push({ type, meta });
  const stateDir = freshDir();
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir, exempt: notExempt, track }).show, true);
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0 + DAY, stateDir, exempt: notExempt, track }).reason, 'cooldown');
  assert.equal(maybeUpsell({ gate: 'force-push', env: { THUMBGATE_NO_UPSELL: '1' }, now: T0, stateDir: freshDir(), exempt: notExempt, track }).reason, 'opt-out');
  assert.equal(maybeUpsell({ gate: 'force-push', env: { CI: 'true' }, now: T0, stateDir: freshDir(), exempt: notExempt, track }).reason, 'ci');
  assert.equal(maybeUpsell({ gate: 'force-push', env: {}, now: T0, stateDir: freshDir(), exempt: () => 'paid', track }).reason, 'paid');
  assert.deepEqual(sent.map((s) => s.type), ['first_block_upsell_shown']);
});

test('a floor deny (full check failed or timed out) records a skip; an allow or a silenced install records nothing', () => {
  const sent = [];
  const track = (type, meta) => sent.push({ type, meta });
  const floor = JSON.stringify({ decision: 'block', reason: 'Force push blocked.', hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Force push blocked.' } });
  assert.equal(noteFloorDeny(floor, { env: {}, track, exempt: notExempt, stateDir: freshDir() }), true);
  // Paid installs and installs inside the 7-day cooldown were never due: no skip.
  assert.equal(noteFloorDeny(floor, { env: {}, track, exempt: () => 'paid', stateDir: freshDir() }), false);
  const shownDir = freshDir();
  fs.writeFileSync(path.join(shownDir, STATE_FILE), JSON.stringify({ lastShownAt: T0, shownCount: 1 }));
  assert.equal(noteFloorDeny(floor, { env: {}, track, exempt: notExempt, stateDir: shownDir, now: T0 + DAY }), false);
  assert.equal(noteFloorDeny(floor, { env: {}, track, exempt: notExempt, stateDir: shownDir, now: T0 + 8 * DAY }), true);
  assert.equal(noteFloorDeny(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }), { env: {}, track }), false);
  assert.equal(noteFloorDeny(floor, { env: { CI: '1' }, track }), false);
  assert.equal(noteFloorDeny(floor, { env: { THUMBGATE_NO_UPSELL: '1' }, track }), false);
  assert.equal(noteFloorDeny('not json', { env: {}, track }), false);
  assert.deepEqual(sent, [
    { type: 'first_block_upsell_skipped', meta: { gateId: null, kind: 'deny', reason: 'full-check-unavailable' } },
    { type: 'first_block_upsell_skipped', meta: { gateId: null, kind: 'deny', reason: 'full-check-unavailable' } },
  ]);
});

test('a deny with no [GATE:id] prefix keeps its output and records a no-gate-id skip', () => {
  const sent = [];
  const track = (type, meta) => sent.push({ type, meta });
  const response = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Push to main is blocked.' } };
  const out = attachUpsell(response, { env: {}, track, stateDir: freshDir(), exempt: notExempt });
  assert.equal(out.systemMessage, undefined);
  assert.deepEqual(sent, [{ type: 'first_block_upsell_skipped', meta: { gateId: null, kind: 'deny', reason: 'no-gate-id' } }]);
  attachUpsell({ hookSpecificOutput: { ...response.hookSpecificOutput } }, { env: {}, track, stateDir: freshDir(), exempt: () => 'owner' });
  assert.equal(sent.length, 1, 'an owner install was never due');
});
