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
