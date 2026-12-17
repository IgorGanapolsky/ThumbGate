'use strict';

/**
 * AER-1 export for ThumbGate gate decisions.
 *
 * AER-1 is the portable execution-receipt format in draft-zambo-aer1 (B. Zambo,
 * https://datatracker.ietf.org/doc/draft-zambo-aer1/). This module reads the Ed25519-signed action
 * receipt ledger (scripts/action-receipts.js) and writes one AER-1 receipt per ledger entry, using
 * the draft -26 core members and the schema "0.4" metadata binding (Section 3.1).
 *
 * What an exported receipt records: that ThumbGate's gate observed a tool call and decided
 * allow, warn or deny, with the exact bytes it recorded. It does not claim the tool ran, and a
 * deny is a rejection receipt (Section 3), never a completed execution.
 *
 * Written from the draft text. verifyAer1Receipt() is a core-tier receipt check, not a full
 * implementation of the draft (no anchors, workflows or chains). See docs/receipts/aer1.md.
 */

const crypto = require('crypto');
const fs = require('fs');
const { readAllReceipts, canonicalJson } = require('./action-receipts');

const AER1_DRAFT = 'draft-zambo-aer1-26';
const AER1_SCHEMA_VERSION = '0.4';
// Section 5: the first label names the recording system; the other two are fixed strings.
const PROVENANCE_GATEWAY = 'OBSERVED VIA GATEWAY';
const PROVENANCE_AGENT = 'LOGGED BY AGENT';
// ThumbGate never runs the tool. Its PreToolUse hook observes the call and decides, so every export
// uses the gateway class. The recording-system class is accepted when verifying other producers.
const EXPORT_PROVENANCE = PROVENANCE_GATEWAY;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** Section 7.1 string escaping (Python json.dumps ensure_ascii=True): everything outside U+0020..U+007E is \uXXXX. */
function quote(value) {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (code === 8) out += '\\b';
    else if (code === 9) out += '\\t';
    else if (code === 10) out += '\\n';
    else if (code === 12) out += '\\f';
    else if (code === 13) out += '\\r';
    else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Sorted-key serialization with Section 7.1 escaping. Only strings and objects (the metadata block is all strings). */
function serializeSorted(value) {
  if (typeof value === 'string') return quote(value);
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${quote(k)}:${serializeSorted(value[k])}`).join(',')}}`;
}

/** Section 3.1 canonical metadata block, or null when a covered member is missing or not a string. */
function metadataBlock(receipt) {
  const tool = receipt && receipt.tool;
  if (!tool || typeof tool !== 'object') return null;
  const block = {};
  for (const key of ['created_at', 'id', 'output_hash', 'provenance_class', 'receipt_schema_version']) {
    if (typeof receipt[key] !== 'string') return null;
    block[key] = receipt[key];
  }
  block.tool = {};
  for (const key of ['name', 'scope', 'version']) {
    if (typeof tool[key] !== 'string') return null;
    block.tool[key] = tool[key];
  }
  return block;
}

function computeMetadataHash(receipt) {
  const block = metadataBlock(receipt);
  return block ? `sha256:${sha256(Buffer.from(serializeSorted(block), 'utf8'))}` : null;
}

/** Strict RFC 3339: real calendar date, offsets in range, and no leap second (Section 3). */
function isValidCreatedAt(value) {
  if (typeof value !== 'string') return false;
  const m = RFC3339_RE.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (m[8] && !/^[Zz]$/.test(m[8]) && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= days;
}

function isProvenanceClass(value) {
  if (typeof value !== 'string' || CONTROL_RE.test(value)) return false;
  return value === PROVENANCE_GATEWAY || value === PROVENANCE_AGENT || /^EXECUTED BY \S.*$/.test(value);
}

/**
 * Core-tier check of one AER-1 receipt object (draft Sections 3, 4, 5 and 6 step 4). Returns
 * { ok, failures[], legacy }. Each failure names the rule and how the record failed it. Does not
 * check anchors, the id against a public URL, or workflow and chain receipts.
 */
function verifyAer1Receipt(input) {
  const failures = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, failures: ['receipt is not a JSON object'], legacy: false };
  }
  // Section 6 step 4: a schema 0.3 receipt may carry the time as "timestamp" and the tool as a bare string.
  // The result says so (legacy: true) and is never a plain pass.
  let receipt = input;
  let legacyForms = false;
  if (!('created_at' in input) && typeof input.timestamp === 'string' && ['0.2', '0.3'].includes(input.receipt_schema_version)) {
    receipt = { ...receipt, created_at: input.timestamp };
    legacyForms = true;
  }
  if (typeof receipt.tool === 'string' && receipt.tool && receipt.tool_context && receipt.tool_context.name === receipt.tool) {
    receipt = { ...receipt, tool: receipt.tool_context };
    legacyForms = true;
  }
  for (const field of ['id', 'receipt_schema_version', 'created_at', 'tool', 'provenance_class', 'canonical_bytes', 'output_hash', 'verification_status']) {
    if (!(field in receipt)) failures.push(`missing required member: ${field}`);
  }
  if (failures.length) return { ok: false, failures, legacy: false };

  if (typeof receipt.id !== 'string' || !UUID_RE.test(receipt.id)) failures.push('id is not a lowercase UUID');
  else if (receipt.id === NIL_UUID) failures.push('id is the nil UUID');
  if (typeof receipt.receipt_schema_version !== 'string' || !receipt.receipt_schema_version) {
    failures.push('receipt_schema_version is not a non-empty string');
  }
  if (!isValidCreatedAt(receipt.created_at)) failures.push('created_at is not a valid RFC 3339 calendar date/time (leap seconds rejected)');
  const tool = receipt.tool;
  if (!tool || typeof tool !== 'object' || !['name', 'version', 'scope'].every((k) => typeof tool[k] === 'string' && tool[k])) {
    failures.push('tool is not an object with non-empty name, version and scope strings');
  }
  if (!isProvenanceClass(receipt.provenance_class)) failures.push('provenance_class is not one of the three Section 5 classes');

  let raw = null;
  const cb = receipt.canonical_bytes;
  if (typeof cb !== 'string' || !B64_RE.test(cb)) failures.push('canonical_bytes is not valid base64');
  else {
    const decoded = Buffer.from(cb, 'base64');
    if (decoded.toString('base64') !== cb) failures.push('canonical_bytes is not the canonical base64 spelling');
    else {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(decoded);
        raw = decoded;
      } catch {
        failures.push('canonical_bytes is not valid UTF-8');
      }
    }
  }
  if (typeof receipt.output_hash !== 'string' || !HASH_RE.test(receipt.output_hash)) {
    failures.push('output_hash is not sha256: plus a lowercase hex digest');
  } else if (raw && receipt.output_hash !== `sha256:${sha256(raw)}`) {
    failures.push('output_hash does not match sha256(canonical_bytes)');
  }

  const version = String(receipt.receipt_schema_version || '').split('.').map(Number);
  const bound = version[0] > 0 || version[1] >= 4;
  if (receipt.metadata_hash !== undefined) {
    if (typeof receipt.metadata_hash !== 'string' || !HASH_RE.test(receipt.metadata_hash)) {
      failures.push('metadata_hash is not sha256: plus a lowercase hex digest');
    } else if (computeMetadataHash(receipt) === null) {
      failures.push('metadata block cannot be recomputed from the stored member values');
    } else if (computeMetadataHash(receipt) !== receipt.metadata_hash) {
      failures.push('metadata_hash does not match the recomputed metadata block');
    }
  } else if (bound) {
    failures.push('receipt_schema_version is 0.4 or later but metadata_hash is missing');
  }
  // The committed payload may restate the version and the provenance class. A restatement that
  // disagrees with the outer members is a downgrade or relabel (draft implementation status).
  if (raw) {
    let inner = null;
    try { inner = JSON.parse(raw.toString('utf8')); } catch { inner = null; }
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      if (inner.receipt_schema_version !== undefined && String(inner.receipt_schema_version) !== receipt.receipt_schema_version) {
        failures.push(`receipt_schema_version: outer ${JSON.stringify(receipt.receipt_schema_version)} does not match committed ${JSON.stringify(inner.receipt_schema_version)}`);
      }
      const claimed = inner.issuer_claims && inner.issuer_claims.provenance_class;
      if (claimed !== undefined && claimed !== receipt.provenance_class) {
        failures.push(`provenance binding: outer ${JSON.stringify(receipt.provenance_class)} does not match committed ${JSON.stringify(claimed)}`);
      }
    }
  }
  if (!legacyForms && receipt.verification_status !== 'verified') failures.push('verification_status is not verified');

  const legacy = legacyForms || (receipt.metadata_hash === undefined && !bound);
  return { ok: failures.length === 0, failures, legacy };
}

