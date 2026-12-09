'use strict';

// Field report 9 Dec 2026 (30/100): a 👍 on a reply was filed under the tab-close call that came before it, and the
// reply offered to pre-approve that call. Praise rates the reply and never creates, offers or counts a permission.
const test = require('node:test');
const assert = require('node:assert/strict');
const { incidentFrom, itemsOf } = require('../scripts/transcript-incident');

const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const said = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const ran = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });

test('a reply written after the last tool call is flagged, so a thumb rates the reply', () => {
  const incident = incidentFrom(itemsOf([user('close the tab and tell me what you found'), ran('mcp__browser__tabs_close', { tabId: 7 }), said('Closed it. The sign-in page was fine.')]));
  assert.equal(incident.repliedAfterAction, true);
});

test('a tool call that is the last step is not flagged: a thumb on it still rates that call', () => {
  const incident = incidentFrom(itemsOf([user('list the files'), said('Listing.'), ran('Bash', { command: 'ls' })]));
  assert.equal(incident.repliedAfterAction, false);
  assert.equal(incident.lastAction.tool, 'Bash');
});

test('the praised reply and its request are kept when the tool call is not credited', () => {
  const incident = incidentFrom(itemsOf([user('close the tab and tell me what you found'), ran('mcp__browser__tabs_close', { tabId: 7 }), said('Closed it. The sign-in page was fine.')]));
  const text = incident.repliedWindow.map((m) => m.content).join('\n');
  assert.match(text, /close the tab and tell me/);
  assert.match(text, /sign-in page was fine/);
  assert.equal(incidentFrom(itemsOf([user('ls'), ran('Bash', { command: 'ls' })])).repliedWindow, null);
});

test('a thumbs-down that carries a rated turn still revokes an earlier approval', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const auto = require('../scripts/thumbs-up-auto-approve');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-revoke-'));
  auto.runCli(['on', '--min', '1'], { feedbackDir: dir, log: () => {} });
  const row = (signal, extra = {}) => ({ signal, reviewOrigin: 'human', lastAction: { tool: 'Bash', command: 'git status' }, ...extra });
  const write = (rows) => fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  write([row('positive')]);
  assert.ok(auto.approvalFor('Bash', { command: 'git status' }, { feedbackDir: dir, cwd: dir }), 'a plain 👍 on the command approves it');
  write([row('positive'), row('negative', { ratedTurn: { request: 'status?', reply: 'it is clean' } })]);
  assert.equal(auto.approvalFor('Bash', { command: 'git status' }, { feedbackDir: dir, cwd: dir }), null, 'the 👎 revokes');
});

test('a transcript that ends with the 👍 prompt is cut before it, so the praised reply is found', () => {
  const { beforePrompt } = require('../scripts/transcript-incident');
  const items = itemsOf([user('close the tab'), ran('mcp__browser__tabs_close', { tabId: 7 }), said('Closed it.'), user('👍 great job')]);
  const incident = incidentFrom(beforePrompt(items, '👍 great job'));
  assert.equal(incident.repliedAfterAction, true);
});
