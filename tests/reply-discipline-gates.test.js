'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gates = require('../scripts/reply-discipline-gates');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('replies that hand the person manual steps are denied; 2FA is exempt', () => {
  for (const text of [
    'Please paste the API key here.',
    'You need to open Settings and add the connector.',
    'Sign in and click Approve.',
    'Can you run npm test on your Mac?',
  ]) {
    const r = gates.evaluateReply('mcp__hearthbot__post_message', { text });
    assert.equal(r.deny, true, text);
    assert.equal(r.rule, 'no-manual-steps');
  }
  assert.equal(gates.evaluateReply('mcp__hearthbot__post_message', { text: 'GitHub asks for your 2FA code; you need to type it on your phone.' }).deny, false);
  assert.equal(gates.evaluateReply('mcp__hearthbot__post_message', { text: 'I opened PR #12 and I am watching its checks.' }).deny, false);
  assert.equal(gates.evaluateReply('mcp__hearthbot__post_message', { text: 'Please paste the API key here. We can configure 2FA later.' }).deny, true, '2FA elsewhere does not exempt an unrelated step');
  const card = gates.evaluateReply('mcp__hearthbot__request_decision', { question: 'Pick one', options: [{ label: 'A', consequence: 'You need to run the script yourself.' }] });
  assert.equal(card.deny, true, 'decision cards are checked too');
});

test('status-list hand-offs are caught; approval questions and reports are not', () => {
  // Real lines from a 12 Dec 2026 cloud session that the owner thumbed down.
  for (const text of [
    'These items still need you:',
    'Buy more Linear AI credits; that\'s a paid purchase, so it\'s your call.',
    '- Reconnect Slack in your claude.ai connector settings.',
    'Remove or merge the duplicate dev.to post; it needs your login.',
    'Items needing the owner, already reported.',
    '2. Top up the agent credits.',
  ]) {
    assert.ok(gates.findManualStep(text), text);
  }
  for (const text of [
    'Nothing needs you.',
    'Want me to send this draft to Dana by email?',
    'It needs your OK before I post it.',
    'I queued it on your Mac: issue 6202.',
    'Reconnected the connector and retried the send.',
    'Signed in to dev.to through the Mac loop and unpublished the copy.',
    'No action needs you right now.',
    'It looked for wording like "you need to" and "please paste", not "these items still need you".',
    'The gate matches `please paste` and `that\'s your call`.',
  ]) {
    assert.equal(gates.findManualStep(text), null, text);
  }
});

test('a completion claim in a reply needs proof from this turn', () => {
  const transcript = path.join(tmp('tg-rdg-'), 't.jsonl');
  const user = { type: 'user', message: { content: [{ type: 'text', text: 'ship it' }] } };
  fs.writeFileSync(transcript, `${JSON.stringify(user)}\n`);
  const noProof = gates.evaluateReply('mcp__hearthbot__post_message', { text: 'It is deployed and verified.' }, { transcript_path: transcript });
  assert.equal(noProof.deny, true);
  assert.equal(noProof.rule, 'proof-before-claim');
  const namedOnly = gates.evaluateReply('mcp__hearthbot__post_message', { text: 'All tests are passing; npm test confirms it.' }, { transcript_path: transcript });
  assert.equal(namedOnly.deny, true, 'naming a check in the reply is not proof');

  const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'curl -s https://thumbgate.ai/health' } }] } };
  const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', content: '{"status":"ok","version":"1.42.2"}' }] } };
  fs.appendFileSync(transcript, `${JSON.stringify(toolUse)}\n${JSON.stringify(toolResult)}\n`);
  const withProof = gates.evaluateReply('mcp__hearthbot__post_message', { text: 'It is deployed and verified: curl /health shows 1.42.2.' }, { transcript_path: transcript });
  assert.equal(withProof.deny, false);

  // Proof from an earlier turn does not count.
  fs.appendFileSync(transcript, `${JSON.stringify(user)}\n`);
  assert.equal(gates.evaluateReply('mcp__hearthbot__post_message', { text: 'Still deployed and verified.' }, { transcript_path: transcript }).deny, true);
});

test('gates are off by default and on with THUMBGATE_PR_DISCIPLINE=1 or config/pr-discipline.json', () => {
  const dir = tmp('tg-rdg-cfg-');
  assert.equal(gates.loadConfig({ cwd: dir, env: {} }).enabled, false);
  assert.equal(gates.loadConfig({ cwd: dir, env: { THUMBGATE_PR_DISCIPLINE: '1' } }).enabled, true);
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'config', 'pr-discipline.json'), JSON.stringify({ enabled: true }));
  assert.equal(gates.loadConfig({ cwd: dir, env: {} }).enabled, true);
});

async function capture(fn) {
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  try { await fn(); } finally { process.stdout.write = orig; }
  return chunks.map((c) => JSON.parse(c));
}

