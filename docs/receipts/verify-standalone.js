#!/usr/bin/env node
'use strict';
// Standalone check of a ThumbGate action-receipt ledger. Uses only Node's crypto: no ThumbGate code.
// Usage: node verify-standalone.js ledger.jsonl public.pem
//
// entryHash  = sha256 hex of canonicalJson(record without entryHash, ed25519Signature, mlDsaSignature)
// canonicalJson = JSON with object keys sorted (recursively), undefined values dropped, no whitespace;
//                 arrays keep order; scalars use JSON.stringify.
// prevHash   = entryHash of the previous record; the first record's prevHash is the string "GENESIS".
// ed25519Signature = base64 Ed25519 signature over the UTF-8 bytes of the entryHash hex string.
const crypto = require('node:crypto');
const fs = require('node:fs');

function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

const [ledgerPath, pemPath] = process.argv.slice(2);
if (!ledgerPath || !pemPath) { console.error('usage: node verify-standalone.js ledger.jsonl public.pem'); process.exit(2); }
const pub = crypto.createPublicKey(fs.readFileSync(pemPath, 'utf8'));
const keyId = crypto.createHash('sha256').update(pub.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
const rows = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const errors = [];
let prev = 'GENESIS';
rows.forEach((r, i) => {
  const { entryHash, ed25519Signature, mlDsaSignature, ...rest } = r; // eslint-disable-line no-unused-vars
  const want = crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex');
  if (r.seq !== i + 1) errors.push(`seq ${r.seq}: expected ${i + 1}`);
  if (r.prevHash !== prev) errors.push(`seq ${r.seq}: prevHash does not match the previous entryHash`);
  if (entryHash !== want) errors.push(`seq ${r.seq}: entryHash does not match the record`);
  if (!ed25519Signature) errors.push(`seq ${r.seq}: unsigned`);
  else if (!crypto.verify(null, Buffer.from(entryHash, 'utf8'), pub, Buffer.from(ed25519Signature, 'base64'))) errors.push(`seq ${r.seq}: bad signature`);
  prev = entryHash;
});
console.log(JSON.stringify({ ok: errors.length === 0, records: rows.length, head: prev, publicKeyFingerprint: keyId, errors }, null, 2));
process.exit(errors.length ? 1 : 0);