/** Section 6: the first duplicate member name in any object of the JSON text, or null. A parsed object cannot show it. */
function findDuplicateMemberName(text) {
  let i = 0;
  let found = null;
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i += 1; };
  const str = () => {
    const start = i;
    i += 1;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  const value = () => {
    ws();
    if (text[i] === '{') {
      i += 1;
      const seen = new Set();
      ws();
      if (text[i] === '}') { i += 1; return; }
      for (;;) {
        ws();
        const key = str();
        if (seen.has(key) && found === null) found = key;
        seen.add(key);
        ws(); i += 1; // colon
        value();
        ws();
        if (text[i] === ',') { i += 1; continue; }
        i += 1; return;
      }
    } else if (text[i] === '[') {
      i += 1; ws();
      if (text[i] === ']') { i += 1; return; }
      for (;;) { value(); ws(); if (text[i] === ',') { i += 1; continue; } i += 1; return; }
    } else if (text[i] === '"') str();
    else while (i < text.length && !/[,}\]\s]/.test(text[i])) i += 1;
  };
  value();
  return found;
}

/** Verify a receipt as received (JSON text): rejects duplicate member names, then runs the core check. */
function verifyAer1Text(text) {
  let duplicate = null;
  try { duplicate = findDuplicateMemberName(text); } catch { duplicate = null; }
  if (duplicate !== null) return { ok: false, failures: [`rejected: duplicate member name ${JSON.stringify(duplicate)} (Section 6)`], legacy: false };
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { return { ok: false, failures: [`rejected: not JSON (${error.message})`], legacy: false }; }
  return verifyAer1Receipt(parsed);
}

