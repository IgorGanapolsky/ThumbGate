#!/usr/bin/env node
'use strict';

// Independent check of a ThumbGate AER-1 export. Node's crypto only; no ThumbGate code.
//   node verify-aer1-standalone.js <aer1-receipts.json> <ledger-signed.jsonl> <public-key.pem>
// For each AER-1 receipt (draft-zambo-aer1-26, schema 0.4): canonical_bytes is canonical base64 and strict UTF-8,
// SHA-256 matches output_hash, the Section 3.1 metadata block matches metadata_hash. Then the pairing: the entry
// hash inside the committed bytes is the ledger entry's hash, recomputed here; the ledger's Ed25519 signature over
// that hash verifies with the public key; and the ledger chain (prevHash links, seq 1..n) is intact.
// Not checked: anchors, a public URL for the id, workflows or timelines.

const crypto = require('crypto');
const fs = require('fs');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

// Section 7.1 escaping: everything outside U+0020..U+007E becomes \uXXXX.
function quote(s) {
  let out = '"';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c === 8) out += '\\b';
    else if (c === 9) out += '\\t';
    else if (c === 10) out += '\\n';
    else if (c === 12) out += '\\f';
    else if (c === 13) out += '\\r';
    else if (c < 0x20 || c > 0x7e) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}
const sortedKeys = (o) => Object.keys(o).sort();
function serialize(v) {
  if (typeof v === 'string') return quote(v);
  return `{${sortedKeys(v).map((k) => `${quote(k)}:${serialize(v[k])}`).join(',')}}`;
}

function checkReceipt(r, ledgerByHash, publicKey) {
  const problems = [];
  const bad = (msg) => problems.push(msg);
  for (const f of ['id', 'receipt_schema_version', 'created_at', 'tool', 'provenance_class', 'canonical_bytes', 'output_hash', 'metadata_hash', 'verification_status']) {
    if (!(f in r)) bad(`missing member ${f}`);
  }
  if (problems.length) return problems;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.id) || r.id === '00000000-0000-0000-0000-000000000000') bad('id is not a lowercase non-nil UUID');
  if (r.receipt_schema_version !== '0.4') bad('receipt_schema_version is not 0.4');
  if (!['OBSERVED VIA GATEWAY', 'LOGGED BY AGENT'].includes(r.provenance_class) && !/^EXECUTED BY \S/.test(r.provenance_class)) bad('provenance_class is not a Section 5 class');
  const bytes = Buffer.from(r.canonical_bytes, 'base64');
  if (bytes.toString('base64') !== r.canonical_bytes) bad('canonical_bytes is not canonical base64');
  let text = null;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { bad('canonical_bytes is not valid UTF-8'); }
  if (r.output_hash !== `sha256:${sha256(bytes)}`) bad('output_hash does not match sha256(canonical_bytes)');
  const block = {
    created_at: r.created_at, id: r.id, output_hash: r.output_hash, provenance_class: r.provenance_class,
    receipt_schema_version: r.receipt_schema_version, tool: { name: r.tool.name, scope: r.tool.scope, version: r.tool.version },
  };
  if (r.metadata_hash !== `sha256:${sha256(Buffer.from(serialize(block), 'utf8'))}`) bad('metadata_hash does not match the Section 3.1 block');
  if (r.verification_status !== 'verified') bad('verification_status is not verified');
  if (!text) return problems;

  const observed = JSON.parse(text);
  const pair = r.thumbgate_pairing || {};
  if (observed.entry_hash !== pair.ledger_entry_hash) bad('entry_hash in the committed bytes differs from thumbgate_pairing.ledger_entry_hash');
  const entry = ledgerByHash.get(pair.ledger_entry_hash);
  if (!entry) { bad('no ledger entry has that entry hash'); return problems; }
  const { entryHash, ed25519Signature, mlDsaSignature, ...body } = entry;
  if (sha256(Buffer.from(canonicalJson(body), 'utf8')) !== entryHash) bad('ledger entryHash does not match the entry contents');
  if (!ed25519Signature || !crypto.verify(null, Buffer.from(entryHash, 'utf8'), publicKey, Buffer.from(ed25519Signature, 'base64'))) bad('ledger Ed25519 signature does not verify with the public key');
  if (pair.ed25519_signature !== ed25519Signature) bad('pairing signature differs from the ledger signature');
  // Unsigned convenience fields in thumbgate_pairing must match the signed ledger entry so a tampered
  // pairing block cannot verify with a spoofed decision, rule_id, sequence, prev_hash, or key id.
  if (pair.decision !== entry.decision) bad('thumbgate_pairing.decision differs from the signed ledger decision');
  if ('rule_id' in pair && pair.rule_id !== (entry.ruleId || null)) bad('thumbgate_pairing.rule_id differs from the signed ledger ruleId');
  if ('ledger_seq' in pair && pair.ledger_seq !== (entry.seq === undefined ? null : entry.seq)) bad('thumbgate_pairing.ledger_seq differs from the signed ledger seq');
  if ('ledger_prev_hash' in pair && pair.ledger_prev_hash !== (entry.prevHash || null)) bad('thumbgate_pairing.ledger_prev_hash differs from the signed ledger prevHash');
  if ('ed25519_key_id' in pair && pair.ed25519_key_id !== (entry.ed25519KeyId || null)) bad('thumbgate_pairing.ed25519_key_id differs from the signed ledger ed25519KeyId');
  // Every committed field must equal the one rebuilt from the signed ledger entry. Only tool_input may be absent
  // (an export made with --omit-input); if present it must equal the ledger's.
  const expected = {
    decision: entry.decision, entry_hash: entry.entryHash || null, outcome: entry.outcome || null, policy: entry.policy || null,
    prev_hash: entry.prevHash || null, principal: entry.principal || null, recorded_at: entry.recordedAt,
    request_digest: entry.requestDigest || null, rule_id: entry.ruleId || null, seq: entry.seq === undefined ? null : entry.seq,
    target: entry.target || '', tool_name: entry.toolName,
  };
  // Chains made since the Dec 9 patch restate the schema version and provenance class inside the signed bytes;
  // when present they must equal the outer members. Older chains without them still verify.
  if ('receipt_schema_version' in observed) expected.receipt_schema_version = r.receipt_schema_version;
  if ('issuer_claims' in observed) expected.issuer_claims = { provenance_class: r.provenance_class };
  if ('tool_input' in observed) expected.tool_input = entry.toolInput === undefined ? null : entry.toolInput;
  if (canonicalJson(observed) !== canonicalJson(expected)) bad('committed bytes differ from the observation rebuilt from the signed ledger entry');
  if (r.created_at !== entry.recordedAt) bad('created_at differs from the ledger recordedAt');
  if (r.tool.name !== entry.toolName || r.tool.scope !== String(entry.principal || 'agent')) bad('tool name or scope differs from the ledger entry');
  return problems;
}

