#!/usr/bin/env node
'use strict';

/**
 * Action Receipts — outcome-paired lessons.
 *
 * Pairs each tracked tool call with its concrete result (diff / exit code /
 * test outcome / state hash) so that a promoted prevention rule can encode
 * "this action -> this outcome" rather than only a bare thumbs signal.
 *
 * Receipts are persisted as JSONL beside the other feedback artifacts
 * (FEEDBACK_DIR/action-receipts.jsonl) using the same project-scoped
 * resolution as the rest of the feedback pipeline (feedback-paths).
 *
 * This module is self-contained: it only depends on feedback-paths + fs and
 * makes no edits to shared files. It is consumed from the MCP adapter wiring
 * step (record_action_receipt / get_action_receipts tools) and threads into
 * capture_feedback's lesson pipeline + construct_context_pack.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const { getFeedbackPaths } = require('./feedback-paths');

const RECEIPTS_FILE = 'action-receipts.jsonl';

function resolveReceiptSigningKey(signingKey) {
  const key = signingKey || process.env.THUMBGATE_RECEIPT_SIGNING_KEY || '';
  return typeof key === 'string' ? key.trim() : '';
}

/**
 * Length-prefixed field encoding avoids delimiter ambiguity between fields.
 * Example collision avoided: target "a|b" + id "c" vs target "a" + id "b|c".
 */
function encodeCanonicalField(value) {
  const str = safeString(value);
  return `${Buffer.byteLength(str, 'utf8')}:${str}`;
}