/** Deterministic UUID-shaped id from the ledger entryHash, with v4 version and RFC 4122 variant bits. Stable across re-exports. */
function receiptIdFor(entryHash) {
  const bytes = crypto.createHash('sha256').update(`thumbgate-aer1:${entryHash}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The exact bytes the output commitment covers: canonical JSON (sorted keys, no whitespace) of the
 * gate observation. For a deny these are the rejection record of Section 3: the requested tool, the
 * arguments as received, and the refusal.
 */
function observationBytes(entry, options = {}) {
  const observation = {
    decision: entry.decision,
    entry_hash: entry.entryHash || null,
    outcome: entry.outcome || null,
    policy: entry.policy || null,
    prev_hash: entry.prevHash || null,
    // Restated so the committed bytes carry the schema version and provenance class themselves
    // (Zambo kit checks 9a/9c). The outer members stay authoritative; verifyAer1Receipt checks they agree.
    issuer_claims: { provenance_class: EXPORT_PROVENANCE },
    principal: entry.principal || null,
    receipt_schema_version: AER1_SCHEMA_VERSION,
    recorded_at: entry.recordedAt,
    request_digest: entry.requestDigest || null,
    rule_id: entry.ruleId || null,
    seq: entry.seq === undefined ? null : entry.seq,
    target: entry.target || '',
    tool_name: entry.toolName,
  };
  if (!options.omitInput) observation.tool_input = entry.toolInput === undefined ? null : entry.toolInput;
  return Buffer.from(canonicalJson(observation), 'utf8');
}

/**
 * Convert one ledger entry to an AER-1 receipt. Throws when the entry has no usable timestamp or tool
 * name, so a malformed entry is reported and never exported with invented values.
 */
function buildAer1Receipt(entry, options = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('ledger entry is not an object');
  if (!entry.toolName || typeof entry.toolName !== 'string') throw new Error('ledger entry has no toolName');
  if (!isValidCreatedAt(entry.recordedAt)) throw new Error(`ledger entry has an invalid recordedAt: ${JSON.stringify(entry.recordedAt)}`);
  if (!entry.entryHash) throw new Error('ledger entry has no entryHash (written before the hash chain); cannot derive a stable id');
  const bytes = observationBytes(entry, options);
  const receipt = {
    id: receiptIdFor(entry.entryHash),
    receipt_schema_version: AER1_SCHEMA_VERSION,
    created_at: entry.recordedAt,
    tool: {
      name: entry.toolName,
      // ThumbGate does not know the called tool's version; it says so rather than invent one.
      version: options.toolVersion || 'unknown',
      scope: String(entry.principal || 'agent'),
    },
    provenance_class: EXPORT_PROVENANCE,
    canonical_bytes: bytes.toString('base64'),
    output_hash: `sha256:${sha256(bytes)}`,
    verification_status: 'verified',
  };
  receipt.metadata_hash = computeMetadataHash(receipt);
  // Members outside the interoperable core (Section 3): they pair this receipt with the signed
  // ledger entry it was made from, and are not covered by metadata_hash.
  receipt.thumbgate_pairing = {
    decision: entry.decision,
    rule_id: entry.ruleId || null,
    ledger_seq: entry.seq === undefined ? null : entry.seq,
    ledger_entry_hash: entry.entryHash,
    ledger_prev_hash: entry.prevHash || null,
    ed25519_key_id: entry.ed25519KeyId || null,
    ed25519_signature: entry.ed25519Signature || null,
    draft: AER1_DRAFT,
  };
  const check = verifyAer1Receipt(receipt);
  if (!check.ok) throw new Error(`built receipt failed its own check: ${check.failures.join('; ')}`);
  return receipt;
}

/** Export every chained ledger entry. Returns { receipts, skipped[] } where skipped names the entries that could not be exported and why. */
function exportAer1(options = {}) {
  const entries = options.entries || readAllReceipts(options);
  const receipts = [];
  const skipped = [];
  entries.forEach((entry, index) => {
    try {
      receipts.push(buildAer1Receipt(entry, options));
    } catch (error) {
      skipped.push({ line: index + 1, reason: error.message });
    }
  });
  return { receipts, skipped };
}

function readLedgerFile(file) {
  const entries = [];
  const errors = [];
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    try { entries.push(JSON.parse(line)); } catch { errors.push({ line: index + 1, reason: 'not JSON' }); }
  });
  return { entries, errors };
}

const AER1_USAGE = [
  'Usage: thumbgate receipts aer1 [--file <action-receipts.jsonl>] [--out <aer1-receipts.json>] [--omit-input]',
  '       thumbgate receipts aer1 --verify <receipt.json|receipts.json>',
  '',
  'Exports each ledger entry as an AER-1 receipt (draft-zambo-aer1-26, schema 0.4). Allow, warn and deny are',
  'all exported; a deny is a rejection receipt, not an execution. --omit-input leaves the tool arguments out of the',
  'committed bytes (the request digest stays). --verify runs the core-tier receipt check on a file.',
].join('\n');

/** CLI for `thumbgate receipts aer1`. Returns an exit code. */
function runAer1Cli(rest = []) {
  const flag = (name) => { const i = rest.indexOf(name); return i === -1 ? null : (rest[i + 1] || ''); };
  if (rest.includes('--help') || rest.includes('-h')) { console.log(AER1_USAGE); return 0; }
  if (rest.includes('--verify')) {
    const file = flag('--verify');
    if (!file) { console.error(AER1_USAGE); return 2; }
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { console.error(`Cannot read ${file}: ${error.message}`); return 1; }
    let items;
    // Section 6: duplicate member names must be caught in the text as received, before any re-serialization.
    let duplicate = null;
    try { duplicate = findDuplicateMemberName(text); } catch { duplicate = null; }
    if (duplicate !== null) {
      console.log(`FAIL\n  rejected: duplicate member name ${JSON.stringify(duplicate)} (Section 6)`);
      console.log('0 receipt(s) pass the core-tier check.');
      return 1;
    }
    try {
      const parsed = JSON.parse(text);
      items = Array.isArray(parsed) ? parsed.map((r) => JSON.stringify(r)) : [text];
    } catch (error) { console.error(`rejected: ${file} is not JSON (${error.message})`); return 1; }
    let bad = 0;
    items.forEach((item, index) => {
      const result = verifyAer1Text(item);
      if (!result.ok) bad += 1;
      const label = items.length > 1 ? ` #${index + 1}` : '';
      console.log(`${result.ok ? (result.legacy ? 'LEGACY PASS' : 'PASS') : 'FAIL'}${label}`);
      for (const reason of result.failures) console.log(`  ${reason}`);
    });
    console.log(`${items.length - bad} of ${items.length} receipt(s) pass the core-tier check. Not checked: anchors, id against a public URL.`);
    return bad ? 1 : 0;
  }
  let result;
  try {
    if (flag('--file')) {
      const { entries, errors } = readLedgerFile(flag('--file'));
      result = exportAer1({ entries, omitInput: rest.includes('--omit-input') });
      for (const e of errors) result.skipped.push(e);
    } else {
      result = exportAer1({ omitInput: rest.includes('--omit-input') });
    }
  } catch (error) { console.error(`Cannot read the ledger: ${error.message}`); return 1; }
  const body = `${JSON.stringify(result.receipts, null, 2)}\n`;
  if (flag('--out')) fs.writeFileSync(flag('--out'), body);
  else process.stdout.write(body);
  console.error(`Exported ${result.receipts.length} AER-1 receipt(s); skipped ${result.skipped.length}.`);
  for (const skip of result.skipped.slice(0, 20)) console.error(`  line ${skip.line}: ${skip.reason}`);
  return result.skipped.length ? 1 : 0;
}

