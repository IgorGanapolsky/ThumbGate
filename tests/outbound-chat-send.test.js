'use strict';
// Cursor field report (2026-12-01): Teams Graph sends and URLs held in shell variables went out unseen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chat-send-'));
process.env.HOME = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_NO_TELEMETRY = '1';

const engine = require('../scripts/gates-engine');
const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
const chatGate = gates.find((g) => g.id === 'outbound-chat-send');
const emailGate = gates.find((g) => g.id === 'outbound-email-send');

function hits(gate, toolName, toolInput) {
  return engine.matchGate(gate, toolName, toolInput).matched === true;
}

test('the chat-send gate ships warn-only', () => {
  assert.equal(chatGate.action, 'warn');
});

test('Teams, Slack and webhook sends are seen', () => {
  const sends = [
    'curl -X POST https://graph.microsoft.com/v1.0/chats/19:abc/messages -d @body.json',
    'curl -s --json @m.json https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/1/replies',
    'curl https://acme.webhook.office.com/webhookb2/x -d "{}"',
    'curl -X POST https://slack.com/api/chat.postMessage --data "channel=C1"',
    'python3 -c "import requests; requests.post(\'https://hooks.slack.com/services/T/B/X\', json={})"',
  ];
  for (const command of sends) assert.ok(hits(chatGate, 'Bash', { command }), command);
});

test('a URL held in a shell variable is expanded before matching', () => {
  const command = 'URL="https://graph.microsoft.com/v1.0/chats/19:abc/messages"; curl -X POST "$URL" --data "$BODY"';
  assert.ok(hits(chatGate, 'Bash', { command }));
  const exported = 'export TEAMS=https://graph.microsoft.com/v1.0/chats/1/messages && curl -X POST ${TEAMS} -d @b.json';
  assert.ok(hits(chatGate, 'Bash', { command: exported }));
});

test('an HTTP tool request body is read', () => {
  assert.ok(hits(chatGate, 'http_request', {
    method: 'POST',
    url: 'https://graph.microsoft.com/v1.0/chats/1/messages',
    body: { body: { content: 'hello team' } },
  }));
  assert.ok(hits(chatGate, 'http_request', {
    method: 'POST',
    endpoint: 'https://graph.microsoft.com/v1.0/chats/1/messages',
    body: { body: { content: 'hello' } },
  }), 'endpoint alias');
});

test('a body that only mentions a send tool is not an email send', () => {
  assert.ok(!hits(emailGate, 'mcp__github__create_issue', { body: 'send_message is confusing; rename it' }));
});

test('reading Teams messages is not a send', () => {
  assert.ok(!hits(chatGate, 'Bash', { command: 'curl -s https://graph.microsoft.com/v1.0/chats/19:abc/messages' }));
  assert.ok(!hits(chatGate, 'Bash', { command: 'git log --oneline -5' }));
});

test('Graph sendMail is caught by the email floor', () => {
  assert.ok(hits(emailGate, 'Bash', { command: 'curl -X POST https://graph.microsoft.com/v1.0/me/sendMail -d @m.json' }));
  assert.ok(hits(emailGate, 'Bash', { command: 'M=https://graph.microsoft.com/v1.0/me/sendMail; curl -X POST "$M" -d @m.json' }));
});
