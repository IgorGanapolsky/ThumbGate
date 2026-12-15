#!/usr/bin/env node
'use strict';

/**
 * Outreach ledger: one record per external contact (every message sent, status,
 * commitments, do-not-contact). Every sending path runs `check` before it sends
 * and `record` after. Fails closed: a missing/unreadable ledger, a missing
 * attestation that the full Gmail history (incl. Trash, Sent, all aliases) was
 * read, or any prior contact without a history acknowledgement blocks the send.
 *
 * Exit codes: 0 allow, 2 blocked (do-not-contact), 3 blocked (unsure / fail
 * closed), 4 blocked (prior contact: read history, then re-run with
 * --ack-history).
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_LEDGER = '/mnt/project-files/outreach/ledger.json';
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com']);

function ledgerPath() { return process.env.OUTREACH_LEDGER || DEFAULT_LEDGER; }

function normalizeAddress(raw) {
  const m = String(raw || '').match(/<([^>]+)>/);
  const addr = (m ? m[1] : String(raw || '')).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at < 1) return null;
  const local = addr.slice(0, at).split('+')[0];
  return `${local}@${addr.slice(at + 1)}`;
}

function loadLedger(file = ledgerPath()) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.contacts)) throw new Error('ledger has no contacts array');
  return data;
}

function saveLedger(data, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function matches(contact, addr) {
  const domain = addr.split('@')[1];
  const addrs = (contact.addresses || []).map(normalizeAddress).filter(Boolean);
  if (addrs.includes(addr)) return true;
  return (contact.domains || []).some((d) => d.toLowerCase() === domain && !FREE_MAIL.has(domain));
}

function findContacts(ledger, recipients) {
  const out = [];
  for (const r of recipients) {
    const addr = normalizeAddress(r);
    if (!addr) return { error: `unparseable recipient: ${r}` };
    for (const c of ledger.contacts) if (matches(c, addr) && !out.includes(c)) out.push(c);
  }
  return { contacts: out };
}

/** Pure decision function. opts: {gmailChecked, ackHistory} */
function check(ledger, recipients, opts = {}) {
  if (!opts.gmailChecked) {
    return { code: 3, reason: 'FAIL CLOSED: --gmail-checked missing. Search Gmail in:anywhere (Sent, Trash, every alias) for each recipient and read each full thread first.' };
  }
  const found = findContacts(ledger, recipients);
  if (found.error) return { code: 3, reason: `FAIL CLOSED: ${found.error}` };
  const dnc = found.contacts.find((c) => c.doNotContact);
  if (dnc) return { code: 2, reason: `BLOCKED do-not-contact: ${dnc.name} (${dnc.dncReason || 'no reason recorded'})` };
  const prior = found.contacts.filter((c) => (c.messages || []).length > 0);
  if (prior.length && !opts.ackHistory) {
    const lines = prior.flatMap((c) => [
      `${c.name}: status=${c.status}`,
      ...(c.messages || []).map((m) => `  ${m.date} ${m.direction} "${m.subject}" ${m.summary || ''}`),
      ...(c.commitments || []).map((x) => `  COMMITMENT: ${x}`),
    ]);
    return { code: 4, reason: `PRIOR CONTACT. Read this, make the new message consistent with it, then re-run with --ack-history:\n${lines.join('\n')}` };
  }
  return { code: 0, reason: 'ALLOW' };
}

function record(ledger, entry) {
  const addr = normalizeAddress(entry.to);
  if (!addr) throw new Error('record needs a valid --to');
  let c = ledger.contacts.find((x) => matches(x, addr));
  if (!c) {
    c = { name: entry.name || addr, addresses: [addr], domains: [], status: 'contacted', doNotContact: false, messages: [], commitments: [] };
    ledger.contacts.push(c);
  }
  c.messages.push({ date: entry.date || new Date().toISOString(), direction: 'sent', subject: entry.subject || '', thread: entry.thread || '', sender: entry.sender || '', summary: entry.summary || '' });
  if (entry.commitment) c.commitments.push(entry.commitment);
  return c;
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['gmail-checked', 'ack-history'].includes(k)) o[k] = true;
      else o[k] = argv[++i];
    } else o._.push(a);
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  let ledger;
  try { ledger = loadLedger(); } catch (e) {
    console.error(`FAIL CLOSED: cannot read ledger ${ledgerPath()}: ${e.message}`);
    return 3;
  }
  if (cmd === 'check') {
    const r = check(ledger, String(o.to || '').split(',').filter(Boolean), { gmailChecked: o['gmail-checked'], ackHistory: o['ack-history'] });
    console.log(r.reason);
    return r.code;
  }
  if (cmd === 'record') {
    record(ledger, { to: o.to, name: o.name, subject: o.subject, thread: o.thread, sender: o.sender, summary: o.summary, commitment: o.commitment });
    saveLedger(ledger);
    console.log('recorded');
    return 0;
  }
  console.error('usage: outreach-ledger.js check --to a@b.com[,c@d.com] --gmail-checked [--ack-history] | record --to a@b.com --subject S --thread ID --sender ADDR --summary TEXT [--commitment TEXT]');
  return 3;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { normalizeAddress, check, record, findContacts, loadLedger, saveLedger };