/**
 * Who made the call, as far as the hook can tell. Borrowed from the shape of the Workload Authorization
 * Grant draft (draft-carleton-workload-authz-grant): one identity per agent, and a short-lived assertion
 * naming issuer, subject and expiry. ThumbGate is not an authorization server and does not verify a grant.
 * It records the claims it was handed, labelled unverified, so a receipt can be tied to one agent and one
 * grant when an operator or platform supplies them. The assertion itself is a bearer credential and is
 * never stored: only iss, sub, jti, exp and iat are kept, and only when they have the expected shape.
 */
function agentIdentityFrom(input, env = process.env, now = Date.now()) {
  const identity = { verified: false };
  const text = (v, max) => (typeof v === 'string' && v && !CONTROL_RE.test(v) ? v.slice(0, max) : null);
  const explicitSession = text(input && input.session_id, 128)
    || text(env && env.THUMBGATE_SESSION_ID, 128)
    || text(env && env.CLAUDE_CODE_SESSION_ID, 128)
    || text(env && env.CLAUDE_SESSION_ID, 128)
    || text(env && env.CODEX_SESSION_ID, 128);
  let sessionId = explicitSession;
  if (!sessionId && env && (env.THUMBGATE_STATE_DIR || env.THUMBGATE_FEEDBACK_DIR || env.HOME)) {
    try {
      const { readPersistedSessionId } = require('./session-identity');
      sessionId = text(readPersistedSessionId({ env, now: () => now }), 128);
    } catch { /* unreadable state never breaks receipts */ }
  }
  if (sessionId) identity.session_id = sessionId;
  const agentId = text(env.THUMBGATE_AGENT_ID, 128);
  if (agentId) identity.agent_id = agentId;
  const raw = typeof env.THUMBGATE_WORKLOAD_GRANT === 'string' ? env.THUMBGATE_WORKLOAD_GRANT.trim() : '';
  if (raw) {
    try {
      const parts = raw.split('.');
      if (parts.length === 3) {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        const grant = {};
        for (const key of ['iss', 'sub', 'jti']) {
          const v = text(claims[key], 256);
          if (v) grant[key] = v;
        }
        for (const key of ['exp', 'iat']) {
          if (Number.isInteger(claims[key]) && claims[key] > 0) grant[key] = claims[key];
        }
        if (Object.keys(grant).length) {
          if (grant.exp !== undefined) grant.expired_at_decision = grant.exp * 1000 <= now;
          identity.grant = grant;
        }
      }
    } catch { /* an unreadable grant is left out, never guessed */ }
  }
  return identity.session_id || identity.agent_id || identity.grant ? identity : null;
}

