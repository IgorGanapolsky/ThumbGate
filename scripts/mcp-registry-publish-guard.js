#!/usr/bin/env node
'use strict';

/**
 * mcp-registry-publish-guard.js
 *
 * Readiness, SemVer 2.0.0 comparison, normalized manifest parity, and
 * post-publish read-back checks for .github/workflows/mcp-registry-publish.yml.
 * Node builtins only.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const OFFICIAL_META_KEY = 'io.modelcontextprotocol.registry/official';
const EXPECTED_SERVER_NAME = 'io.github.IgorGanapolsky/thumbgate';
const HOSTED_REMOTE_URL = 'https://thumbgate.ai/mcp';
const HEALTH_URL = 'https://thumbgate.ai/health';
const STRICT_XYZ_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw || ''));
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) throw new Error(`Invalid SemVer: ${aRaw} vs ${bRaw}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] > b[k] ? 1 : -1;
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const ai = ap[i];
    const bi = bp[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

function sortDeep(val) {
  if (Array.isArray(val)) return val.map(sortDeep);
  if (!val || typeof val !== 'object') return val;
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (k === '_meta' || k === '$schema') continue;
    if (val[k] !== undefined) out[k] = sortDeep(val[k]);
  }
  return out;
}

function normalizeManifest(doc) {
  const src = doc && typeof doc === 'object' ? doc : {};
  const remotes = Array.isArray(src.remotes)
    ? src.remotes.map((r) => {
      const norm = sortDeep(r);
      if (norm && typeof norm === 'object' && (norm.headers == null || (Array.isArray(norm.headers) && norm.headers.length === 0))) delete norm.headers;
      return norm;
    })
    : [];
  const packages = Array.isArray(src.packages) ? src.packages.map(sortDeep) : [];
  const base = {
    name: src.name || '',
    version: src.version || '',
    title: src.title || '',
    description: src.description || '',
    websiteUrl: src.websiteUrl || '',
    repository: src.repository || null,
    remotes,
    packages,
  };
  for (const k of Object.keys(src)) {
    if (k === '_meta' || k === '$schema' || k in base) continue;
    const v = src[k];
    if (v == null || (Array.isArray(v) && v.length === 0)) continue;
    base[k] = sortDeep(v);
  }
  return sortDeep(base);
}

function manifestsMatch(listed, expected) {
  return JSON.stringify(normalizeManifest(listed)) === JSON.stringify(normalizeManifest(expected));
}

function parseJsonOrSse(text, contentType = '') {
  const body = String(text || '');
  if (String(contentType || '').toLowerCase().includes('text/event-stream')) {
    const events = body.split(/\r?\n\r?\n/);
    let fallback = null;
    for (const ev of events) {
      const dataLines = ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart());
      const payload = dataLines.join('\n').trim();
      if (!payload) continue;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { continue; }
      if (parsed && typeof parsed === 'object') {
        if ('result' in parsed || 'error' in parsed || parsed.id === 1) return parsed;
        if (!fallback && !(typeof parsed.method === 'string' && parsed.method.startsWith('notifications/'))) fallback = parsed;
      } else if (fallback === null) {
        fallback = parsed;
      }
    }
    if (fallback !== null) return fallback;
    throw new Error('SSE response contained no JSON data payload');
  }
  return JSON.parse(body);
}

function extractOfficialMeta(record) {
  return record && record._meta && typeof record._meta === 'object'
    ? (record._meta[OFFICIAL_META_KEY] || {})
    : {};
}

function shaMatches(a, b) {
  const sa = String(a || '').trim().toLowerCase();
  const sb = String(b || '').trim().toLowerCase();
  return Boolean(HEX_SHA_RE.test(sa) && HEX_SHA_RE.test(sb) && (sa.startsWith(sb) || sb.startsWith(sa)));
}

function evaluateReady({ server, pkg, release, health, init, headSha, exactRes, latestRes, isAncestorOfHead, serverJsonMatchesCommit }) {
  const fail = (reason) => ({ ok: false, skip: false, reason });
  const version = server && server.version;
  const name = server && server.name;
  if (name !== EXPECTED_SERVER_NAME) return fail(`server.json name must be ${EXPECTED_SERVER_NAME}`);
  if (!STRICT_XYZ_RE.test(version || '')) return fail('server.json version is not strict SemVer x.y.z');
  if (!pkg || pkg.version !== version) return fail(`package.json version ${pkg?.version} does not match server.json ${version}`);
  if (server.packages !== undefined) return fail('server.json must omit packages for remote-only publish');
  if (!Array.isArray(server.remotes) || server.remotes.length !== 1) return fail('server.json must declare exactly one remote');
  const remote = server.remotes[0];
  if (!remote || remote.type !== 'streamable-http' || remote.url !== HOSTED_REMOTE_URL) {
    return fail(`server.json remote must be streamable-http ${HOSTED_REMOTE_URL}`);
  }
  if (!release || release.tagName !== `v${version}` || release.isDraft || release.isPrerelease) {
    return fail(`GitHub release v${version} is missing, draft, or a prerelease`);
  }
  if (!health || health.version !== version) {
    return fail(`hosted health version ${health?.version} does not match server.json ${version}`);
  }
  const head = String(headSha || '').trim();
  if (!HEX_SHA_RE.test(head)) return fail(`invalid HEAD commit SHA: ${head || '<empty>'}`);
  const buildSha = String(health.buildSha || '').trim();
  if (!HEX_SHA_RE.test(buildSha)) return fail(`hosted /health reported invalid buildSha: ${buildSha || '<empty>'}`);
  const exactSha = shaMatches(head, buildSha);
  const ancestorOk = !exactSha && typeof isAncestorOfHead === 'function' && isAncestorOfHead(buildSha)
    && typeof serverJsonMatchesCommit === 'function' && serverJsonMatchesCommit(buildSha);
  if (!exactSha && !ancestorOk) {
    return fail(`hosted buildSha ${buildSha} does not match HEAD ${head} (or server.json changed after deploy)`);
  }
  const info = init && init.result && init.result.serverInfo;
  if (!info || info.name !== 'thumbgate' || info.version !== version) {
    return fail(`hosted initialize identity does not match thumbgate ${version}`);
  }
  if (!exactRes) return fail('exact-version registry lookup missing');
  if (exactRes.status === 200) {
    const rec = exactRes.body || {};
    const listed = rec.server;
    const meta = extractOfficialMeta(rec);
    if (!listed || listed.name !== name || listed.version !== version) {
      return fail('exact-version registry record had mismatched name or version');
    }
    if (meta.status !== 'active') {
      return fail(`registry already lists ${version} with status=${meta.status || 'missing'}, expected active; holding for version increment`);
    }
    if (manifestsMatch(listed, server)) {
      return { ok: true, skip: true, reason: `registry already lists active ${version} with matching manifest` };
    }
    return fail(`registry already lists ${version} with a different manifest; holding for a version increment`);
  }
  if (exactRes.status !== 404) {
    return fail(`exact-version registry lookup failed: HTTP ${exactRes.status}`);
  }
  if (!latestRes || latestRes.status !== 200) {
    return fail(`registry latest lookup failed: HTTP ${latestRes?.status}`);
  }
  const latestListed = latestRes.body && latestRes.body.server;
  if (!latestListed || latestListed.name !== name || !parseSemver(latestListed.version)) {
    return fail('registry latest lookup missing exact server name or valid SemVer version');
  }
  const cmp = compareSemver(version, latestListed.version);
  if (cmp < 0) return { ok: true, skip: true, reason: `registry latest ${latestListed.version} is newer than ${version}` };
  if (cmp === 0) return fail(`registry latest equals ${version} despite 404 on exact-version endpoint`);
  return { ok: true, skip: false, reason: `ready to publish ${name}@${version} (latest=${latestListed.version})` };
}

function verifyReadback({ server, exactBody, latestBody }) {
  for (const [label, rec] of [['exact', exactBody], ['latest', latestBody]]) {
    const listed = rec && rec.server;
    if (!listed || listed.name !== server.name || listed.version !== server.version) {
      return { ok: false, reason: `read-back ${label} identity mismatch: ${listed?.name} ${listed?.version}` };
    }
    if (!manifestsMatch(listed, server)) {
      return { ok: false, reason: `read-back ${label} manifest mismatch for ${server.name}@${server.version}` };
    }
    const meta = extractOfficialMeta(rec);
    if (meta.status !== 'active') {
      return { ok: false, reason: `read-back ${label} status is ${meta.status || 'missing'}, expected active` };
    }
    if (meta.isLatest !== true) {
      return { ok: false, reason: `read-back ${label} isLatest is ${meta.isLatest}, expected true` };
    }
  }
  return { ok: true, reason: `registry read-back verified active+latest for ${server.name}@${server.version}` };
}

async function fetchWithRetry(url, init = {}, { retries = 3, delayMs = 5000, timeoutMs = 15000, acceptStatuses = [200] } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      if (acceptStatuses.includes(res.status) || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
      }
      lastErr = new Error(`${url} returned HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw lastErr || new Error(`fetch failed for ${url}`);
}

async function runReadyCli() {
  const server = JSON.parse(fs.readFileSync('server.json', 'utf8'));
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let release = null;
  try {
    release = JSON.parse(execFileSync('gh', ['release', 'view', `v${server.version}`, '--json', 'tagName,isDraft,isPrerelease'], { encoding: 'utf8' }));
  } catch { release = null; }
  const healthRaw = await fetchWithRetry(HEALTH_URL, {}, { retries: 3, delayMs: 10000 });
  const health = healthRaw.status === 200 ? parseJsonOrSse(healthRaw.text, healthRaw.contentType) : null;
  const initRaw = await fetchWithRetry(HOSTED_REMOTE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'thumbgate-mcp-registry', version: '0' } },
    }),
  }, { retries: 3, delayMs: 10000 });
  const init = initRaw.status === 200 ? parseJsonOrSse(initRaw.text, initRaw.contentType) : null;
  const encName = encodeURIComponent(server.name || '');
  const encVer = encodeURIComponent(server.version || '');
  const exactRaw = await fetchWithRetry(`${REGISTRY_BASE}/${encName}/versions/${encVer}`, {}, { retries: 3, delayMs: 5000, acceptStatuses: [200, 404] });
  const latestRaw = exactRaw.status === 404
    ? await fetchWithRetry(`${REGISTRY_BASE}/${encName}/versions/latest`, {}, { retries: 3, delayMs: 5000, acceptStatuses: [200, 404] })
    : null;
  const res = evaluateReady({
    server, pkg, release, health, init, headSha,
    exactRes: { status: exactRaw.status, body: exactRaw.status === 200 ? JSON.parse(exactRaw.text) : null },
    latestRes: latestRaw ? { status: latestRaw.status, body: latestRaw.status === 200 ? JSON.parse(latestRaw.text) : null } : null,
    isAncestorOfHead: (sha) => {
      if (!HEX_SHA_RE.test(sha) || !HEX_SHA_RE.test(headSha)) return false;
      try { execFileSync('git', ['merge-base', '--is-ancestor', sha, headSha], { stdio: 'ignore' }); return true; } catch { return false; }
    },
    serverJsonMatchesCommit: (sha) => {
      if (!HEX_SHA_RE.test(sha)) return false;
      try {
        const prev = JSON.parse(execFileSync('git', ['show', `${sha}:server.json`], { encoding: 'utf8' }));
        return manifestsMatch(prev, server);
      } catch { return false; }
    },
  });
  console.log(res.reason);
  if (!res.ok) process.exit(1);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `skip=${res.skip ? 'true' : 'false'}\nsha=${headSha}\n`);
  }
}

async function runReadbackCli() {
  const server = JSON.parse(fs.readFileSync('server.json', 'utf8'));
  const encName = encodeURIComponent(server.name);
  const encVer = encodeURIComponent(server.version);
  let last = { ok: false, reason: 'no attempts' };
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const exactRaw = await fetchWithRetry(`${REGISTRY_BASE}/${encName}/versions/${encVer}`, {}, { retries: 1, timeoutMs: 15000, acceptStatuses: [200] });
      const latestRaw = await fetchWithRetry(`${REGISTRY_BASE}/${encName}/versions/latest`, {}, { retries: 1, timeoutMs: 15000, acceptStatuses: [200] });
      if (exactRaw.status === 200 && latestRaw.status === 200) {
        last = verifyReadback({ server, exactBody: JSON.parse(exactRaw.text), latestBody: JSON.parse(latestRaw.text) });
        if (last.ok) { console.log(last.reason); return; }
      } else {
        last = { ok: false, reason: `HTTP exact=${exactRaw.status} latest=${latestRaw.status}` };
      }
    } catch (err) {
      last = { ok: false, reason: err.message };
    }
    if (attempt < 6) await new Promise((r) => setTimeout(r, 10000));
  }
  console.error(last.reason);
  process.exit(1);
}

if (require.main === module) {
  const cmd = process.argv[2];
  const fn = cmd === 'ready' ? runReadyCli : (cmd === 'readback' ? runReadbackCli : null);
  if (!fn) { console.error('Usage: node scripts/mcp-registry-publish-guard.js <ready|readback>'); process.exit(2); }
  fn().catch((err) => { console.error(err && err.message ? err.message : err); process.exit(1); });
}

module.exports = { parseSemver, compareSemver, normalizeManifest, manifestsMatch, parseJsonOrSse, evaluateReady, verifyReadback };
