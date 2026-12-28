#!/usr/bin/env node
'use strict';

// Prize for a verified Break ThumbGate bypass: a signed Pro token that expires 30 days after it is issued.
// Needs no card and no Stripe change, and nothing renews it: the client stops honouring it at `exp`.
// The winner activates it with `thumbgate pro --activate --key=<token>`.
//
// Run by the owner on their own machine, never by an agent or in CI, after checking the report by hand:
//   THUMBGATE_PRIZE_SIGNING_KEY_FILE=<pem path> THUMBGATE_PRIZE_KID=<kid> node scripts/break-it-prize.js --report <file with the report line from the owner email>
// Reports live on the hosted server, so the owner email carries the whole record; no server access is needed.
// The private key is read from the file and never printed. The token goes to stdout.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { issueLicense, verifyLicense } = require('./entitlement');

const PRIZE_DAYS = 30;
const LEDGER = 'break-it-prizes.jsonl';

function readLedger(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, LEDGER), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  // A corrupt line must stop issuance, never silently reset the one-prize-per-person protection.
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Returns { token, exp }, or { error } when the report is unknown, the person already has a prize, or the token does not verify.
function emailHash(email) { return crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex'); }

function issuePrize({ dir, reportId, report: given, privateKeyPem, kid, trustedKeys, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const report = given || require('./break-it').readReports(dir).find((r) => r.id === reportId);
  if (report) reportId = report.id;
  if (!report) return { error: 'unknown_report' };
  if (report.category === 'known-limit') return { error: 'known_limit_not_eligible' };
  if (!report.email) return { error: 'email_already_deleted' };
  const email = emailHash(report.email);
  let ledger;
  try { ledger = readLedger(dir); } catch { return { error: 'ledger_unreadable' }; }
  if (ledger.some((p) => p.emailHash === email)) return { error: 'person_already_has_a_prize' };
  const exp = nowSeconds + PRIZE_DAYS * 86400;
  const token = issueLicense(privateKeyPem, { tier: 'pro', customerId: `break-it:${reportId}`, kid, iat: nowSeconds, exp });
  const checked = verifyLicense(token, { trustedKeys, now: nowSeconds });
  if (!checked.valid || checked.exp !== exp) return { error: 'token_did_not_verify' };
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, LEDGER), `${JSON.stringify({ reportId, emailHash: email, issuedAt: new Date(nowSeconds * 1000).toISOString(), exp })}\n`, { encoding: 'utf8', mode: 0o600 });
  return { token, exp };
}

if (require.main === module) {
  const at = process.argv.indexOf('--report');
  let given = null;
  if (at > 0) { try { given = JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8').split('\n').find((l) => l.trim().startsWith('{'))); } catch { given = null; } }
  const reportId = given ? given.id : process.argv[2];
  const keyFile = process.env.THUMBGATE_PRIZE_SIGNING_KEY_FILE;
  const kid = process.env.THUMBGATE_PRIZE_KID;
  const dir = process.env.THUMBGATE_FEEDBACK_DIR || path.join(process.env.HOME || '.', '.thumbgate');
  if (!reportId || !keyFile || !kid) {
    console.error('Usage: THUMBGATE_PRIZE_SIGNING_KEY_FILE=<pem> THUMBGATE_PRIZE_KID=<kid> node scripts/break-it-prize.js --report <file>');
    process.exit(2);
  }
  const out = issuePrize({ dir, reportId, report: given, privateKeyPem: fs.readFileSync(keyFile, 'utf8'), kid });
  if (out.error) { console.error(`Not issued: ${out.error}`); process.exit(1); }
  console.log(out.token);
  console.error(`Expires ${new Date(out.exp * 1000).toISOString()}.`);
}

module.exports = { issuePrize, readLedger, PRIZE_DAYS };