function main(argv) {
  const [receiptsFile, ledgerFile, keyFile] = argv;
  if (!receiptsFile || !ledgerFile || !keyFile) {
    console.error('Usage: node verify-aer1-standalone.js <aer1-receipts.json> <ledger-signed.jsonl> <public-key.pem>');
    return 2;
  }
  const receipts = JSON.parse(fs.readFileSync(receiptsFile, 'utf8'));
  const ledger = fs.readFileSync(ledgerFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const publicKey = crypto.createPublicKey(fs.readFileSync(keyFile, 'utf8'));
  let failed = 0;

  let prev = 'GENESIS';
  ledger.forEach((e, i) => {
    if (e.seq !== i + 1 || e.prevHash !== prev) { failed += 1; console.log(`FAIL ledger entry ${i + 1}: seq or prevHash link broken`); }
    prev = e.entryHash;
  });
  console.log(`ledger: ${ledger.length} entries, chain ${failed ? 'BROKEN' : 'intact'}, head ${prev}`);

  // Authenticate every ledger entry on its own, whether or not a receipt points at it.
  ledger.forEach((e, i) => {
    const { entryHash, ed25519Signature, mlDsaSignature, ...body } = e;
    const okHash = sha256(Buffer.from(canonicalJson(body), 'utf8')) === entryHash;
    const okSig = Boolean(ed25519Signature) && crypto.verify(null, Buffer.from(String(entryHash), 'utf8'), publicKey, Buffer.from(ed25519Signature, 'base64'));
    if (!okHash || !okSig) { failed += 1; console.log(`FAIL ledger entry ${i + 1}: ${okHash ? 'Ed25519 signature does not verify' : 'entryHash does not match the entry contents'}`); }
  });

  // One receipt per ledger entry: no duplicates, none missing.
  const seen = new Set();
  receipts.forEach((r, i) => {
    const h = r && r.thumbgate_pairing && r.thumbgate_pairing.ledger_entry_hash;
    if (seen.has(h)) { failed += 1; console.log(`FAIL receipt ${i + 1} repeats the ledger entry of an earlier receipt`); }
    seen.add(h);
  });
  const uncovered = ledger.filter((e) => !seen.has(e.entryHash)).length;
  if (uncovered) { failed += 1; console.log(`FAIL ${uncovered} ledger entr${uncovered === 1 ? 'y has' : 'ies have'} no receipt`); }

  const byHash = new Map(ledger.map((e) => [e.entryHash, e]));
  receipts.forEach((r, i) => {
    const problems = checkReceipt(r, byHash, publicKey);
    const p = r.thumbgate_pairing || {};
    console.log(`${problems.length ? 'FAIL' : 'PASS'} receipt ${i + 1} ${r.id} ${p.decision || '?'}${p.rule_id ? ` (${p.rule_id})` : ''} ${r.tool && r.tool.name}`);
    for (const m of problems) console.log(`  ${m}`);
    if (problems.length) failed += 1;
  });
  if (receipts.length !== ledger.length) { failed += 1; console.log(`FAIL ${receipts.length} receipts for ${ledger.length} ledger entries`); }
  console.log(failed ? `${failed} check group(s) failed.` : 'All receipts and the ledger chain verify.');
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
