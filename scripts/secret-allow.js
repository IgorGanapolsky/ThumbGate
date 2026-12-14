'use strict';

/**
 * secret-allow.js: mark one file's flagged lines as known-safe for the staged-commit secret scan.
 *
 *   npx thumbgate unblock secret-path <file> --reason "<why it is not a secret>"
 *
 * A false positive (a test fixture, an example key, a pattern string) must not stop every commit of that file, but a
 * blanket path allow would also let a real key through later. So an allow pins the exact lines flagged today: each
 * flagged line's SHA-256 is stored, and a new or changed line in the same file is scanned and blocked as before.
 * Private key blocks are never allowed. The list lives in <repo>/.thumbgate/secret-allow.json (local, not committed)
 * and every grant is written to the override audit log.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const FILE_NAME = 'secret-allow.json';

function fingerprint(text) {
  return crypto.createHash('sha256').update(String(text).trim()).digest('hex');
}

function repoRootFor(dir) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir || process.cwd(), encoding: 'utf8', timeout: 5000 });
  return res.status === 0 ? String(res.stdout).trim() : null;
}

function storePath(repoRoot) {
  return path.join(repoRoot, '.thumbgate', FILE_NAME);
}

function readAllows(repoRoot) {
  if (!repoRoot) return [];
  try {
    const data = JSON.parse(fs.readFileSync(storePath(repoRoot), 'utf8'));
    return Array.isArray(data.allows) ? data.allows : [];
  } catch { return []; }
}

/** True when this finding's file and exact line were marked safe in this repository. */
function isAllowed(repoRoot, finding) {
  if (!finding || !finding.path || !finding.fingerprint || finding.id === 'pem_private_key') return false;
  return readAllows(repoRoot).some((a) => a.path === finding.path && Array.isArray(a.fingerprints) && a.fingerprints.includes(finding.fingerprint));
}

function allowSecretPath({ file, reason, by, cwd } = {}) {
  const why = String(reason || '').trim();
  if (why.length < 12) return { ok: false, error: 'Say why this file holds no real secret (--reason, at least 12 characters).' };
  if (!file) return { ok: false, error: 'Name the file: npx thumbgate unblock secret-path <file> --reason "..."' };
  const abs = path.resolve(cwd || process.cwd(), String(file));
  const repoRoot = repoRootFor(path.dirname(abs));
  if (!repoRoot) return { ok: false, error: `${file} is not inside a git repository.` };
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return { ok: false, error: `Cannot read ${file}.` }; }
  const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
  const { matchLines } = require('./staged-secret-gate');
  const findings = matchLines(text.split('\n').map((line) => ({ file: rel, text: line })));
  if (!findings.length) return { ok: false, error: `${rel} has no flagged line right now, so there is nothing to allow.` };
  if (findings.some((f) => f.id === 'pem_private_key')) return { ok: false, refused: true, error: `${rel} contains a private key block. That is never allowed: move the key out of the file.` };
  const allows = readAllows(repoRoot).filter((a) => a.path !== rel);
  const entry = { path: rel, fingerprints: [...new Set(findings.map((f) => f.fingerprint))], labels: [...new Set(findings.map((f) => f.label))], reason: why, by: by || process.env.USER || 'owner', at: new Date().toISOString() };
  allows.push(entry);
  fs.mkdirSync(path.dirname(storePath(repoRoot)), { recursive: true });
  fs.writeFileSync(storePath(repoRoot), `${JSON.stringify({ allows }, null, 2)}\n`, 'utf8');
  try {
    require('./override-audit').recordOverride({ gateId: 'secret-exfiltration', source: 'admin-override', actor: entry.by, reason: why, evidence: `secret-path allow: ${rel} (${entry.fingerprints.length} line(s))`, pathGlobs: [rel] });
  } catch { /* the allow still stands; the audit log is best effort */ }
  return { ok: true, kind: 'secret-path', entry, repoRoot };
}

module.exports = { allowSecretPath, isAllowed, readAllows, repoRootFor, fingerprint, storePath };