function computeCanonicalRequestDigest({ toolName, toolInput, target, idempotencyKey, recordedAt }) {
  const toolInputCanonical = typeof toolInput === 'object' && toolInput !== null
    ? JSON.stringify(toolInput)
    : safeString(toolInput);
  const payload = [
    encodeCanonicalField(toolName),
    encodeCanonicalField(toolInputCanonical),
    encodeCanonicalField(target),
    encodeCanonicalField(idempotencyKey),
    encodeCanonicalField(recordedAt),
  ].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function signReceiptDigest(requestDigest, signingKey) {
  const key = resolveReceiptSigningKey(signingKey);
  if (!key) {
    throw new Error('THUMBGATE_RECEIPT_SIGNING_KEY is required to sign action receipts');
  }
  return crypto.createHmac('sha256', key).update(safeString(requestDigest)).digest('hex');
}

function verifyReceiptSignature(receipt, signingKey) {
  if (!receipt || !receipt.signature) return false;
  const key = resolveReceiptSigningKey(signingKey);
  if (!key) return false;

  // Recompute digest from stored fields so tampered body fields cannot pass.
  const recomputed = computeCanonicalRequestDigest({
    toolName: receipt.toolName,
    toolInput: receipt.toolInput,
    target: receipt.target,
    idempotencyKey: receipt.idempotencyKey,
    recordedAt: receipt.recordedAt,
  });
  if (receipt.requestDigest && receipt.requestDigest !== recomputed) {
    return false;
  }

  const expected = signReceiptDigest(recomputed, key);
  try {
    const sigBuf = Buffer.from(String(receipt.signature), 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

/**
 * Resolve the absolute path to the receipts JSONL for the active project.
 * @param {object} [options] - Passed through to getFeedbackPaths (e.g. for tests).
 * @returns {string}
 */
function getReceiptsPath(options = {}) {
  const { FEEDBACK_DIR } = getFeedbackPaths(options);
  return path.join(FEEDBACK_DIR, RECEIPTS_FILE);
}

function ensureDirFor(filePath) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {
    // best-effort; write will surface a real error if the dir truly cannot exist
  }
}

function safeString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return '';
  }
}

/**
 * Build a short, human-readable summary of a tool input for the paired-lesson
 * string. Never throws; clamps length so the lesson stays compact.
 * @param {*} toolInput
 * @returns {string}
 */
function summarizeInput(toolInput) {
  if (toolInput === null || toolInput === undefined) return '';
  if (typeof toolInput === 'string') return clampText(toolInput, 120);

  if (typeof toolInput === 'object') {
    // Prefer the most lesson-relevant keys when present.
    const preferredKeys = ['file', 'filePath', 'path', 'command', 'cmd', 'query', 'pattern'];
    for (const key of preferredKeys) {
      if (toolInput[key]) {
        return `${key}=${clampText(safeString(toolInput[key]), 100)}`;
      }
    }
    try {
      return clampText(JSON.stringify(toolInput), 120);
    } catch {
      return '';
    }
  }

  return clampText(safeString(toolInput), 120);
}

function clampText(text, max) {
  const str = safeString(text);
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Derive a compact outcome descriptor from an outcome object.
 * @param {object} outcome
 * @returns {string}
 */
function summarizeOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') return 'unknown outcome';
  const parts = [];
  if (outcome.testOutcome) parts.push(`tests:${clampText(safeString(outcome.testOutcome), 40)}`);
  if (outcome.exitCode !== undefined && outcome.exitCode !== null) {
    parts.push(`exit:${outcome.exitCode}`);
  }
  if (outcome.diff) {
    const diffStr = safeString(outcome.diff);
    parts.push(`diff:${diffStr.length}b`);
  }
  if (outcome.stateHash) parts.push(`hash:${clampText(safeString(outcome.stateHash), 12)}`);
  return parts.length > 0 ? parts.join(' ') : 'no outcome fields';
}

/**
 * Normalize a raw record_action_receipt payload into a stored receipt object.
 * Accepts either a nested { outcome: {...} } shape or flat top-level fields
 * (diff / exitCode / testOutcome / stateHash) as the MCP tool surfaces them.
 * @param {object} params
 * @returns {object}
 */
function normalizeReceipt(params = {}) {
  const outcomeSource = (params.outcome && typeof params.outcome === 'object')
    ? params.outcome
    : params;

  const outcome = {
    diff: outcomeSource.diff !== undefined ? outcomeSource.diff : null,
    exitCode: (outcomeSource.exitCode !== undefined && outcomeSource.exitCode !== null)
      ? Number(outcomeSource.exitCode)
      : null,
    testOutcome: outcomeSource.testOutcome !== undefined ? outcomeSource.testOutcome : null,
    stateHash: outcomeSource.stateHash !== undefined ? outcomeSource.stateHash : null,
  };

  const recordedAt = params.recordedAt ? safeString(params.recordedAt) : new Date().toISOString();
  const toolName = params.toolName !== undefined ? safeString(params.toolName) : null;
  const toolInput = params.toolInput !== undefined ? params.toolInput : null;
  const target = safeString(params.target || params.file || params.filePath || '');
  const principal = safeString(params.principal || params.agentId || 'agent');
  const decision = safeString(params.decision || 'allow');
  const idempotencyKey = safeString(params.idempotencyKey || params.actionId || '');
  const providerEventId = safeString(params.providerEventId || '');

  const requestDigest = params.requestDigest || computeCanonicalRequestDigest({
    toolName,
    toolInput,
    target,
    idempotencyKey,
    recordedAt,
  });

  let signature = params.signature || null;
  if (!signature) {
    try {
      signature = signReceiptDigest(requestDigest, params.signingKey);
    } catch {
      signature = null; // unsigned when no key configured
    }
  }

  // Which rule made the decision, and which policy it came from, so a receipt can be
  // matched to the rule set that was live at the time.
  const ruleId = safeString(params.ruleId || params.gateId || '') || null;
  const policy = (params.policy && typeof params.policy === 'object') ? params.policy : currentPolicyVersion();

  return {
    actionId: safeString(params.actionId) || null,
    toolName,
    toolInput,
    principal,
    target,
    decision,
    idempotencyKey,
    providerEventId,
    requestDigest,
    signature,
    outcome,
    recordedAt,
    ruleId,
    policy,
  };
}

// ---------------------------------------------------------------------------
// Policy version and hash chain
// ---------------------------------------------------------------------------

const CHAIN_GENESIS = 'GENESIS';
const ED25519_KEY_FILE = 'receipt-signing-ed25519.pem';

// ---------------------------------------------------------------------------
// Ed25519 signatures: anyone with the public key can check a receipt; only the key holder can sign one.
// Opt-in: `thumbgate receipts keygen` writes a private key, or THUMBGATE_RECEIPT_ED25519_KEY points at a PEM file.
// ---------------------------------------------------------------------------

function ed25519KeyPath(env = process.env) {
  return env.THUMBGATE_RECEIPT_ED25519_KEY || path.join(require('node:os').homedir(), '.thumbgate', ED25519_KEY_FILE);
}

let signerCache = null;
function loadEd25519Signer(env = process.env) {
  const keyPath = ed25519KeyPath(env);
  // Keyed on the file's mtime too, so a key created, replaced or removed while a server runs is picked up.
  let stamp = null;
  try { stamp = fs.statSync(keyPath).mtimeMs; } catch { stamp = null; }
  if (signerCache && signerCache.keyPath === keyPath && signerCache.stamp === stamp) return signerCache.signer;
  let signer = null;
  try {
    const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
    if (privateKey.asymmetricKeyType === 'ed25519') {
      const publicKey = crypto.createPublicKey(privateKey);
      signer = { privateKey, publicKey, keyId: ed25519KeyId(publicKey) };
    }
  } catch { signer = null; }
  signerCache = { keyPath, stamp, signer };
  return signer;
}

/** Short, stable id for a public key: the first 16 hex characters of the SHA-256 of its DER encoding. */
function ed25519KeyId(publicKey) {
  return sha256Hex(publicKey.export({ type: 'spki', format: 'der' })).slice(0, 16);
}

function generateEd25519Key(options = {}) {
  const keyPath = options.keyPath || ed25519KeyPath();
  if (fs.existsSync(keyPath) && !options.force) return { keyPath, created: false, ...publicKeyInfo(loadEd25519Signer({ ...process.env, THUMBGATE_RECEIPT_ED25519_KEY: keyPath })) };
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  // Remove first so the new file is created with owner-only permissions even when replacing a key (--force).
  fs.rmSync(keyPath, { force: true });
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  signerCache = null;
  return { keyPath, created: true, ...publicKeyInfo(loadEd25519Signer({ ...process.env, THUMBGATE_RECEIPT_ED25519_KEY: keyPath })) };
}

function publicKeyInfo(signer) {
  if (!signer) return { keyId: null, publicKeyPem: null };
  return { keyId: signer.keyId, publicKeyPem: signer.publicKey.export({ type: 'spki', format: 'pem' }) };
}

function verifyEd25519(entry, publicKey) {
  try {
    return crypto.verify(null, Buffer.from(entry.entryHash, 'utf8'), publicKey, Buffer.from(String(entry.ed25519Signature), 'base64'));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Post-quantum (ML-DSA, NIST FIPS 204) signatures, alongside Ed25519 ("hybrid"): a receipt signed with both keys
// stays trustworthy if either algorithm is later broken, including Ed25519 by a large quantum computer.
// Opt-in: `thumbgate receipts keygen --pq [ml-dsa-44|ml-dsa-65|ml-dsa-87]`, or THUMBGATE_RECEIPT_ML_DSA_KEY points at
// a PEM file. Uses node:crypto only (Node 24.6+ built with OpenSSL 3.5); older Node reports that it can't, never fakes it.
// ---------------------------------------------------------------------------

const ML_DSA_KEY_FILE = 'receipt-signing-ml-dsa.pem';
const ML_DSA_ALGS = ['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87'];
const ML_DSA_DEFAULT = 'ml-dsa-65';

let mlDsaSupportCache = null;
/** True when this Node can make and check ML-DSA signatures. */
function mlDsaSupported() {
  if (mlDsaSupportCache === null) {
    try {
      const { privateKey, publicKey } = crypto.generateKeyPairSync(ML_DSA_DEFAULT);
      const data = Buffer.from('thumbgate');
      mlDsaSupportCache = crypto.verify(null, data, publicKey, crypto.sign(null, data, privateKey));
    } catch { mlDsaSupportCache = false; }
  }
  return mlDsaSupportCache;
}

function mlDsaUnsupportedMessage() {
  return `ML-DSA needs Node 24.6 or newer built with OpenSSL 3.5 (this is Node ${process.versions.node}, OpenSSL ${process.versions.openssl})`;
}

function mlDsaKeyPath(env = process.env) {
  return env.THUMBGATE_RECEIPT_ML_DSA_KEY || path.join(require('node:os').homedir(), '.thumbgate', ML_DSA_KEY_FILE);
}

let mlDsaSignerCache = null;
let mlDsaWarned = false;
function loadMlDsaSigner(env = process.env) {
  const keyPath = mlDsaKeyPath(env);
  let stamp = null;
  try { stamp = fs.statSync(keyPath).mtimeMs; } catch { stamp = null; }
  if (mlDsaSignerCache && mlDsaSignerCache.keyPath === keyPath && mlDsaSignerCache.stamp === stamp) return mlDsaSignerCache.signer;
  let signer = null;
  if (stamp !== null) {
    try {
      const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
      if (ML_DSA_ALGS.includes(privateKey.asymmetricKeyType)) {
        const publicKey = crypto.createPublicKey(privateKey);
        signer = { privateKey, publicKey, keyId: ed25519KeyId(publicKey), alg: privateKey.asymmetricKeyType };
      }
    } catch { signer = null; }
    // A key is there but can't be used: say so once rather than quietly writing receipts without the PQ signature.
    if (!signer && !mlDsaWarned) {
      mlDsaWarned = true;
      process.stderr.write(`[thumbgate] ML-DSA receipt key at ${keyPath} not used: ${mlDsaSupported() ? 'not an ML-DSA private key' : mlDsaUnsupportedMessage()}\n`);
    }
  }
  mlDsaSignerCache = { keyPath, stamp, signer };
  return signer;
}

function generateMlDsaKey(options = {}) {
  const alg = options.alg || ML_DSA_DEFAULT;
  if (!ML_DSA_ALGS.includes(alg)) throw new Error(`Unknown ML-DSA parameter set "${alg}". Use one of: ${ML_DSA_ALGS.join(', ')}`);
  if (!mlDsaSupported()) throw new Error(mlDsaUnsupportedMessage());
  const keyPath = options.keyPath || mlDsaKeyPath();
  const load = () => mlDsaPublicKeyInfo(loadMlDsaSigner({ ...process.env, THUMBGATE_RECEIPT_ML_DSA_KEY: keyPath }));
  if (fs.existsSync(keyPath) && !options.force) return { keyPath, created: false, ...load() };
  const { privateKey } = crypto.generateKeyPairSync(alg);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.rmSync(keyPath, { force: true });
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  mlDsaSignerCache = null;
  return { keyPath, created: true, ...load() };
}

function mlDsaPublicKeyInfo(signer) {
  if (!signer) return { keyId: null, alg: null, publicKeyPem: null };
  return { keyId: signer.keyId, alg: signer.alg, publicKeyPem: signer.publicKey.export({ type: 'spki', format: 'pem' }) };
}

function verifyMlDsa(entry, publicKey) {
  try {
    return crypto.verify(null, Buffer.from(entry.entryHash, 'utf8'), publicKey, Buffer.from(String(entry.mlDsaSignature), 'base64'));
  } catch {
    return false;
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** JSON with sorted object keys, so the same receipt always hashes the same. */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * The policy in force: the ThumbGate version, the enforcement mode, and a hash of both plus every
 * gate the engine would load. Two receipts with the same policyHash were decided by the same gates
 * under the same enforcement mode. Computed on every receipt, not cached. Null when the gates
 * cannot be loaded.
 *
 * Decision-input inventory (what the stamp does and does not cover):
 * INCLUDED: the full loaded gate list (defaults, tier-limited auto-promoted gates, extra gates,
 * profile and harness gates) and the resolved enforcement mode (live/sidecar/simulation/batch).
 * Tier (free/pro), extra-gates paths, shared-tree and harness settings are covered through the
 * loaded gates themselves: they only change decisions by changing which gates load.
 * EXCLUDED: API keys and secrets (they never decide anything directly and do not belong in a
 * stamp), config file paths (no decision effect beyond the loaded content), and the project
 * identity of the proposed action (per-call context, recorded on the receipt, not a setting).
 * If a future input changes decisions without changing the loaded gates or the mode, add it here.
 */
function receiptGovernanceMode(env) {
  if (env.THUMBGATE_STRICT_ENFORCEMENT === '1') return 'live';
  const raw = String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase();
  if (raw === 'simulation' || raw === 'batch' || raw === 'live') return raw;
  return 'sidecar';
}

function currentPolicyVersion(env = process.env) {
  try {
    const { version } = require('../package.json');
    const config = require('./gates-engine').loadGatesConfig();
    const gates = Array.isArray(config && config.gates) ? config.gates : [];
    const enforcementMode = receiptGovernanceMode(env);
    return { thumbgateVersion: version, policyHash: sha256Hex(canonicalJson({ gates, enforcementMode })), gateCount: gates.length, enforcementMode };
  } catch {
    return null;
  }
}

/** Hash of a chained entry: everything except the hash itself and the detached signatures (Ed25519, ML-DSA). */
function receiptEntryHash(entry) {
  const { entryHash, ed25519Signature, mlDsaSignature, ...rest } = entry || {}; // eslint-disable-line no-unused-vars
  return sha256Hex(canonicalJson(rest));
}

/** Last non-empty line of the ledger, read from the end so a large ledger is not read whole. */
function readLastLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    let chunk = 64 * 1024;
    while (true) {
      const start = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
      if (lines.length > (start === 0 ? 0 : 1) || start === 0) return lines.length ? lines[lines.length - 1] : null;
      chunk *= 4;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/** Last ledger line parsed as a chained entry, or null when unreadable or pre-chain. */
function readLastEntry(filePath) {
  const last = readLastLine(filePath);
  if (!last) return null;
  try {
    const parsed = JSON.parse(last);
    return parsed && parsed.entryHash ? parsed : null;
  } catch {
    return null;
  }
}

/** Where the next entry links to: the last entry's hash, the hash of a pre-chain line, or GENESIS. */
function chainHead(filePath) {
  const last = readLastLine(filePath);
  if (!last) return { seq: 0, hash: CHAIN_GENESIS };
  try {
    const parsed = JSON.parse(last);
    if (parsed && parsed.entryHash) return { seq: Number(parsed.seq) || 0, hash: parsed.entryHash };
  } catch { /* malformed: link to its raw bytes */ }
  return { seq: 0, hash: sha256Hex(last.trim()) };
}

// Two writers appending at once would both link to the same head, so appends hold an exclusive lock file. The lock
// appears atomically with its owner already in it (pid + random token, hard-linked from a temp file), so no writer
// ever sees an empty or half-written lock. A lock whose owner process is gone is cleared only by the one writer that
// holds the reclaim guard for that owner, and only after re-reading that the lock still names the same dead owner, so a live writer's
// fresh lock is never removed. A writer removes its own lock only while it still holds its token. If the lock can't
// be had in time, the receipt is not written and the caller gets an error, rather than an append that forks the chain.
const LOCK_WAIT_MS = Number(process.env.THUMBGATE_RECEIPT_LOCK_WAIT_MS) || 5000;

function readOwner(lock) {
  try { return fs.readFileSync(lock, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? null : undefined; }
}

function ownerAlive(owner) {
  const pid = Number(String(owner).split(':')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true; // can't tell: never take it over
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

/** Create `target` holding `content`, or return false if it already exists. Atomic: link fails on EEXIST. */
function createOwnedFile(target, content) {
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  try {
    fs.linkSync(tmp, target);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Remove `target` only if it still names `deadOwner`. Returns true when it was cleared. Reclaimers of the same dead
 * owner serialize on a guard file named after that owner; the guard holder re-reads `target` before removing it, so
 * a lock that a live writer has since created is never touched. A guard left by a reclaimer that died is itself
 * reclaimed the same way (its own guard is named after the dead reclaimer), so a crash at any step can't wedge writes.
 */
function reclaimStaleLock(target, deadOwner, token, depth = 0) {
  if (depth > 8) return false;
  const guard = `${target}.reclaim-${sha256Hex(String(deadOwner)).slice(0, 16)}`;
  if (!createOwnedFile(guard, token)) {
    const guardOwner = readOwner(guard);
    if (guardOwner && !ownerAlive(guardOwner)) reclaimStaleLock(guard, guardOwner, token, depth + 1);
    return false; // a live reclaimer is at work, or we just cleared a dead one: retry
  }
  try {
    if (readOwner(target) !== deadOwner) return false; // already replaced by a live writer: leave it
    fs.rmSync(target, { force: true });
    return true;
  } finally {
    if (readOwner(guard) === token) fs.rmSync(guard, { force: true });
  }
}

function withLedgerLock(filePath, fn) {
  const lock = `${filePath}.lock`;
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!createOwnedFile(lock, token)) {
    const owner = readOwner(lock);
    if (owner === null) continue; // released between our attempt and the read
    if (owner !== undefined && !ownerAlive(owner) && reclaimStaleLock(lock, owner, token)) continue;
    if (Date.now() > deadline) throw new Error(`Receipt ledger is locked by another writer: ${lock}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return fn();
  } finally {
    if (readOwner(lock) === token) fs.rmSync(lock, { force: true });
  }
}

/** Last line of a JSONL file parsed, or null. */
function readLastJson(filePath) {
  const last = readLastLine(filePath);
  if (!last) return null;
  try { return JSON.parse(last); } catch { return null; }
}

function getSealsPath(receiptsPath) {
  return path.join(path.dirname(receiptsPath), 'action-receipt-seals.jsonl');
}

/**
 * Sign a dated statement over the current chain head, linked to the previous seal so a dropped
 * or reordered seal shows. Seals are appended to a seals file next to the ledger and printed so
 * the operator can keep a copy off the machine; a seal only helps against rewrite when a copy
 * lives somewhere the machine cannot rewrite. When no key can sign, an unsigned seal is still
 * written and the failure is reported (requested behavior): it records that sealing ran, and
 * verification never accepts an unsigned seal as signed.
 */
function createReceiptSeal(options = {}) {
  const receiptsPath = options.file || getReceiptsPath(options);
  const sealsPath = getSealsPath(receiptsPath);
  const head = chainHead(receiptsPath);
  const prev = readLastJson(sealsPath);
  // THUMBGATE_RECEIPT_SEALED_AT is a test hook for day-boundary checks, not for production use.
  const sealedAt = options.sealedAt || process.env.THUMBGATE_RECEIPT_SEALED_AT || new Date().toISOString();
  const payload = {
    type: 'thumbgate-receipt-seal',
    sealedAt,
    seq: head.seq,
    head: head.hash,
    prevSealHash: prev && prev.sealHash ? prev.sealHash : CHAIN_GENESIS,
  };
  const sealHash = sha256Hex(canonicalJson(payload));
  const signer = loadEd25519Signer();
  let seal;
  if (signer) {
    seal = { ...payload, keyId: signer.keyId, sealHash, signature: crypto.sign(null, Buffer.from(sealHash, 'utf8'), signer.privateKey).toString('base64') };
  } else {
    seal = { ...payload, sealHash, unsigned: true, signature: null, reason: 'no_signing_key' };
  }
  try {
    ensureDirFor(sealsPath);
    fs.appendFileSync(sealsPath, `${JSON.stringify(seal)}\n`, 'utf8');
  } catch (error) {
    return { ok: false, reason: `seal_write_failed: ${error && error.code}`, file: receiptsPath };
  }
  return { ok: true, signed: Boolean(signer), seal, sealsPath };
}

/**
 * Check a seals file: every seal must hash to its sealHash, link to the seal before it (a dropped,
 * reordered or corrupted earlier seal shows), and carry a valid signature from the expected,
 * independently held public key. After a legitimate key rotation the operator re-pins: older seals
 * verify against the old key, newer against the new one, and the receipt ledger records the change.
 */
function verifySealsFile(options = {}) {
  const sealsPath = options.file || null;
  let raw = '';
  try {
    raw = fs.readFileSync(sealsPath, 'utf8');
  } catch (error) {
    return { ok: false, file: sealsPath, total: 0, errors: [{ seal: 0, reason: error && error.code === 'ENOENT' ? 'missing' : `unreadable: ${error && error.code}` }] };
  }
  let publicKey = null;
  if (options.publicKey) {
    try { publicKey = crypto.createPublicKey(options.publicKey); } catch { return { ok: false, file: sealsPath, total: 0, errors: [{ seal: 0, reason: 'bad_public_key' }] }; }
  }
  if (!publicKey) return { ok: false, file: sealsPath, total: 0, errors: [{ seal: 0, reason: 'public_key_required' }] };
  const keyId = ed25519KeyId(publicKey);
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const errors = [];
  let prevSealHash = CHAIN_GENESIS;
  lines.forEach((line, index) => {
    const sealNo = index + 1;
    let seal = null;
    try { seal = JSON.parse(line); } catch { seal = null; }
    if (!seal || typeof seal !== 'object' || seal.type !== 'thumbgate-receipt-seal' || !Number.isInteger(seal.seq) || typeof seal.sealHash !== 'string') {
      errors.push({ seal: sealNo, reason: seal === null ? 'malformed' : 'bad_seal' });
      prevSealHash = sha256Hex(line);
      return;
    }
    const { signature, sealHash, keyId: sealKeyId, ...payload } = seal;
    const recomputed = sha256Hex(canonicalJson(payload));
    if (recomputed !== sealHash) errors.push({ seal: sealNo, reason: 'seal_edited' });
    if (seal.prevSealHash !== prevSealHash) errors.push({ seal: sealNo, reason: 'seal_chain_broken' });
    if (seal.unsigned || !signature) errors.push({ seal: sealNo, reason: 'unsigned_seal' });
    else if (sealKeyId !== keyId) errors.push({ seal: sealNo, reason: 'signed_by_other_key' });
    else {
      let okSig = false;
      try { okSig = crypto.verify(null, Buffer.from(sealHash, 'utf8'), publicKey, Buffer.from(String(signature), 'base64')); } catch { okSig = false; }
      if (!okSig) errors.push({ seal: sealNo, reason: 'bad_signature' });
    }
    // The next seal links to this seal as it actually is: an edited seal breaks the link forward.
    prevSealHash = recomputed === sealHash ? sealHash : recomputed;
  });
  return { ok: errors.length === 0, file: sealsPath, total: lines.length, keyId, errors };
}

/**
 * Check the ledger. Each chained entry must hash to its entryHash (not edited) and point at the entry before it
 * (nothing deleted, inserted or reordered). Lines written before the chain existed are counted as legacy.
 * Cutting entries off the end is not visible from the file alone: compare `head` and `chained` with a value
 * recorded elsewhere.
 */
function verifyReceiptChain(options = {}) {
  const filePath = options.file || getReceiptsPath(options);
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    // No default ledger yet is an empty, valid ledger. A file the caller named that isn't there, or anything else
    // (a directory, no permission, an I/O error), means nothing was checked.
    const missing = error && error.code === 'ENOENT' && !options.file;
    if (!missing) {
      return { ok: false, file: filePath, total: 0, chained: 0, legacy: 0, signed: 0, head: CHAIN_GENESIS, errors: [{ line: 0, reason: error && error.code === 'ENOENT' ? 'missing' : `unreadable: ${error && error.code}` }] };
    }
    // Keep checking with an empty ledger, so a pinned checkpoint or a signing requirement still applies.
    raw = '';
  }
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const errors = [];
  let prev = { seq: 0, hash: CHAIN_GENESIS };
  let chained = 0;
  let legacy = 0;
  let signed = 0;
  const chainedEntries = [];
  let publicKey = null;
  if (options.publicKey) {
    try { publicKey = crypto.createPublicKey(options.publicKey); } catch { return { ok: false, file: filePath, total: 0, chained: 0, legacy: 0, signed: 0, head: CHAIN_GENESIS, errors: [{ line: 0, reason: 'bad_public_key' }] }; }
  }
  let pqPublicKey = null;
  if (options.pqPublicKey) {
    const fail = (reason) => ({ ok: false, file: filePath, total: 0, chained: 0, legacy: 0, signed: 0, pqSigned: 0, head: CHAIN_GENESIS, errors: [{ line: 0, reason }] });
    if (!mlDsaSupported()) return fail('ml_dsa_unsupported');
    try { pqPublicKey = crypto.createPublicKey(options.pqPublicKey); } catch { return fail('bad_pq_public_key'); }
    if (!ML_DSA_ALGS.includes(pqPublicKey.asymmetricKeyType)) return fail('bad_pq_public_key');
  }
  if (options.requireSigned && !publicKey && !pqPublicKey) {
    return { ok: false, file: filePath, total: 0, chained: 0, legacy: 0, signed: 0, head: CHAIN_GENESIS, errors: [{ line: 0, reason: 'public_key_required' }] };
  }
  const keyId = publicKey ? ed25519KeyId(publicKey) : null;
  const pqKeyId = pqPublicKey ? ed25519KeyId(pqPublicKey) : null;
  let pqSigned = 0;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    let entry = null;
    try { entry = JSON.parse(line); } catch { /* handled below */ }
    if (!entry || !entry.entryHash) {
      if (!entry) errors.push({ line: lineNo, reason: 'malformed' });
      else if (chained > 0) errors.push({ line: lineNo, reason: 'unchained_after_chain_start' });
      // A line with no hash carries no signature: strict mode must not let a stripped or pre-chain line through.
      if (entry && options.requireSigned) errors.push({ line: lineNo, reason: 'unsigned' });
      legacy += 1;
      prev = { seq: 0, hash: sha256Hex(line) };
      return;
    }
    chained += 1;
    if (receiptEntryHash(entry) !== entry.entryHash) errors.push({ line: lineNo, reason: 'entry_edited' });
    if (entry.prevHash !== prev.hash) errors.push({ line: lineNo, reason: 'chain_broken' });
    // seq starts at 1 after GENESIS or a pre-chain line and goes up by exactly one.
    if (!Number.isInteger(entry.seq) || entry.seq !== prev.seq + 1) errors.push({ line: lineNo, reason: 'seq_gap' });
    if (entry.ed25519Signature) signed += 1;
    if (publicKey) {
      if (!entry.ed25519Signature) {
        if (options.requireSigned) errors.push({ line: lineNo, reason: 'unsigned' });
      } else if (entry.ed25519KeyId !== keyId) {
        errors.push({ line: lineNo, reason: 'signed_by_other_key' });
      } else if (!verifyEd25519(entry, publicKey)) {
        errors.push({ line: lineNo, reason: 'bad_signature' });
      }
    }
    if (entry.mlDsaSignature) pqSigned += 1;
    if (pqPublicKey) {
      if (!entry.mlDsaSignature) {
        if (options.requireSigned) errors.push({ line: lineNo, reason: 'pq_unsigned' });
      } else if (entry.mlDsaKeyId !== pqKeyId || entry.mlDsaAlg !== pqPublicKey.asymmetricKeyType) {
        errors.push({ line: lineNo, reason: 'pq_signed_by_other_key' });
      } else if (!verifyMlDsa(entry, pqPublicKey)) {
        errors.push({ line: lineNo, reason: 'pq_bad_signature' });
      }
    }
    chainedEntries.push({ seq: entry.seq, entryHash: entry.entryHash });
    prev = { seq: Number.isInteger(entry.seq) ? entry.seq : prev.seq + 1, hash: entry.entryHash };
  });
  // A pinned seal is an independently stored checkpoint: the sealed entry must still be in the chain.
  if (options.pinnedSeal !== undefined && options.pinnedSeal !== null) {
    const seal = options.pinnedSeal;
    if (!publicKey) {
      errors.push({ line: 0, reason: 'pinned_seal_needs_pubkey' });
    } else {
      const wellFormed = typeof seal === 'object'
        && seal.type === 'thumbgate-receipt-seal'
        && Number.isInteger(seal.seq)
        && typeof seal.sealedAt === 'string'
        && typeof seal.sealHash === 'string'
        && typeof seal.prevSealHash === 'string'
        && (seal.head === CHAIN_GENESIS || (typeof seal.head === 'string' && /^[0-9a-f]{64}$/.test(seal.head)));
      if (!wellFormed) {
        errors.push({ line: 0, reason: 'bad_seal' });
      } else if (seal.unsigned || !seal.signature) {
        errors.push({ line: 0, reason: 'unsigned_seal' });
      } else {
        const { signature, sealHash, keyId: sealKeyId, ...payload } = seal;
        const expect = sha256Hex(canonicalJson(payload));
        let sealOk = expect === sealHash && sealKeyId === keyId;
        if (sealOk) {
          try { sealOk = crypto.verify(null, Buffer.from(expect, 'utf8'), publicKey, Buffer.from(String(signature), 'base64')); } catch { sealOk = false; }
        }
        if (!sealOk) errors.push({ line: 0, reason: 'bad_seal' });
        else {
          const sealedPointPresent = chainedEntries.some((e) => e.seq === seal.seq && e.entryHash === seal.head)
            || (seal.seq === 0 && seal.head === CHAIN_GENESIS && chained === 0);
          if (!sealedPointPresent) errors.push({ line: 0, reason: 'pinned_head_not_in_chain' });
        }
      }
    }
  }
  return { ok: errors.length === 0, file: filePath, total: lines.length, chained, legacy, signed, signatureChecked: Boolean(publicKey), keyId, pqSigned, pqSignatureChecked: Boolean(pqPublicKey), pqKeyId, pqAlg: pqPublicKey ? pqPublicKey.asymmetricKeyType : null, head: prev.hash, errors };
}

/**
 * Append a receipt to the JSONL ledger.
 * @param {object} params - { actionId, toolName, toolInput, outcome:{ diff, exitCode, testOutcome, stateHash } }
 * @param {object} [options] - feedback-paths options (e.g. for tests).
 * @returns {object} The stored receipt record (with recorded:true).
 */
function recordReceipt(params = {}, options = {}) {
  const base = normalizeReceipt(params);
  const receiptsPath = getReceiptsPath(options);
  ensureDirFor(receiptsPath);
  return withLedgerLock(receiptsPath, () => {
    const head = chainHead(receiptsPath);
    const prevEntry = readLastEntry(receiptsPath);
    const receipt = { ...base, seq: head.seq + 1, prevHash: head.hash };
    const signer = loadEd25519Signer();
    const pqSigner = loadMlDsaSigner();
    if (signer) receipt.ed25519KeyId = signer.keyId; // inside the hash, so the key id can't be swapped
    if (pqSigner) { receipt.mlDsaKeyId = pqSigner.keyId; receipt.mlDsaAlg = pqSigner.alg; }
    // Watch the key, not just the chain: a changed or dropped signing key is recorded and announced.
    const prevKeyId = prevEntry && prevEntry.ed25519KeyId ? prevEntry.ed25519KeyId : null;
    if (prevKeyId && (!signer || signer.keyId !== prevKeyId)) {
      receipt.signingKeyChanged = { from: prevKeyId, to: signer ? signer.keyId : null };
      process.stderr.write(`ThumbGate receipts: signing key changed (was ${prevKeyId}${signer ? `, now ${signer.keyId}` : '; new receipts are unsigned'}). If you did not rotate the key, investigate this machine.\n`);
    }
    // Policy drift between receipts is recorded on the receipt; the actor is marked unknown unless known.
    const prevPolicyHash = prevEntry && prevEntry.policy && prevEntry.policy.policyHash ? prevEntry.policy.policyHash : null;
    if (prevPolicyHash && receipt.policy && receipt.policy.policyHash && receipt.policy.policyHash !== prevPolicyHash) {
      receipt.policyChange = { from: prevPolicyHash, to: receipt.policy.policyHash, actor: 'unknown' };
    }
    // Settings-change history: the first sight of each policy fingerprint stores the full
    // effective settings locally (0600; gate content is the operator's own local data, written
    // only under the existing .thumbgate store and never transmitted; no keys, env values or
    // secrets are included). Each change is appended with old and new fingerprints, the
    // gate-level diff between the snapshots, and actor/surface recorded only when the caller
    // knows them. Direct edits to gate files and environment changes are 'unknown' because
    // ThumbGate does not mediate them; the fingerprint drift is still recorded.
    // A caller can supply its own policy object; only a plain SHA-256 hex fingerprint may reach a file path.
    const SAFE_POLICY_HASH = /^[0-9a-f]{64}$/;
    if (receipt.policy && typeof receipt.policy.policyHash === 'string' && SAFE_POLICY_HASH.test(receipt.policy.policyHash)) {
      try {
        const ledgerDir = path.dirname(receiptsPath);
        const policiesDir = path.join(ledgerDir, 'policies');
        const snapshotPath = path.join(policiesDir, `${receipt.policy.policyHash}.json`);
        if (!fs.existsSync(snapshotPath)) {
          let fullSettings = receipt.policy;
          try {
            const config = require('./gates-engine').loadGatesConfig();
            fullSettings = { ...receipt.policy, gates: Array.isArray(config && config.gates) ? config.gates : [] };
          } catch { /* snapshot then holds the compact stamp only */ }
          fs.mkdirSync(policiesDir, { recursive: true, mode: 0o700 });
          fs.writeFileSync(snapshotPath, `${JSON.stringify(fullSettings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        }
        if (receipt.policyChange) {
          receipt.policyChange.actor = typeof options.actor === 'string' && options.actor ? options.actor : 'unknown';
          receipt.policyChange.surface = typeof options.surface === 'string' && options.surface ? options.surface : 'unknown';
          const gateId = (g) => (g && (g.id || g.name || g.pattern)) || JSON.stringify(g);
          const loadSnapshot = (hash) => {
            try { return JSON.parse(fs.readFileSync(path.join(policiesDir, `${hash}.json`), 'utf8')) || {}; } catch { return {}; }
          };
          const prevSnap = loadSnapshot(receipt.policyChange.from);
          const currSnap = loadSnapshot(receipt.policyChange.to);
          const prevGates = Array.isArray(prevSnap.gates) ? prevSnap.gates : [];
          const currGates = Array.isArray(currSnap.gates) ? currSnap.gates : [];
          const prevById = new Map(prevGates.map((g) => [gateId(g), g]));
          const currById = new Map(currGates.map((g) => [gateId(g), g]));
          receipt.policyChange.addedGateIds = [...currById.keys()].filter((id) => !prevById.has(id));
          receipt.policyChange.removedGateIds = [...prevById.keys()].filter((id) => !currById.has(id));
          // Old and new values for gates whose content changed under the same id. Gate content is
          // the operator's own local settings; the log stays local and 0600 like the snapshots.
          receipt.policyChange.changedGates = [...currById.entries()]
            .filter(([id, g]) => prevById.has(id) && canonicalJson(prevById.get(id)) !== canonicalJson(g))
            .map(([id, g]) => ({ id, from: prevById.get(id), to: g }));
          if (prevSnap.enforcementMode !== currSnap.enforcementMode) {
            receipt.policyChange.enforcementMode = { from: prevSnap.enforcementMode || null, to: currSnap.enforcementMode || null };
          }
          fs.appendFileSync(path.join(ledgerDir, 'policy-changes.jsonl'), `${JSON.stringify({ at: receipt.recordedAt, ...receipt.policyChange })}\n`, { encoding: 'utf8', mode: 0o600 });
        }
      } catch { /* history is best-effort; the receipt itself already carries the change */ }
    }
    receipt.entryHash = receiptEntryHash(receipt);
    if (signer) receipt.ed25519Signature = crypto.sign(null, Buffer.from(receipt.entryHash, 'utf8'), signer.privateKey).toString('base64');
    if (pqSigner) receipt.mlDsaSignature = crypto.sign(null, Buffer.from(receipt.entryHash, 'utf8'), pqSigner.privateKey).toString('base64');
    fs.appendFileSync(receiptsPath, `${JSON.stringify(receipt)}\n`, 'utf8');
    return { recorded: true, ...receipt };
  });
}

/**
 * Read all receipts from the ledger (oldest first). Tolerates malformed lines.
 * @param {object} [options]
 * @returns {object[]}
 */
function readAllReceipts(options = {}) {
  const receiptsPath = getReceiptsPath(options);
  let raw;
  try {
    raw = fs.readFileSync(receiptsPath, 'utf8');
  } catch {
    return [];
  }
  const receipts = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      receipts.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return receipts;
}

/**
 * Return the most recent receipt for a given actionId, or null.
 * @param {string} actionId
 * @param {object} [options]
 * @returns {object|null}
 */
function getReceiptForAction(actionId, options = {}) {
  if (!actionId) return null;
  const target = safeString(actionId);
  const receipts = readAllReceipts(options);
  for (let i = receipts.length - 1; i >= 0; i -= 1) {
    if (safeString(receipts[i].actionId) === target) return receipts[i];
  }
  return null;
}

/**
 * Return the last n receipts (most recent last, preserving chronological order).
 * @param {number} [n=20]
 * @param {object} [options]
 * @returns {object[]}
 */
function getRecentReceipts(n = 20, options = {}) {
  const limit = Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 20;
  const receipts = readAllReceipts(options);
  return receipts.slice(-limit);
}

/**
 * Build the "action -> outcome" lesson string for a matched receipt.
 * @param {object} receipt
 * @returns {string}
 */
function buildOutcomePairedLesson(receipt) {
  if (!receipt) return '';
  const toolName = safeString(receipt.toolName) || 'action';
  const inputSummary = summarizeInput(receipt.toolInput);
  const outcomeSummary = summarizeOutcome(receipt.outcome);
  return `${toolName}(${inputSummary}) -> ${outcomeSummary}`;
}

/**
 * Resolve which actionId a feedback payload refers to. Supports both the
 * legacy `lastAction` shape (object or string) and a flat `actionId` field.
 * @param {object} feedbackParams
 * @returns {string|null}
 */
function resolveFeedbackActionId(feedbackParams = {}) {
  if (feedbackParams.actionId) return safeString(feedbackParams.actionId);

  const lastAction = feedbackParams.lastAction;
  if (!lastAction) return null;
  if (typeof lastAction === 'string') return safeString(lastAction);
  if (typeof lastAction === 'object') {
    if (lastAction.actionId) return safeString(lastAction.actionId);
    if (lastAction.id) return safeString(lastAction.id);
  }
  return null;
}

/**
 * Enrich a capture_feedback payload with the most recent matching receipt's
 * outcome so the lesson pipeline encodes action->outcome. If no receipt
 * matches, the original payload is returned unchanged (never throws).
 * @param {object} feedbackParams
 * @param {object} [options]
 * @returns {object}
 */
function pairFeedbackWithReceipt(feedbackParams = {}, options = {}) {
  const actionId = resolveFeedbackActionId(feedbackParams);
  if (!actionId) return feedbackParams;

  let receipt = null;
  try {
    receipt = getReceiptForAction(actionId, options);
  } catch {
    return feedbackParams;
  }
  if (!receipt) return feedbackParams;

  const outcomePairedLesson = buildOutcomePairedLesson(receipt);

  return {
    ...feedbackParams,
    outcome: { ...receipt.outcome },
    outcomePairedLesson,
    receiptActionId: actionId,
  };
}

/**
 * Build construct_context_pack-shaped candidate entries from receipts that
 * match a free-text query. Returns [{ namespace, text, score }].
 * @param {string} query
 * @param {number} [limit=5]
 * @param {object} [options]
 * @returns {Array<{namespace:string, text:string, score:number}>}
 */
function buildReceiptContextEntries(query, limit = 5, options = {}) {
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 5;
  const receipts = readAllReceipts(options);
  if (receipts.length === 0) return [];

  const queryTokens = safeString(query)
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);

  const scored = receipts.map((receipt) => {
    const lesson = buildOutcomePairedLesson(receipt);
    const haystack = `${lesson} ${safeString(receipt.toolName)} ${summarizeInput(receipt.toolInput)}`.toLowerCase();
    let score = 0;
    for (const token of queryTokens) {
      if (haystack.includes(token)) score += 1;
    }
    const text = `${lesson} [outcome: ${summarizeOutcome(receipt.outcome)}]`;
    return { namespace: 'action-receipts', text, score };
  });

  // When the query is empty, surface the most recent receipts (score 0 but
  // still useful for the pack); otherwise rank by token overlap.
  const ranked = queryTokens.length === 0
    ? scored.slice(-cap).reverse()
    : scored
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, cap);

  return ranked;
}

/**
 * Reconstruct model-visible facts from the session/receipt log.
 * A missing receipt fails closed so the model cannot invent world-state.
 */
function reconstructModelVisibleFacts(actionId, options = {}) {
  const receipt = getReceiptForAction(actionId, options);
  if (!receipt) {
    return { ok: false, failClosed: true, reason: 'missing_receipt' };
  }
  if (!verifyReceiptSignature(receipt, options.signingKey)) {
    return { ok: false, failClosed: true, reason: 'unauthenticated_receipt' };
  }
  return {
    ok: true,
    facts: {
      actionId: receipt.actionId,
      toolName: receipt.toolName,
      toolInput: receipt.toolInput,
      decision: receipt.decision,
      principal: receipt.principal,
      requestDigest: receipt.requestDigest,
      recordedAt: receipt.recordedAt,
      outcome: receipt.outcome,
    },
  };
}

/**
 * OneShot FORMAT (oneshotagent.com/thesis, 2026-10-04): the model is not the
 * control. These functions quote and reserve before a side effect, and they
 * refuse a worker's own "done". They do not move money and they do not open
 * ThumbGate's $0 agent spend wall. An omitted cash cap is $0.
 */
function canonicalOneShotValue(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      throw new TypeError('unhashable');
    }
    const encoded = JSON.stringify(value === undefined ? null : value);
    if (typeof encoded !== 'string') throw new TypeError('unhashable');
    return encoded;
  }
  if (seen.has(value)) throw new TypeError('cycle');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => canonicalOneShotValue(entry, seen)).join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('unhashable');
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalOneShotValue(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function oneShotFlag(value) {
  return value === true || value === 1 || value === 'true';
}

function oneShotId(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function oneShotCents(usd, mode = 'ceil') {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  const scaled = Math.round(usd * 10000);
  const cents = mode === 'floor' ? Math.floor(scaled / 100) : Math.ceil(scaled / 100);
  if (usd > 0 && cents <= 0) return 1;
  return cents;
}

function hashOneShotAction({ toolName, toolInput, quotedUsd, idempotencyKey } = {}) {
  const quoteField = typeof quotedUsd === 'number' && Number.isFinite(quotedUsd)
    ? String(quotedUsd)
    : '';
  const payload = [
    encodeCanonicalField(toolName),
    encodeCanonicalField(canonicalOneShotValue(toolInput)),
    encodeCanonicalField(quoteField),
    encodeCanonicalField(idempotencyKey),
  ].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function oneShotDecision(verdict, reason, extra = {}) {
  return {
    actionHash: '',
    reservedUsd: 0,
    ...extra,
    verdict,
    reason,
    charged: false,
  };
}

function clampCapToCeiling(value, ceiling) {
  if (value == null) return ceiling;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(value, ceiling);
}

function nonNegativeUsd(value) {
  if (value == null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function evaluateOneShotControl(input = {}) {
  let actionHash = '';
  try {
    actionHash = hashOneShotAction(input);
  } catch {
    return oneShotDecision('hold', 'action_unreadable', { actionHash: '' });
  }
  const base = { actionHash };

  if (oneShotFlag(input.uncapped)) {
    return oneShotDecision('deny', 'uncapped_refused', base);
  }

  const rawCap = input.cashCapUsd;
  if (rawCap != null && (typeof rawCap !== 'number' || !Number.isFinite(rawCap) || rawCap < 0)) {
    return oneShotDecision('hold', 'cap_unreadable', base);
  }
  const agentCeilingUsd = rawCap == null ? 0 : rawCap;

  if (input.ledgerReadable !== true) {
    return oneShotDecision('hold', 'ledger_unreadable', base);
  }

  const quote = input.quotedUsd;
  if (typeof quote !== 'number' || !Number.isFinite(quote) || quote < 0) {
    return oneShotDecision('hold', 'quote_required', base);
  }

  if (input.idempotencyKey != null && input.idempotencyKey !== '' && typeof input.idempotencyKey !== 'string') {
    return oneShotDecision('hold', 'idempotency_unreadable', base);
  }
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey !== '' && key === '') {
    return oneShotDecision('hold', 'idempotency_unreadable', base);
  }
  if (input.chargedKeys != null && !Array.isArray(input.chargedKeys)) {
    return oneShotDecision('hold', 'ledger_unreadable', base);
  }
  if (input.inFlightKeys != null && !Array.isArray(input.inFlightKeys)) {
    return oneShotDecision('hold', 'ledger_unreadable', base);
  }
  const sameKey = (list) => Array.isArray(list) && list.some((entry) => typeof entry === 'string' && entry.trim() === key);
  if (key && sameKey(input.chargedKeys)) {
    return oneShotDecision('deny', 'idempotent_replay', base);
  }
  if (key && sameKey(input.inFlightKeys)) {
    return oneShotDecision('hold', 'idempotency_in_flight', base);
  }

  const perCallUsd = clampCapToCeiling(input.perCallCapUsd, agentCeilingUsd);
  const dailyUsd = clampCapToCeiling(input.dailyCapUsd, agentCeilingUsd);
  const spentUsd = nonNegativeUsd(input.spentTodayUsd);
  const inFlightUsd = nonNegativeUsd(input.inFlightUsd);
  if (spentUsd == null || inFlightUsd == null) {
    return oneShotDecision('hold', 'ledger_unreadable', base);
  }
  if (perCallUsd == null || dailyUsd == null) {
    return oneShotDecision('hold', 'cap_unreadable', base);
  }

  const quoteCents = oneShotCents(quote, 'ceil');
  const perCallCents = oneShotCents(perCallUsd, 'floor');
  const dailyCents = oneShotCents(dailyUsd, 'floor');
  const spentCents = oneShotCents(spentUsd, 'ceil');
  const inFlightCents = oneShotCents(inFlightUsd, 'ceil');
  if ([quoteCents, perCallCents, dailyCents, spentCents, inFlightCents].some((cents) => cents == null)) {
    return oneShotDecision('hold', 'cap_unreadable', base);
  }

  if (quoteCents > perCallCents) {
    return oneShotDecision('deny', 'over_per_call_cap', base);
  }
  if (spentCents + inFlightCents + quoteCents > dailyCents) {
    return oneShotDecision('deny', 'over_daily_cap', base);
  }

  if (oneShotFlag(input.irreversible) || oneShotFlag(input.approvalRequired)) {
    const approval = input.approval;
    if (!approval || typeof approval !== 'object') {
      return oneShotDecision('hold', 'approval_required', base);
    }
    if (oneShotFlag(approval.used)) {
      return oneShotDecision('deny', 'approval_replay', base);
    }
    if (approval.expiresAt != null) {
      const expiresAt = Number(approval.expiresAt);
      const now = Number(input.now != null ? input.now : Date.now());
      if (!Number.isFinite(expiresAt) || !Number.isFinite(now) || expiresAt <= now) {
        return oneShotDecision('deny', 'approval_expired', base);
      }
    }
    if (approval.actionHash !== actionHash) {
      return oneShotDecision('deny', 'approval_action_mismatch', base);
    }
  }

  return oneShotDecision('allow', 'within_cap', { ...base, reservedUsd: quote });
}

function evaluateOneShotGoalDone(input = {}) {
  if (oneShotFlag(input.budgetExhausted)) {
    return { status: 'out_of_budget', done: false, reason: 'budget_exhausted', missing: [] };
  }

  const runStartedAt = input.runStartedAt;
  const check = input.check;
  const checkObject = Boolean(check) && typeof check === 'object';
  if (checkObject && check.passed === false) {
    const missing = Array.isArray(check.missing) && check.missing.length > 0
      ? check.missing.slice()
      : ['check_failed'];
    return { status: 'failed', done: false, reason: 'check_failed', missing };
  }

  const checkWrittenBeforeRun = checkObject
    && typeof check.writtenAt === 'number'
    && Number.isFinite(check.writtenAt)
    && typeof runStartedAt === 'number'
    && Number.isFinite(runStartedAt)
    && check.writtenAt < runStartedAt;

  if (checkWrittenBeforeRun && check.passed === true) {
    if (!oneShotEvidenceBacked(input)) {
      return {
        status: 'waiting_owner',
        done: false,
        reason: 'evidence_missing',
        missing: ['verification_evidence'],
      };
    }
    return { status: 'done', done: true, reason: 'check_confirmed', missing: [] };
  }

  const workerId = oneShotId(input.workerId);
  const confirmerId = oneShotId(input.confirmerId);
  if (workerId && confirmerId && confirmerId === workerId) {
    return { status: 'waiting_owner', done: false, reason: 'worker_cannot_confirm', missing: [] };
  }
  if (workerId && confirmerId && confirmerId !== workerId) {
    if (!oneShotEvidenceBacked(input)) {
      return {
        status: 'waiting_owner',
        done: false,
        reason: 'evidence_missing',
        missing: ['verification_evidence'],
      };
    }
    return { status: 'done', done: true, reason: 'owner_confirmed', missing: [] };
  }

  return {
    status: 'waiting_owner',
    done: false,
    reason: input.modelSaysDone === true ? 'model_done_ignored' : 'check_missing',
    missing: [],
  };
}

function oneShotPayloadNeedsControl(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return false;
  const name = String(toolName || '');
  const status = typeof toolInput.status === 'string' ? toolInput.status.trim().toLowerCase() : '';
  if ((name === 'record_task_outcome' || name === 'verify_claim') && (status === 'completed' || status === 'done')) {
    return true;
  }
  if (toolInput.modelSaysDone === true || toolInput.goalDone === true) return true;
  if (oneShotFlag(toolInput.budgetExhausted)) return true;
  if (Object.prototype.hasOwnProperty.call(toolInput, 'quotedUsd')) return true;
  return oneShotFlag(toolInput.uncapped)
    || oneShotFlag(toolInput.irreversible)
    || oneShotFlag(toolInput.approvalRequired);
}

function oneShotIsDoneClaim(toolName, input) {
  const name = String(toolName || '');
  const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
  if ((name === 'record_task_outcome' || name === 'verify_claim') && (status === 'completed' || status === 'done')) {
    return true;
  }
  return input.modelSaysDone === true || input.goalDone === true || oneShotFlag(input.budgetExhausted);
}

function oneShotEvidenceBacked(input) {
  const verification = input && input.verification;
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return false;
  const evidence = verification.evidence;
  const worker = oneShotId(input.workerId) || 'worker';
  const verifier = oneShotId(verification.verifier);
  return verification.performed === true
    && verification.passed === true
    && Array.isArray(evidence)
    && evidence.length > 0
    && verifier !== worker;
}

function oneShotLiveGoalInput(input = {}) {
  const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
  const goalInput = {
    budgetExhausted: input.budgetExhausted,
    modelSaysDone: input.modelSaysDone === true
      || input.goalDone === true
      || status === 'completed'
      || status === 'done',
    workerId: oneShotId(input.workerId) || 'worker',
    confirmerId: '',
    verification: input.verification,
  };
  const verification = input.verification;
  const verificationFailed = Boolean(verification)
    && typeof verification === 'object'
    && !Array.isArray(verification)
    && verification.passed === false;
  const checkFailed = Boolean(input.check) && typeof input.check === 'object' && input.check.passed === false;
  if (verificationFailed || checkFailed) {
    const missing = checkFailed && Array.isArray(input.check.missing) ? input.check.missing : undefined;
    goalInput.check = missing ? { passed: false, missing } : { passed: false };
    return goalInput;
  }
  if (oneShotEvidenceBacked(input)) {
    goalInput.check = { writtenAt: 0, passed: true };
    goalInput.runStartedAt = 1;
    return goalInput;
  }
  return goalInput;
}

const ONESHOT_CONTROL_KEYS = new Set([
  'toolName',
  'toolInput',
  'quotedUsd',
  'idempotencyKey',
  'cashCapUsd',
  'ledgerReadable',
  'uncapped',
  'irreversible',
  'approvalRequired',
  'approval',
  'perCallCapUsd',
  'dailyCapUsd',
  'spentTodayUsd',
  'inFlightUsd',
  'chargedKeys',
  'inFlightKeys',
  'now',
  'budgetExhausted',
  'modelSaysDone',
  'goalDone',
  'status',
  'workerId',
  'confirmerId',
  'runStartedAt',
  'check',
  'verification',
]);

function oneShotActionBody(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  if (input.toolInput && typeof input.toolInput === 'object') return input.toolInput;
  const body = {};
  for (const key of Object.keys(input)) {
    if (ONESHOT_CONTROL_KEYS.has(key)) continue;
    body[key] = input[key];
  }
  return body;
}

function oneShotHookDeny(gate, detail) {
  const ruleId = detail && detail.reason ? detail.reason : 'held';
  const message = gate === 'oneshot-goal-done'
    ? `ThumbGate refused this done-claim (${ruleId}) [oneshot-goal-done]. The worker cannot mark its own goal done.`
    : `ThumbGate refused this quoted action (${ruleId}) [oneshot-control]. The agent cash cap stays $0.`;
  return {
    decision: 'deny',
    gate,
    ruleId,
    reason: message,
    message,
    severity: 'high',
    oneShot: detail,
  };
}

function evaluateOneShotPretool(toolName, toolInput) {
  if (!oneShotPayloadNeedsControl(toolName, toolInput)) return null;
  const input = toolInput;
  const quoted = Object.prototype.hasOwnProperty.call(input, 'quotedUsd')
    || oneShotFlag(input.uncapped)
    || oneShotFlag(input.irreversible)
    || oneShotFlag(input.approvalRequired);
  if (quoted) {
    const control = evaluateOneShotControl({
      ...input,
      toolName: typeof input.toolName === 'string' && input.toolName ? input.toolName : toolName,
      toolInput: oneShotActionBody(input),
      cashCapUsd: 0,
    });
    if (control.verdict !== 'allow') return oneShotHookDeny('oneshot-control', control);
  }
  if (oneShotIsDoneClaim(toolName, input)) {
    const goal = evaluateOneShotGoalDone(oneShotLiveGoalInput(input));
    if (!goal.done) return oneShotHookDeny('oneshot-goal-done', goal);
  }
  return null;
}

/**
 * `thumbgate receipts verify [--file <path>] [--pubkey <pem file>] [--require-signed] [--json]`
 * `thumbgate receipts keygen` / `thumbgate receipts pubkey` (add `--pq [ml-dsa-65]` for the post-quantum key)
 * verify exits 0 when the ledger is intact (and, with --pubkey, every signature checks out), 1 when it is not.
 */
function runReceiptsCli(argv = []) {
  const [sub, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); return i === -1 ? null : (rest[i + 1] || ''); };
  const json = rest.includes('--json');
  const pqIndex = rest.indexOf('--pq');
  if ((sub === 'keygen' || sub === 'pubkey') && pqIndex !== -1) {
    const next = rest[pqIndex + 1];
    const alg = next && !next.startsWith('--') ? next : undefined;
    let info;
    try {
      info = sub === 'keygen'
        ? generateMlDsaKey({ alg, force: rest.includes('--force') })
        : { keyPath: mlDsaKeyPath(), ...mlDsaPublicKeyInfo(loadMlDsaSigner()) };
    } catch (error) {
      console.error(`Cannot make an ML-DSA key: ${error.message}`);
      return 1;
    }
    if (!info.publicKeyPem) {
      console.error(`No ML-DSA receipt key at ${info.keyPath}. Run: thumbgate receipts keygen --pq`);
      return 1;
    }
    if (json) console.log(JSON.stringify(info, null, 2));
    else if (sub === 'pubkey') process.stdout.write(info.publicKeyPem);
    else {
      console.log(`${info.created ? 'Created' : 'Already exists'}: ${info.keyPath} (${info.alg}, private, keep it secret)`);
      console.log(`Key id ${info.keyId}. New receipts also carry a post-quantum ${info.alg} signature. Share this public key with auditors:\n`);
      process.stdout.write(info.publicKeyPem);
    }
    return 0;
  }
  if (sub === 'keygen' || sub === 'pubkey') {
    const info = sub === 'keygen' ? generateEd25519Key({ force: rest.includes('--force') }) : { keyPath: ed25519KeyPath(), ...publicKeyInfo(loadEd25519Signer()) };
    if (!info.publicKeyPem) {
      console.error(`No Ed25519 receipt key at ${info.keyPath}. Run: thumbgate receipts keygen`);
      return 1;
    }
    if (json) console.log(JSON.stringify(info, null, 2));
    else if (sub === 'pubkey') process.stdout.write(info.publicKeyPem);
    else {
      console.log(`${info.created ? 'Created' : 'Already exists'}: ${info.keyPath} (private, keep it secret)`);
      console.log(`Key id ${info.keyId}. New receipts are signed with it. Share this public key with whoever audits them:\n`);
      process.stdout.write(info.publicKeyPem);
    }
    return 0;
  }
  if (sub === 'aer1') return require('./aer1-receipts').runAer1Cli(rest);
  if (sub === 'seal') {
    const result = createReceiptSeal({ ...(flag('--file') ? { file: flag('--file') } : {}) });
    if (!result.ok) {
      console.error(`Cannot seal ${result.file}: ${result.reason}`);
      return 1;
    }
    console.log(JSON.stringify(result.seal, null, 2));
    if (result.signed) console.error('Store this seal somewhere off this machine. Next to the ledger it proves nothing.');
    else console.error('WARNING: no signing key, so this seal is UNSIGNED. It records that sealing ran but proves nothing; run `thumbgate receipts keygen` and seal again.');
    return 0;
  }
  if (sub === 'seal-verify') {
    const sealsFile = flag('--file');
    if (!sealsFile) {
      console.error('Usage: thumbgate receipts seal-verify --file <action-receipt-seals.jsonl> --pubkey <public.pem> [--json]');
      return 2;
    }
    let sealKey = null;
    if (flag('--pubkey')) {
      try { sealKey = fs.readFileSync(flag('--pubkey'), 'utf8'); } catch (error) { console.error(`Cannot read ${flag('--pubkey')}: ${error.message}`); return 1; }
    }
    const sealsResult = verifySealsFile({ file: sealsFile, publicKey: sealKey });
    if (json) console.log(JSON.stringify(sealsResult, null, 2));
    else {
      console.log(`${sealsResult.ok ? 'VALID' : 'INVALID'}: ${sealsResult.file}`);
      console.log(`  ${sealsResult.total} seal(s); signatures checked against key ${sealsResult.keyId || 'none'}.`);
      for (const e of sealsResult.errors.slice(0, 20)) console.log(`  seal ${e.seal}: ${e.reason}`);
    }
    return sealsResult.ok ? 0 : 1;
  }
  if (sub !== 'verify') {
    console.log('Usage: thumbgate receipts verify [--file <action-receipts.jsonl>] [--pubkey <public.pem>] [--pq-pubkey <ml-dsa-public.pem>] [--pinned-seal <seal.json>] [--require-signed] [--json]');
    console.log('       thumbgate receipts seal-verify --file <action-receipt-seals.jsonl> --pubkey <public.pem> [--json]');
    console.log('       thumbgate receipts keygen | pubkey | seal');
    console.log('       thumbgate receipts aer1 [--file <ledger>] [--out <file>] | --verify <file>   (AER-1 export, draft-zambo-aer1)');
    console.log('       thumbgate receipts keygen --pq [ml-dsa-44|ml-dsa-65|ml-dsa-87] | pubkey --pq   (post-quantum, Node 24.6+)');
    return sub ? 2 : 0;
  }
  let publicKey = null;
  if (flag('--pubkey')) {
    try { publicKey = fs.readFileSync(flag('--pubkey'), 'utf8'); } catch (error) { console.error(`Cannot read ${flag('--pubkey')}: ${error.message}`); return 1; }
  }
  let pinnedSeal = null;
  if (flag('--pinned-seal')) {
    try { pinnedSeal = JSON.parse(fs.readFileSync(flag('--pinned-seal'), 'utf8')); } catch (error) { console.error(`Cannot read ${flag('--pinned-seal')}: ${error.message}`); return 1; }
  }
  let pqPublicKey = null;
  if (flag('--pq-pubkey')) {
    try { pqPublicKey = fs.readFileSync(flag('--pq-pubkey'), 'utf8'); } catch (error) { console.error(`Cannot read ${flag('--pq-pubkey')}: ${error.message}`); return 1; }
  }
  const result = verifyReceiptChain({ ...(flag('--file') ? { file: flag('--file') } : {}), publicKey, pqPublicKey, pinnedSeal, requireSigned: rest.includes('--require-signed') });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.ok ? 'VALID' : 'INVALID'}: ${result.file}`);
    console.log(`  ${result.chained} chained receipt(s), ${result.legacy} from before the chain, ${result.signed} signed; head ${result.head}`);
    if (result.signatureChecked) console.log(`  Signatures checked against key ${result.keyId}.`);
    if (result.pqSignatureChecked) console.log(`  Post-quantum ${result.pqAlg} signatures checked against key ${result.pqKeyId} (${result.pqSigned} signed).`);
    else if (result.pqSigned) console.log(`  ${result.pqSigned} receipt(s) also carry an ML-DSA signature; check them with --pq-pubkey.`);
    if (result.errors.some((e) => e.reason === 'ml_dsa_unsupported')) console.log(`  ${mlDsaUnsupportedMessage()}.`);
    for (const e of result.errors.slice(0, 20)) console.log(`  line ${e.line}: ${e.reason}`);
    if (result.ok && result.chained) console.log('  Keep the head hash somewhere else: it shows later whether entries were cut off the end.');
    if (pinnedSeal && result.ok && result.chained > pinnedSeal.seq) console.log(`  Entries after the sealed point (seq ${pinnedSeal.seq}) are chain-verified only; a cut after the seal stays invisible until the next independently stored seal.`);
  }
  return result.ok ? 0 : 1;
}

module.exports = {
  runReceiptsCli,
  RECEIPTS_FILE,
  getReceiptsPath,
  recordReceipt,
  readAllReceipts,
  getReceiptForAction,
  getRecentReceipts,
  buildOutcomePairedLesson,
  pairFeedbackWithReceipt,
  reconstructModelVisibleFacts,
  buildReceiptContextEntries,
  computeCanonicalRequestDigest,
  resolveReceiptSigningKey,
  signReceiptDigest,
  verifyReceiptSignature,
  verifyReceiptChain,
  createReceiptSeal,
  verifySealsFile,
  reclaimStaleLock,
  generateEd25519Key,
  loadEd25519Signer,
  generateMlDsaKey,
  loadMlDsaSigner,
  mlDsaKeyPath,
  mlDsaSupported,
  ML_DSA_ALGS,
  ed25519KeyPath,
  receiptEntryHash,
  currentPolicyVersion,
  canonicalJson,
  CHAIN_GENESIS,
  hashOneShotAction,
  evaluateOneShotControl,
  evaluateOneShotGoalDone,
  evaluateOneShotPretool,
  oneShotPayloadNeedsControl,
  oneShotLiveGoalInput,
  // exposed for testing / reuse
  summarizeInput,
  summarizeOutcome,
  resolveFeedbackActionId,
};
