'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { check, record, normalizeAddress } = require('../scripts/outreach-ledger');

const ledger = () => ({ contacts: [
  { name: 'Editor', addresses: ['ed@pub.example'], domains: ['pub.example'], status: 'accepted', doNotContact: true, dncReason: 'agents barred', messages: [], commitments: [] },
  { name: 'Lead', addresses: ['lead@co.example'], domains: [], status: 'contacted', doNotContact: false, messages: [{ date: '2026-12-10', direction: 'sent', subject: 'Hi', summary: 'pitched' }], commitments: ['send demo'] },
] });

test('normalizes display names and +tags', () => {
  assert.equal(normalizeAddress('Ed <Ed+x@Pub.Example>'), 'ed@pub.example');
});
test('fails closed without Gmail-history attestation', () => {
  assert.equal(check(ledger(), ['new@x.example'], {}).code, 3);
});
test('do-not-contact blocks by address and by domain, even with ack', () => {
  assert.equal(check(ledger(), ['ed@pub.example'], { gmailChecked: true, ackHistory: true }).code, 2);
  assert.equal(check(ledger(), ['other@pub.example'], { gmailChecked: true }).code, 2);
});
test('prior contact needs history acknowledgement and shows commitments', () => {
  const r = check(ledger(), ['lead@co.example'], { gmailChecked: true });
  assert.equal(r.code, 4);
  assert.match(r.reason, /COMMITMENT: send demo/);
  assert.equal(check(ledger(), ['lead@co.example'], { gmailChecked: true, ackHistory: true }).code, 0);
});
test('unparseable recipient fails closed; unknown contact allowed once attested', () => {
  assert.equal(check(ledger(), ['nonsense'], { gmailChecked: true }).code, 3);
  assert.equal(check(ledger(), ['new@x.example'], { gmailChecked: true }).code, 0);
});
test('record creates a contact so the next send sees history', () => {
  const l = ledger();
  record(l, { to: 'new@x.example', subject: 'S', summary: 'sent pitch' });
  assert.equal(check(l, ['new@x.example'], { gmailChecked: true }).code, 4);
});