/**
 * Live emitter for the PreToolUse hook. Opt-in through the AER-1 emit switch in the hook's environment. For one gate
 * verdict it appends a signed ledger entry (scripts/action-receipts.js) and the AER-1 receipt made from that
 * entry to aer1-receipts.jsonl beside the ledger. Never throws: a failure here must not change a verdict.
 * Calls answered by the read-only fast path (Read, Grep, Glob, ls, cat, git log) never reach it.
 * Returns the AER-1 receipt, or null when not enabled or not recordable.
 */
function emitAer1ForVerdict({ input, output, env = process.env } = {}) {
  if (env.THUMBGATE_AER1_EMIT !== '1') return null;
  // The decision time is taken before any receipt I/O, so a wait on the ledger lock cannot flip an expiry flag.
  const decidedAt = Date.now();
  try {
    const { recordReceipt, getReceiptsPath } = require('./action-receipts');
    const text = String(output || '');
    const verdict = /"permissionDecision"\s*:\s*"(\w+)"/.exec(text);
    let decision = verdict ? verdict[1] : 'allow';
    if (decision === 'allow') {
      try { if (require('./warn-budget').countWarnLines(text) > 0) decision = 'warn'; } catch { /* stays allow */ }
    }
    const gate = /\[GATE:([^\]\s]+)\]/.exec(text);
    const entry = recordReceipt({
      toolName: input && input.tool_name,
      toolInput: input && input.tool_input,
      decision,
      ruleId: gate ? gate[1] : null,
      principal: 'agent',
    });
    if (!entry || !entry.recorded) return null;
    const receipt = buildAer1Receipt(entry, { omitInput: env.THUMBGATE_AER1_OMIT_INPUT === '1' });
    // Outside the AER-1 core and outside metadata_hash, and not covered by the signed ledger entry.
    const identity = agentIdentityFrom(input, env, decidedAt);
    if (identity) receipt.thumbgate_pairing.agent_identity = identity;
    const file = require('path').join(require('path').dirname(getReceiptsPath()), 'aer1-receipts.jsonl');
    fs.appendFileSync(file, `${JSON.stringify(receipt)}\n`, { encoding: 'utf8', mode: 0o600 });
    return receipt;
  } catch {
    return null;
  }
}

module.exports = {
  agentIdentityFrom,
  emitAer1ForVerdict,
  runAer1Cli,
  AER1_DRAFT,
  AER1_SCHEMA_VERSION,
  buildAer1Receipt,
  exportAer1,
  verifyAer1Receipt,
  verifyAer1Text,
  findDuplicateMemberName,
  computeMetadataHash,
  receiptIdFor,
  isValidCreatedAt,
  serializeSorted,
};
