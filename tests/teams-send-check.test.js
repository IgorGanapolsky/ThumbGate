'use strict';
// Cursor's review (1 Dec 2026): most of the day's messages went out as Microsoft Teams Graph sends that ThumbGate
// never saw. Every Graph send (agent tool, MCP, shell) now gets a warning, never a block.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { evaluateTeamsSend, teamsSendKind } = require('../scripts/teams-send-check');

const check = (tool_name, tool_input) => evaluateTeamsSend({ tool_name, tool_input }, {});

test('an MCP Teams send without a mention or link warns and names both', () => {
  const r = check('mcp__ms365__send-chat-message', { chatId: '19:abc', body: { content: 'Deploy is done' } });
  assert.equal(r.decision, 'warn');
  assert.deepEqual(r.missing, ['an @mention tag', 'a link']);
});

test('a complete Teams send still warns once, with nothing missing', () => {
  const r = check('teams_send_channel_message', { content: '<at id="0">Dana</at> review https://github.com/x/y/pull/1', mentions: [{ id: 0 }] });
  assert.equal(r.decision, 'warn');
  assert.deepEqual(r.missing, []);
});

test('Graph sends from the shell are caught', () => {
  assert.equal(teamsSendKind('Bash', { command: "curl -X POST https://graph.microsoft.com/v1.0/chats/19:abc/messages -d '{\"body\":{\"content\":\"hi\"}}'" }), 'shell-graph');
  assert.equal(teamsSendKind('Bash', { command: 'New-MgChatMessage -ChatId $c -Body @{content="hi"}' }), 'shell-graph');
  assert.equal(teamsSendKind('Bash', { command: 'curl https://graph.microsoft.com/v1.0/chats/19:abc/messages' }), null, 'a GET is a read');
});

test('a generic Graph tool posting to a channel messages endpoint is caught', () => {
  assert.equal(teamsSendKind('mcp__graph__graph_request', { method: 'POST', path: '/teams/t1/channels/c1/messages', body: { content: 'x' } }), 'graph-tool');
  assert.equal(teamsSendKind('mcp__graph__graph_request', { method: 'GET', path: '/teams/t1/channels/c1/messages' }), null);
});

test('the Graph endpoint URL is not counted as a link in the message', () => {
  const r = check('Bash', { command: "curl -X POST https://graph.microsoft.com/v1.0/chats/19:abc/messages -d '{\"body\":{\"content\":\"hi\"}}'" });
  assert.ok(r.missing.includes('a link'));
  const g = check('mcp__graph__graph_request', { method: 'POST', url: 'https://graph.microsoft.com/v1.0/teams/t/channels/c/messages', body: { body: { content: 'hi' } } });
  assert.ok(g.missing.includes('a link'));
});

test('reads, lists and other chat tools pass silently', () => {
  assert.equal(check('mcp__ms365__list-chat-messages', { chatId: '19:abc' }), null);
  assert.equal(check('mcp__Slack__slack_send_message', { text: 'hi' }), null);
  assert.equal(evaluateTeamsSend({ tool_name: 'teams_send_message', tool_input: { content: 'x' } }, { THUMBGATE_TEAMS_SEND_CHECK: '0' }), null);
});

test('gate-check surfaces the Teams warning and does not deny', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-teams-'));
  const env = { ...process.env, HOME: home };
  delete env.THUMBGATE_STRICT_ENFORCEMENT;
  // A send as the person needs an evidence file first (outbound-message-as-user, 1 Dec 2026).
  const proof = path.join(home, 'claim-evidence.md');
  fs.writeFileSync(proof, 'Deploy run: https://example.test/run/1\n');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'gate-satisfy.js'), '--gate', 'outbound_send_evidence', '--evidence', proof], { cwd: home, env, encoding: 'utf8' });
  const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'gate-check'], {
    cwd: home,
    input: JSON.stringify({ tool_name: 'mcp__ms365__send-chat-message', tool_input: { chatId: '19:abc', body: { content: 'Deploy is done' } }, hook_event_name: 'PreToolUse', cwd: home }),
    env,
    encoding: 'utf8',
  }));
  assert.notEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.additionalContext, /teams-graph-send/);
});
