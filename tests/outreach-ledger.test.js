'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { check, record, normalizeAddress } = require('../scripts/outreach-ledger');

const H = 'a'.repeat(64);
const ledger = () => ({ contacts: [
  { name: 'Editor', addresses: ['ed@pub.example'], domains: ['pub.example'], status: 'accepted', doNotContact: true, dncReason: 'agents barred', messages: [], commitments: [] },
  { name: 'Lead', addresses: ['lead@co.example'], domains: [], status: 'contacted', doNotContact: false, messages: [{ date: '2026-12-10', direction: 'sent', subject: 'Hi', thread: 't1', summary: 'pitched' }], commitments: ['send demo'] },
] });

test('normalizes display names and +tags', () => {
  assert.equal(normalizeAddress('Ed <Ed+x@Pub.Example>'), 'ed@pub.example');
});
test('fails closed without evidence (thread ids + hash)', () => {
  assert.equal(check(ledger(), ['new@x.example'], {}).code, 3);
});
test('do-not-contact blocks by address and by domain, even with ack', () => {
  assert.equal(check(ledger(), ['ed@pub.example'], { threads: ['t1'], readHash: H, ackHistory: true }).code, 2);
  assert.equal(check(ledger(), ['other@pub.example'], { threads: ['t1'], readHash: H }).code, 2);
});
test('prior contact needs history acknowledgement and shows commitments', () => {
  const r = check(ledger(), ['lead@co.example'], { threads: ['t1'], readHash: H });
  assert.equal(r.code, 4);
  assert.match(r.reason, /COMMITMENT: send demo/);
  assert.equal(check(ledger(), ['lead@co.example'], { threads: ['t1'], readHash: H, ackHistory: true }).code, 0);
});
test('unparseable recipient fails closed; unknown contact allowed once attested', () => {
  assert.equal(check(ledger(), ['nonsense'], { threads: ['t1'], readHash: H }).code, 3);
  assert.equal(check(ledger(), ['new@x.example'], { threads: ['none'], readHash: H }).code, 0);
});
test('record creates a contact so the next send sees history', () => {
  const l = ledger();
  record(l, { to: 'new@x.example', thread: 't1', subject: 'S', summary: 'sent pitch' });
  assert.equal(check(l, ['new@x.example'], { threads: ['t1'], readHash: H }).code, 4);
});
test('ledger-known thread not read, or none with prior contact, fails closed', () => {
  assert.equal(check(ledger(), ['lead@co.example'], { threads: ['other'], readHash: H, ackHistory: true }).code, 3);
  assert.equal(check(ledger(), ['lead@co.example'], { threads: ['none'], readHash: H, ackHistory: true }).code, 3);
  assert.equal(check(ledger(), ['new@x.example'], { threads: ['none'], readHash: 'nothex' }).code, 3);
});
test('empty recipient list fails closed', () => {
  assert.equal(check(ledger(), [], { threads: ['none'], readHash: H }).code, 3);
});
test('CLI: multi-recipient record writes each contact; lock is released', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ol-')), 'l.json');
  fs.writeFileSync(f, JSON.stringify({ contacts: [] }));
  const env = { ...process.env, OUTREACH_LEDGER: f };
  const bin = path.join(__dirname, '..', 'scripts', 'outreach-ledger.js');
  const r = spawnSync('node', [bin, 'record', '--to', 'a@a.example,b@b.example', '--thread', 't1', '--subject', 'S', '--summary', 'x'], { env });
  assert.equal(r.status, 0);
  const l = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(l.contacts.map((c) => c.addresses[0]).sort(), ['a@a.example', 'b@b.example']);
  assert.equal(fs.existsSync(`${f}.lock`), false);
  const c = spawnSync('node', [bin, 'check', '--to', '', '--threads', 'none', '--read-hash', H], { env });
  assert.equal(c.status, 3);
});

test('splitRecipients keeps commas inside quoted display names', () => {
  const { splitRecipients } = require('../scripts/outreach-ledger');
  assert.deepStrictEqual(
    splitRecipients('"Smith, Alice" <alice@example.com>, bob@example.com'),
    ['"Smith, Alice" <alice@example.com>', 'bob@example.com']
  );
});

test('splitRecipients honors escaped quotes in display names', () => {
  const { splitRecipients } = require('../scripts/outreach-ledger');
  assert.deepStrictEqual(
    splitRecipients('"Alice \\" Smith" <alice@example.com>, ed@pub.example'),
    ['"Alice \\" Smith" <alice@example.com>', 'ed@pub.example']
  );
});

test('normalizeAddress ignores brackets inside quoted display names', () => {
  const { normalizeAddress } = require('../scripts/outreach-ledger');
  assert.strictEqual(normalizeAddress('"Editor <press@safe.example>" <ed@pub.example>'), 'ed@pub.example');
  assert.strictEqual(normalizeAddress('<a@x.example> <b@y.example>'), null);
});

test('normalizeAddress rejects mailbox comments and junk (fail closed)', () => {
  const { normalizeAddress } = require('../scripts/outreach-ledger');
  assert.strictEqual(normalizeAddress('ed@pub.example (Editor)'), null);
  assert.strictEqual(normalizeAddress('Ed <ed@pub.example>'), 'ed@pub.example');
  assert.strictEqual(normalizeAddress('ed+tag@Pub.Example'), 'ed@pub.example');
});

test('normalizeAddress canonicalizes Gmail dot and googlemail variants only', () => {
  const { normalizeAddress } = require('../scripts/outreach-ledger');
  assert.strictEqual(normalizeAddress('First.Last+x@googlemail.com'), 'firstlast@gmail.com');
  assert.strictEqual(normalizeAddress('firstlast@gmail.com'), 'firstlast@gmail.com');
  assert.strictEqual(normalizeAddress('first.last@corp.example'), 'first.last@corp.example');
});

test('channel handles and phone numbers normalize and gate like emails', () => {
  assert.equal(normalizeAddress('Reddit:@SomeUser'), 'reddit:someuser');
  assert.equal(normalizeAddress('+1 (555) 123-4567'), 'tel:15551234567');
  const l = ledger();
  assert.equal(check(l, ['reddit:someuser'], { threads: ['none'], readHash: H }).code, 0);
  record(l, { to: 'reddit:someuser', thread: 'dm1', summary: 'pitched' });
  assert.equal(check(l, ['reddit:someuser'], { threads: ['dm1'], readHash: H }).code, 4);
});
test('a Gmail thread for a contact missing from the ledger needs acknowledgement', () => {
  assert.equal(check(ledger(), ['new@x.example'], { threads: ['t9'], readHash: H }).code, 4);
  assert.equal(check(ledger(), ['new@x.example'], { threads: ['t9'], readHash: H, ackHistory: true }).code, 0);
});
test('record requires a thread and indexes the company domain', () => {
  const l = ledger();
  assert.throws(() => record(l, { to: 'a@corp.example' }), /--thread/);
  record(l, { to: 'a@corp.example', thread: 't5' });
  assert.equal(check(l, ['b@corp.example'], { threads: ['t5'], readHash: H }).code, 4);
});