test('main emits hook-format deny and Stop block, and stays quiet when off', async () => {
  const transcript = path.join(tmp('tg-rdg-stop-'), 't.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Please paste the token and I will continue.' }] } })}\n`);
  const on = { THUMBGATE_PR_DISCIPLINE: '1' };
  const [pre, stop, stopAgain, off] = await capture(async () => {
    await gates.main('pre', { env: on, stdin: JSON.stringify({ tool_name: 'mcp__hearthbot__post_message', tool_input: { text: 'You need to click Approve in Settings.' } }) });
    await gates.main('stop', { env: on, stdin: JSON.stringify({ transcript_path: transcript }) });
    await gates.main('stop', { env: on, stdin: JSON.stringify({ transcript_path: transcript, stop_hook_active: true }) });
    await gates.main('pre', { env: {}, stdin: JSON.stringify({ tool_name: 'mcp__hearthbot__post_message', tool_input: { text: 'You need to click Approve.' } }) });
  });
  assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(stop.decision, 'block');
  assert.deepEqual(stopAgain, {}, 'blocks once, never loops');
  assert.deepEqual(off, {});
});

test('prompt and limit statements need a basis', () => {
  const blocked = [
    'A permission prompt is waiting on your phone.',
    'The approval request is still pending.',
    "There's a permission prompt open in the release thread.",
    'The daily limit was reached, so nothing more can post today.',
    'We hit the weekly usage limit.',
    'The API is rate limited.',
    'The release thread is stuck on a prompt.',
    'The job will retry because the API is rate limited.',
    'There is no workaround, and the daily limit was reached.',
    "We haven't hit the daily limit, but we hit the weekly limit.",
    'If the approval prompt is open, wait; the permission prompt is open.',
    'The deployment shows no errors, but the daily limit was reached.',
    'I checked the logs, and the daily limit was reached.',
    'The daily cap is not hit; the weekly cap was reached.',
    'We exceeded our daily limit.',
    'Our daily limits are exhausted.',
    'The job has no errors and the API is rate limited.',
    'The dashboard shows the account name and the permission prompt is open.',
    'I have not checked the permission prompt; the daily limit was reached.',
    'The job failed after the daily limit was reached.',
    'The daily limit was reached, should I wait?',
    'If you want, I can retry, but the job failed because the API is rate limited.',
    'The permission prompt for the release command is waiting.',
    'This is a case where the daily limit was reached.',
    'I added a test for the case where it retries, and the daily limit was reached.',
  ];
  for (const text of blocked) {
    const r = gates.evaluateReply('mcp__hearthbot__post_message', { text });
    assert.equal(r.rule, 'state-claim-basis', text);
    assert.equal(r.deny, true, text);
  }
  const allowed = [
    'A permission prompt is waiting, checked 3:40 PM.',
    'The daily limit was reached, according to the API response.',
    'Unchecked, last known from an old note: the daily limit was reached.',
    'I think we hit the daily limit.',
    "We haven't hit the daily limit.",
    "We hadn't reached the weekly quota.",
    "I've hit my usage limit.",
    "I'm at my daily limit.",
    'I am out of my usage quota.',
    'The permission prompt is closed and the dashboard is showing no errors.',
    'Have we hit the daily limit?',
    'The alert fires as soon as the rate limit is exceeded.',
    'Retry after the daily limit is reached.',
    'Whether the daily limit was reached is unclear.',
    'The permission prompt is open and checked 3:40 PM.',
    'The daily limit was reached and checked at 3 PM.',
    'The permission prompt is open (15:40 UTC).',
    'The daily limit was reached at 15:40 UTC.',
    'If the job fails because the API is rate limited, retry later.',
    'The daily limit was reached (source: API response).',
    'The permission prompt is open (source: current UI screenshot).',
    'Are we at the weekly quota?',
    'The daily limit was reached, but I have not checked it.',
    'The API returned 429, so we are rate limited.',
    'Checked at 3 PM: the daily limit was reached.',
    'I have reached the weekly usage limit.',
    'If the daily limit is reached, the job waits.',
    'No permission prompt is open.',
    'A permission prompt will show up when the merge runs.',
    'I raised the spending limit setting in the docs.',
    'The test asserts `the daily limit was reached` is caught.',
    'Claude Code asks for approval before writes.',
    'I added a test for the case where the daily limit is reached.',
    'The retry loop handles the case in which the rate limit is reached.',
    'Each time the daily limit is reached, the queue holds the message.',
  ];
  for (const text of allowed) assert.equal(gates.findUnbasedStateClaim(text), null, text);
});

test('without a transcript, proof comes from this session\'s recent audit-trail calls only', () => {
  const now = Date.parse('2026-12-29T20:00:00Z');
  const auditLogPath = path.join(tmp('reply-audit-'), 'audit-trail.jsonl');
  const entry = (over) => JSON.stringify({ sessionId: 's1', decision: 'allow', timestamp: '2026-12-29T19:59:00Z', toolName: 'Bash', toolInput: { command: 'node --test tests/a.test.js' }, ...over });
  const run = (lines, payload = { session_id: 's1', transcript_path: '' }) => {
    fs.writeFileSync(auditLogPath, `${lines.join('\n')}\n`);
    return gates.evaluateReply('mcp__hearthbot__post_message', { text: 'It is now fixed.' }, payload, { auditLogPath, now }).deny;
  };
  assert.equal(run([entry()]), false);
  assert.equal(run([]), true, 'no calls');
  assert.equal(run([entry({ toolInput: { command: 'ls' } })]), true, 'not a check');
  assert.equal(run([entry({ sessionId: 's2' })]), true, 'another session');
  assert.equal(run([entry({ decision: 'deny' })]), true, 'a blocked call never ran');
  assert.equal(run([entry({ decision: 'warn' })]), false, 'a warned call ran');
  assert.equal(run([entry({ decision: 'deny', enforcedDecision: 'warn' })]), false, 'a deny turned into a warning ran');
  for (const decision of ['deny', 'ask']) {
    assert.equal(run([entry(), entry({ decision, toolInput: {} })]), true, `later ${decision} cancels the allow`);
  }
  assert.equal(run([entry(), entry({ decision: 'deny', toolInput: { command: 'rm -rf x' } })]), false, 'another blocked call');
  assert.equal(run([entry({ timestamp: '2026-12-29T19:00:00Z' })]), true, 'too old');
  assert.equal(run([entry({ toolName: 'mcp__hearthbot__update_progress_checklist' })]), true, 'own prose');
  assert.equal(run([entry()], { transcript_path: '' }), true, 'no session id');
});
