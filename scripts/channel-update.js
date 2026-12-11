'use strict';

// Second source for the silent runtime update: the `channel-github` GitHub release that
// .github/workflows/publish-github-tarball.yml fills (docs/designs/2026-12-10-github-tarball-channel.md).
// scripts/runtime-auto-update.js asks it only when npm's `latest` is not ahead of the runtime, so a stuck npm
// publisher cannot freeze installs on an old build. Same cooldown, self-test and rollback as the npm path.
//
// Trust, stated plainly: this tarball has no npm provenance. What backs it is TLS to github.com, the
// release the main-only workflow wrote, and a SHA-256 that must agree in two files. That is an integrity
// check, not a second signature. Opt out with THUMBGATE_UPDATE_CHANNEL=0 (the auto-update opt-outs apply too).

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_BASE = 'https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github';
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_BYTES = 80 * 1024 * 1024;
const TIMEOUT_MS = 20 * 1000;

function channelDisabled(env = process.env) {
  return env.THUMBGATE_UPDATE_CHANNEL === '0';
}

function baseUrl(env = process.env) {
  const base = env.THUMBGATE_CHANNEL_BASE_URL || DEFAULT_BASE;
  return /^https:\/\//.test(base) ? base.replace(/\/+$/, '') : DEFAULT_BASE;
}

/** GET with redirects (GitHub serves release assets through one), https only, size capped. Resolves a Buffer. */
function getBuffer(url, { get = https.get, hops = 4 } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('https-only'));
    const req = get(url, { timeout: TIMEOUT_MS }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops > 0) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, url).toString(); } catch { return reject(new Error('bad-redirect')); }
        return getBuffer(next, { get, hops: hops - 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`http-${res.statusCode}`)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new Error('too-large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * The newest channel version and its SHA-256. `latest.txt` ("X.Y.Z <sha>") and `thumbgate-X.Y.Z.tgz.sha256`
 * must agree, or nothing is offered. Resolves null on any problem.
 * @returns {Promise<{ version: string, sha256: string }|null>}
 */
async function channelLatest({ env = process.env, fetchBuffer = getBuffer } = {}) {
  if (channelDisabled(env)) return null;
  try {
    const base = baseUrl(env);
    const [version, sha] = (await fetchBuffer(`${base}/latest.txt`)).toString('utf8').trim().split(/\s+/);
    if (!VERSION_RE.test(version || '') || !SHA_RE.test(sha || '')) return null;
    const second = (await fetchBuffer(`${base}/thumbgate-${version}.tgz.sha256`)).toString('utf8').trim().split(/\s+/)[0];
    return second === sha ? { version, sha256: sha } : null;
  } catch {
    return null;
  }
}

/** The SHA-256 published for one version (the `.sha256` file), or null. */
async function channelSha(version, { env = process.env, fetchBuffer = getBuffer } = {}) {
  if (channelDisabled(env) || !VERSION_RE.test(String(version))) return null;
  try {
    const sha = (await fetchBuffer(`${baseUrl(env)}/thumbgate-${version}.tgz.sha256`)).toString('utf8').trim().split(/\s+/)[0];
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Download thumbgate-<version>.tgz, check it against `sha256`, and return the local path (inside `dir`).
 * Throws when the bytes do not match, so nothing unchecked is ever installed.
 */
async function downloadVerified(dir, version, sha256, { env = process.env, fetchBuffer = getBuffer } = {}) {
  if (!VERSION_RE.test(version) || !SHA_RE.test(sha256)) throw new Error('bad-channel-args');
  const bytes = await fetchBuffer(`${baseUrl(env)}/thumbgate-${version}.tgz`);
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw new Error('sha256-mismatch');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `thumbgate-${version}.tgz`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return file;
}

module.exports = { channelDisabled, channelLatest, channelSha, downloadVerified, getBuffer, DEFAULT_BASE };
