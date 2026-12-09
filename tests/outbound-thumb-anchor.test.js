'use strict';

// Field report, 9 Dec 2026 ("never post bot slop!"): a thumbs-down about posts was filed under the last tool call, a
// script that only read a PR's votes. It must attach to the latest outbound action, store as advice only when none is
// near, and a read must never count toward a block.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sendGate = require('../scripts/send-gate');
const { isReadOnlyCommand } = require('../scripts/read-only-calls');
const ltc = require('../scripts/lesson-to-check');

function session(steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-anchor-'));
  const sessionId = `sess-${path.basename(root)}`;
  fs.mkdirSync(path.join(root, 'proj'));
  const rows = [{ type: 'user', sessionId, uuid: 'u1', message: { role: 'user', content: 'review PR 9152 and comment' } }];
  steps.forEach((step, i) => rows.push({ type: 'assistant', sessionId, uuid: `a${i}`, message: { id: `msg_${i}`, role: 'assistant', content: [{ type: 'tool_use', name: step.tool, input: step.input }] } }));
  fs.writeFileSync(path.join(root, 'proj', `${sessionId}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { root, sessionId };
}

function capture(steps, text = 'never post bot slop!', change = 'post two or three short plain sentences') {
  const { root, sessionId } = session(steps);
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-anchor-fb-'));
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_TRANSCRIPTS_DIR = root;
  try {
    const { captureFeedback } = require('../scripts/feedback-loop');
    return captureFeedback({
      signal: 'down', context: text, whatWentWrong: text, whatToChange: change,
      transcriptSessionId: sessionId, reviewOrigin: 'human', actor: 'human',
    });
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; delete process.env.THUMBGATE_TRANSCRIPTS_DIR; }
}

const POST = { tool: 'Bash', input: { command: 'gh pr comment 9152 --body "LGTM overall, a few notes"' } };
const READ_SCRIPT = { tool: 'Bash', input: { command: 'python3 pr_votes.py 9152' } };

test('a thumbs-down about a post attaches to the post, not to the read that ran after it', () => {
  const result = capture([POST, READ_SCRIPT]);
  const action = result.feedbackEvent.lastAction;
  assert.match(action.command, /^gh pr comment 9152/);
  assert.equal(result.feedbackEvent.outboundAnchor, 'attached');
});

test('with no outbound action near, the lesson is advice only and says so', () => {
  const result = capture([READ_SCRIPT, { tool: 'Bash', input: { command: 'git log --oneline' } }]);
  assert.equal(result.feedbackEvent.lastAction, null);
  assert.equal(result.feedbackEvent.outboundAnchor, 'none');
  assert.match(JSON.stringify(result), /advice only: it blocks nothing until a gate is built from it. It is about something you sent/);
});

test('a thumbs-down that is not about something sent still attaches to the last call', () => {
  const result = capture([POST, { tool: 'Bash', input: { command: 'npm run build' } }], 'the build broke the bundle', 'run the build before pushing');
  assert.match(result.feedbackEvent.lastAction.command, /^npm run build/);
  assert.equal(result.feedbackEvent.outboundAnchor, undefined);
});

test('outbound calls: chat posts, sent mail and gh writes, but not reads or drafts', () => {
  assert.ok(sendGate.isOutboundCall('mcp__Slack__slack_send_message', { text: 'hi' }));
  assert.ok(sendGate.isOutboundCall('mcp__Gmail__send_message', { to: 'a@b.c' }));
  assert.ok(sendGate.isOutboundCall('Bash', { command: 'gh api repos/o/r/pulls/1/reviews -X POST -f body=ok' }));
  assert.ok(sendGate.isOutboundCall('Bash', { command: 'gh pr review 9 --approve' }));
  assert.ok(!sendGate.isOutboundCall('Bash', { command: 'gh pr view 9152 --json reviews' }));
  assert.ok(!sendGate.isOutboundCall('Bash', { command: 'gh api repos/o/r/pulls/1/reviews' }));
  assert.ok(!sendGate.isOutboundCall('mcp__Gmail__create_draft', { to: 'a@b.c' }));
  assert.ok(!sendGate.isOutboundCall('Read', { file_path: '/tmp/x' }));
});

test('talk about sending is recognised, other talk is not', () => {
  assert.ok(sendGate.isAboutSend('never post bot slop!'));
  assert.ok(sendGate.isAboutSend('that comment was too long'));
  assert.ok(!sendGate.isAboutSend('the build broke the bundle'));
});

test('a send thumb with no outbound action keys nowhere; other downs keep their key (no retroactive loosening)', () => {
  for (const command of ['cat package.json', 'git log --oneline', 'curl -s https://thumbgate.ai/health', 'python3 get_pr_status.py 9152', 'npm run stats']) {
    assert.equal(isReadOnlyCommand(command), true, command);
    assert.equal(ltc.actionKeyOf({ outboundAnchor: 'none', lastAction: { tool: 'Bash', command } }), null, command);
    assert.ok(ltc.actionKeyOf({ lastAction: { tool: 'Bash', command } }), `${command} keeps the key it had`);
  }
  for (const command of ['python3 post_review.py 9152', 'rm -rf build', 'curl -X POST https://x.test/y', 'npm publish --access public']) {
    assert.equal(isReadOnlyCommand(command), false, command);
  }
  assert.ok(ltc.actionKeyOf({ lastAction: { tool: 'Bash', command: 'npm publish --access public' } }));
});

test('nouns for things in code are not about a send', () => {
  const { isAboutSend } = require('../scripts/send-gate');
  for (const t of ['bad commit message', 'remove that code comment', 'the error message is wrong']) assert.equal(isAboutSend(t), false, t);
  for (const t of ['never post bot slop', 'that message was wrong', 'the comment on the PR']) assert.equal(isAboutSend(t), true, t);
});

test('a gh api graphql query is a read, not a send', () => {
  const { isOutboundCall } = require('../scripts/send-gate');
  assert.equal(isOutboundCall('Bash', { command: 'gh api graphql -f query=\'{ viewer { login } }\'' }), false);
  assert.equal(isOutboundCall('Bash', { command: 'gh api -X POST repos/o/r/issues/1/comments -f body=hi' }), true);
});

test('a search that names a gh command is not a send', () => {
  const { isOutboundCall } = require('../scripts/send-gate');
  assert.equal(isOutboundCall('Bash', { command: "rg 'gh pr comment' scripts" }), false);
});

test('a read-named script with an output option is not a read', () => {
  assert.equal(isReadOnlyCommand('node scripts/docs-drift-check.js --report=README.md'), false);
  assert.equal(isReadOnlyCommand('python3 get_pr_status.py 9152 > out.txt'), false);
  assert.equal(isReadOnlyCommand('python3 get_pr_status.py 9152'), true);
});

test('quoted command names and explicit GET are not sends; a none row never builds a block', () => {
  const { isOutboundCall } = require('../scripts/send-gate');
  assert.equal(isOutboundCall('Bash', { command: "git commit -m 'document gh pr comment usage'" }), false);
  assert.equal(isOutboundCall('Bash', { command: 'gh api --method GET search/issues -f q=thumbgate' }), false);
  assert.equal(isOutboundCall('Bash', { command: 'gh pr comment 12 --body "hi there"' }), true);
  assert.equal(ltc.commandOf({ outboundAnchor: 'none', failedCommand: 'npm test' }), null);
  assert.equal(ltc.commandOf({ failedCommand: 'npm test' }), 'npm test');
});

test('a graphql mutation is a send; a graphql query is not', () => {
  const { isOutboundCall } = require('../scripts/send-gate');
  assert.equal(isOutboundCall('Bash', { command: "gh api graphql -f query='mutation { addComment(input:{}) { clientMutationId } }'" }), true);
  assert.equal(isOutboundCall('Bash', { command: "gh api graphql -f query='{ viewer { login } }'" }), false);
});

test('chained commands are judged part by part; shell strings and substitutions still count', () => {
  const { isOutboundCall, isAboutSend } = require('../scripts/send-gate');
  assert.equal(isOutboundCall('Bash', { command: 'curl -X GET https://x.test && gh pr comment 1 --body hi' }), true);
  assert.equal(isOutboundCall('Bash', { command: 'cd repo && bash -c "gh pr comment 1 --body hi"' }), true);
  assert.equal(isOutboundCall('Bash', { command: 'x="$(gh pr comment 1 --body hi)"' }), true);
  assert.equal(isOutboundCall('Bash', { command: 'gh -R o/r pr comment 1 --body hi' }), true);
  assert.equal(isOutboundCall('Bash', { command: 'gh api repos/o/r/issues/1/comments --input body.json' }), true);
  for (const t of ['comment out the test', 'the POST request failed', 'post-install script', 'you wrote over my file']) assert.equal(isAboutSend(t), false, t);
});

test('a thumb that mentions a send but sits on a non-read call keeps that call and its key', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-keep-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const { captureFeedback } = require('../scripts/feedback-loop');
  const r = captureFeedback({ signal: 'down', context: 'never send force pushes without asking', whatWentWrong: 'force push sent without asking', lastAction: { tool: 'Bash', command: 'git push --force origin main' }, tags: ['git'] });
  const rows = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows[rows.length - 1];
  assert.notEqual(row.outboundAnchor, 'none');
  assert.ok(ltc.actionKeyOf(row), 'keeps a key');
  assert.ok(r);
});

test('a chained send is keyed on the send, not on the read before it', () => {
  const { sendPartOf } = require('../scripts/send-gate');
  assert.equal(sendPartOf('cd repo && git status && gh pr comment 5 --body x'), 'gh pr comment 5 --body x');
  assert.equal(ltc.actionKeyOf({ failedCommand: sendPartOf('cd repo && gh pr comment 5 --body x') }).startsWith('gh pr comment'), true);
  assert.equal(sendPartOf('gh api repos/o/r/issues/1/comments \\\n  -f body=hi'), 'gh api repos/o/r/issues/1/comments    -f body=hi');
  assert.ok(sendPartOf('gh api repos/o/r/issues/1/comments -fbody=hi'));
  assert.equal(sendPartOf("rg 'git push' docs"), null);
});

test('a read that names a risky command in quotes does not keep its own key', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quoted-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const { captureFeedback } = require('../scripts/feedback-loop');
  captureFeedback({ signal: 'down', context: 'never post bot slop', whatWentWrong: 'posted a bad comment', lastAction: { tool: 'Bash', command: 'rg "git push" docs' }, tags: ['chat'] });
  const rows = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[rows.length - 1].outboundAnchor, 'none');
});
