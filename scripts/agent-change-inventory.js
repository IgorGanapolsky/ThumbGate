'use strict';
/**
 * Agent Change Inventory + Evidence Pack (Earnie/SCANOSS patterns, adapted).
 * Inventory first: know where agents touched crypto/secrets/prod before
 * claiming anything. Pure functions, nothing stored, code stays local —
 * only a sha256 fingerprint of the canonical evidence leaves if shared.
 * Inventory is NOT certification: no CNSA 2.0 / EU AI Act / CRA claim.
 */
const crypto = require('node:crypto');
const { redactSecrets } = require('./secret-redaction');

const CRYPTO_PATTERNS = [
  /\bopenssl\b/i, /\bssh-keygen\b/i, /\bgpg\b/i, /\bkeytool\b/i, /\bcertbot\b/i,
  /\baws\s+kms\b/i, /\bgcloud\s+kms\b/i, /\baz\s+keyvault\b/i, /\bvault\s+(kv|write|read)\b/i,
  /\b(createCipher|createDecipher|createSign|createVerify|generateKeyPair|randomBytes)\b/,
  /\b(rsa|ecdsa|ed25519|aes-\d+|sha-?256|sha-?512|md5|sha1)\b/i,
  /\.(pem|key|p12|pfx|keystore)\b/i, /\bprivate[_-]?key\b/i, /\bcertificate\b/i,
];
const CRYPTO_COMPONENTS = [
  'openssl','boringssl','libressl','libsodium','mbedtls','wolfssl','bouncycastle',
  'node-forge','jose','jsonwebtoken','crypto-js','tweetnacl','nacl','ring','rustls',
  'cryptography','pycryptodome','paramiko','ssh2','age','minisign',
];
const isCryptoTouching = (text) => CRYPTO_PATTERNS.some((re) => re.test(String(text || '')));
const FILE_KEYS = ['file_path', 'filePath', 'notebook_path', 'path'];
const cmdOf = (r) => {
  const input = r.toolInput || r.input || {};
  const files = FILE_KEYS.map((k) => input[k] || r[k]).filter(Boolean).join(' ');
  return [r.command || input.command || r.summary || '', files].filter(Boolean).join(' ');
};
// A warn lets the call proceed, so it counts as permitted.
const isPermitted = (r) => /allow|warn/i.test(r.decision || '');
// Overrides granted, not the lifecycle records written when one ends or expires.
const isOverrideGrant = (r) => /override/i.test(r.decision || '') && !/expire|end/i.test(r.decision || '');
const agentOf = (r) => r.agent || r.agentId || r.actor || null;

function inventory(records = []) {
  const by = (fn) => records.reduce((m, r) => { const k = fn(r) || 'unattributed'; m[k] = (m[k] || 0) + 1; return m; }, {});
  const cryptoTouching = records.filter((r) => isCryptoTouching(cmdOf(r)));
  const complete = records.filter((r) => agentOf(r) && (r.timestamp || r.ts || r.at) && (r.gate || r.gateId) && r.decision);
  return {
    total: records.length,
    byAgent: by(agentOf), byTool: by((r) => r.tool || r.toolName),
    byGate: by((r) => r.gate || r.gateId), byDecision: by((r) => r.decision),
    cryptoTouching: cryptoTouching.length,
    cryptoTouchingAllowed: cryptoTouching.filter(isPermitted).length,
    overrides: records.filter(isOverrideGrant).length,
    provenanceCompleteCount: complete.length,
    provenanceCompletePct: records.length ? Math.round(1000 * complete.length / records.length) / 10 : 0,
    unattributed: records.filter((r) => !agentOf(r)).length,
  };
}

/** SBOM (CycloneDX or SPDX JSON) -> preliminary CBOM. Nothing stored. */
function sbomToCbom(sbom = {}) {
  const comps = sbom.components || sbom.packages || [];
  const items = comps.map((c) => {
    const name = String(c.name || '').toLowerCase();
    // Boundary-aware: split scoped/hyphenated names into tokens so `string-width` does not match `ring`.
    const tokens = name.replace(/^@/, '').split(/[\/\-_.]+/);
    const hit = CRYPTO_COMPONENTS.find((k) => name === k || name === `@${k}` || tokens.join('-').includes(`-${k}-`) || tokens[0] === k || tokens[tokens.length - 1] === k);
    return hit ? { name: c.name, version: c.version || c.versionInfo || null, cryptoLibrary: hit,
      postQuantumStatus: 'unknown — inventory only, verify algorithm + version against CNSA 2.0 yourself' } : null;
  }).filter(Boolean);
  return { format: 'preliminary-cbom', sourceComponents: comps.length, cryptoComponents: items,
    disclaimer: 'Preliminary inventory from component names only. Not a CBOM certification, not CNSA 2.0 / EU compliance evidence by itself.' };
}

function remediationOrder(inv) {
  const out = [];
  if (inv.cryptoTouchingAllowed) out.push({ priority: 1, action: `Review ${inv.cryptoTouchingAllowed} allowed crypto-touching agent commands first — inventory where cryptography is used before any post-quantum claim.` });
  if (inv.unattributed) out.push({ priority: 2, action: `Attribute ${inv.unattributed} records with no agent — provenance gaps break evidence months later.` });
  if (inv.overrides) out.push({ priority: 3, action: `Review ${inv.overrides} overrides — each needs actor + reason or it reads as a false positive.` });
  if (inv.provenanceCompleteCount < inv.total) out.push({ priority: 4, action: `Provenance ${inv.provenanceCompletePct}% complete — capture agent, timestamp, gate, decision on every change, whoever or whatever wrote it.` });
  return out;
}

function buildEvidencePack(records = [], { sbom = null, generatedAt = new Date().toISOString() } = {}) {
  const inv = inventory(records);
  const recordDigests = records.map((r) => crypto.createHash('sha256').update(JSON.stringify([
    agentOf(r) || null, r.timestamp || r.ts || r.at || null, r.gate || r.gateId || null, r.decision || null, r.tool || r.toolName || null,
    redactSecrets(cmdOf(r)),
  ])).digest('hex'));
  const pack = { recordDigests, kind: 'thumbgate-agent-evidence-pack', version: 1, generatedAt, inventory: inv,
    cbom: sbom ? sbomToCbom(sbom) : null, remediation: remediationOrder(inv),
    retention: 'Keep with technical documentation for years; the fingerprint is an unkeyed sha256 over the pack and its per-record digests: it detects accidental change, not tampering by someone who can recompute it.',
    disclaimer: 'Inventory and provenance evidence only. Not certification under CNSA 2.0, EU AI Act, Cyber Resilience Act, or EN 18286.' };
  pack.fingerprint = crypto.createHash('sha256').update(JSON.stringify({ ...pack, fingerprint: undefined })).digest('hex');
  return pack;
}

function renderEvidencePack(pack) {
  const i = pack.inventory;
  return [
    `Agent change inventory — ${i.total} records, provenance ${i.provenanceCompletePct}% complete`,
    `Crypto-touching: ${i.cryptoTouching} (${i.cryptoTouchingAllowed} allowed) · overrides: ${i.overrides} · unattributed: ${i.unattributed}`,
    ...pack.remediation.map((r) => `${r.priority}. ${redactSecrets(r.action)}`),
    `Fingerprint: sha256:${pack.fingerprint.slice(0, 16)}… (code stays local, only fingerprints leave)`,
    pack.disclaimer,
  ].join('\n');
}
module.exports = { inventory, sbomToCbom, buildEvidencePack, renderEvidencePack, isCryptoTouching, CRYPTO_COMPONENTS };
