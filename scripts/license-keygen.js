#!/usr/bin/env node
'use strict';

/**
 * One-time Ed25519 key pair for signed Pro license tokens.
 *
 * Run by the owner on their own machine, never by an agent or in CI. The private key goes to a
 * 0600 file outside any git checkout and is never printed. Only the key id and the public key
 * are printed, so they can be pasted into config/entitlement-public-keys.json.
 *
 *   node scripts/license-keygen.js [--out-dir <dir>]
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Resolve symlinks in the nearest existing ancestor, then re-append the not-yet-created suffix. */
function canonicalize(dir) {
  const suffix = [];
  let current = path.resolve(dir);
  while (!fs.existsSync(current)) {
    suffix.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...suffix);
}

function insideGitCheckout(dir) {
  let current = canonicalize(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function generate({ outDir = path.join(os.homedir(), '.thumbgate-private') } = {}) {
  const dir = canonicalize(outDir);
  if (insideGitCheckout(dir)) throw new Error(`Refusing to write a private key inside a git checkout: ${dir}`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const kid = `tgk_${crypto.createHash('sha256').update(der).digest('hex').slice(0, 12)}`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, `entitlement-${kid}.pem`);
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  return { kid, keyPath, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

if (require.main === module) {
  const flag = process.argv.indexOf('--out-dir');
  const result = generate(flag === -1 ? {} : { outDir: process.argv[flag + 1] });
  console.log(`kid: ${result.kid}`);
  console.log(`private key saved (not shown): ${result.keyPath}`);
  console.log(`public key:\n${result.publicPem}`);
}

module.exports = { generate };
