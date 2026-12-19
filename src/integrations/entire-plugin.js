'use strict';

/**
 * ThumbGate Self-Serve Plugin for Entire (https://entire.com).
 * Implements Ed25519 Plugin JWT + JWKS, install receipt verification, EdDSA webhook verification
 * with raw-body SHA-256 and jti replay protection, Entire checkpoint/transcript inspection,
 * ThumbGate policy/secret evaluation, and Check Suite + Trail Review Findings reporting.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const securityBaseline = require('../../scripts/security-baseline');
const gatesEngine = require('../../scripts/gates-engine');
const { redactSecrets, containsSecret } = require('../../scripts/secret-redaction');

const DEFAULT_SLUG = 'thumbgate-ai';
const DEFAULT_ORIGIN = 'https://thumbgate.ai';
const DEFAULT_DETAILS_URL = 'https://thumbgate.ai/entire';
const SUITE_KEY = 'thumbgate';
const STATE_COOKIE_NAME = 'tg_entire_state';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REPLAY_ENTRIES = 2000;
const MAX_CHECKPOINTS_PER_COMMIT = 5;
const ZERO_SHA_RE = /^0+$/;
const TRUSTED_CORE_RE = /^https:\/\/[a-z0-9-]+\.auth\.entire\.(io|com)$/;
const TRUSTED_DELIVERY_ISSUERS = new Set([
  'https://us-east-2.entire-ci-webhooks.entire.io',
  'https://eu-central-1.entire-ci-webhooks.entire.io',
  'https://eu-west-2.entire-ci-webhooks.entire.io',
  'https://ap-south-1.entire-ci-webhooks.entire.io',
  'https://ap-southeast-1.entire-ci-webhooks.entire.io',
  'https://ap-southeast-2.entire-ci-webhooks.entire.io',
  'https://sa-east-1.entire-ci-webhooks.entire.io',
]);
const DECISION_SEVERITY = { deny: 'high', ask: 'medium', warn: 'low' };

const sha256B64u = (buf) => crypto.createHash('sha256').update(buf).digest('base64url');
const constantTimeEqual = (a, b) => {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ab.length > 0 && ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};
const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const isSafeHttpsUrl = (raw) => { try { return new URL(String(raw || '')).protocol === 'https:'; } catch { return false; } };
const isTrustedCoreOrigin = (origin, extra) => typeof origin === 'string' && (Boolean(extra && extra.has(origin)) || TRUSTED_CORE_RE.test(origin));
const audienceMatches = (aud, expected) => (typeof aud === 'string' ? aud === expected : Array.isArray(aud) && aud.includes(expected));

function generateKeyPair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyId = kid || crypto.createHash('sha256').update(publicKeyPem).digest('base64url').slice(0, 16);
  return { kid: keyId, publicKeyPem, privateKeyPem, jwk: { ...publicKey.export({ format: 'jwk' }), kid: keyId, alg: 'EdDSA', use: 'sig' } };
}

function loadPrivateKeyFromEnv(config = {}) {
  if (config.privateKeyPem) return String(config.privateKeyPem);
  if (process.env.ENTIRE_PLUGIN_PRIVATE_KEY_B64) return Buffer.from(process.env.ENTIRE_PLUGIN_PRIVATE_KEY_B64.trim(), 'base64').toString('utf8');
  if (process.env.ENTIRE_PLUGIN_PRIVATE_KEY) return process.env.ENTIRE_PLUGIN_PRIVATE_KEY.replace(/\\n/g, '\n');
  if (process.env.ENTIRE_PLUGIN_PRIVATE_KEY_PATH && fs.existsSync(process.env.ENTIRE_PLUGIN_PRIVATE_KEY_PATH)) {
    return fs.readFileSync(process.env.ENTIRE_PLUGIN_PRIVATE_KEY_PATH, 'utf8');
  }
  return null;
}

function derivePublicJwk(privateKeyPem, explicitKid) {
  if (!privateKeyPem) return null;
  const pubKey = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem));
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = explicitKid || crypto.createHash('sha256').update(publicKeyPem).digest('base64url').slice(0, 16);
  return { kid, publicKeyPem, jwk: { ...pubKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' } };
}

function signEdDsaJwt(header, payload, privateKeyPem) {
  const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', ...header }), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const input = `${h}.${p}`;
  const sig = crypto.sign(null, Buffer.from(input, 'utf8'), crypto.createPrivateKey(privateKeyPem));
  return `${input}.${sig.toString('base64url')}`;
}

function signPluginJwt({ slug, installationId, coreUrl, privateKeyPem, kid, nowSec }) {
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  const iat = now - 30;
  return signEdDsaJwt(kid ? { kid } : {}, {
    iss: `urn:entire:plugin:${slug}`,
    aud: `${new URL(coreUrl).origin}/api/authz/sts`,
    plugin_id: slug,
    installation_id: installationId,
    iat,
    exp: iat + 270,
  }, privateKeyPem);
}

function parseJwt(token) {
  if (typeof token !== 'string') throw new Error('JWT must be a string');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed compact JWT');
  return {
    header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
    signature: Buffer.from(parts[2], 'base64url'),
    signingInput: `${parts[0]}.${parts[1]}`,
  };
}

function createJwksFetcher(fetchImpl = globalThis.fetch) {
  const cache = new Map();
  return async function getKey(jwksUrl, kid) {
    if (!kid) throw new Error('JWT header missing kid');
    const cached = cache.get(jwksUrl);
    if (cached && cached.keys.has(kid) && Date.now() - cached.fetchedAt < 300_000) return cached.keys.get(kid);
    let body;
    try {
      const res = await fetchImpl(jwksUrl, { headers: { accept: 'application/json' } });
      if (!res.ok) throw Object.assign(new Error(`JWKS fetch failed (${res.status})`), { isJwksUnavailable: true });
      body = await res.json();
    } catch (err) {
      err.isJwksUnavailable = true;
      throw err;
    }
    const keys = new Map();
    for (const jwk of body?.keys || []) {
      if (jwk && jwk.kid) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    }
    cache.set(jwksUrl, { keys, fetchedAt: Date.now() });
    const key = keys.get(kid);
    if (!key) throw new Error(`Unknown JWKS kid: ${kid}`);
    return key;
  };
}

async function verifyInstallReceipt({ receiptToken, expectedState, slug, seenJtis, getKey, allowedCores, nowSec }) {
  const parsed = parseJwt(receiptToken);
  if (parsed.header.alg !== 'EdDSA' || parsed.header.typ !== 'entire-install-receipt+jwt') throw new Error('Invalid install receipt header');
  const { iss, aud, plugin_id: pluginId, state, jti, exp, iat } = parsed.payload;
  if (!isTrustedCoreOrigin(iss, allowedCores)) throw new Error('Untrusted receipt issuer');
  const pubKey = await getKey(`${iss}/.well-known/jwks.json`, parsed.header.kid);
  if (!crypto.verify(null, Buffer.from(parsed.signingInput, 'utf8'), pubKey, parsed.signature)) throw new Error('Invalid receipt EdDSA signature');
  if (!audienceMatches(aud, `urn:entire:plugin:${slug}`) || pluginId !== slug) throw new Error('Receipt audience or plugin_id mismatch');
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof exp !== 'number' || now > exp + 60) throw new Error('Install receipt expired');
  if (typeof iat === 'number' && iat > now + 60) throw new Error('Install receipt issued in future');
  if (!constantTimeEqual(state, expectedState)) throw new Error('Receipt state mismatch');
  if (!jti || (seenJtis && seenJtis.has(jti))) throw new Error('Replayed or missing receipt jti');
  if (seenJtis) seenJtis.add(jti);
  return parsed.payload;
}

async function verifyWebhookDelivery({ authHeader, rawBody, slug, seenJtis, getKey, trustedIssuers = TRUSTED_DELIVERY_ISSUERS, nowSec }) {
  const m = typeof authHeader === 'string' && authHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!m) throw new Error('Missing Bearer delivery JWT');
  const parsed = parseJwt(m[1]);
  if (parsed.header.alg !== 'EdDSA') throw new Error('Delivery JWT alg must be EdDSA');
  const { iss, aud, exp, iat, jti, body_sha256: bodySha256 } = parsed.payload;
  if (!trustedIssuers.has(iss)) throw new Error('Untrusted webhook delivery issuer');
  const pubKey = await getKey(`${iss}/.well-known/jwks.json`, parsed.header.kid);
  if (!crypto.verify(null, Buffer.from(parsed.signingInput, 'utf8'), pubKey, parsed.signature)) throw new Error('Invalid webhook EdDSA signature');
  if (!audienceMatches(aud, slug)) throw new Error('Delivery JWT audience mismatch');
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof exp !== 'number' || now > exp + 60) throw new Error('Delivery JWT expired');
  if (typeof iat === 'number' && iat > now + 60) throw new Error('Delivery JWT iat in future');
  if (!bodySha256 || !constantTimeEqual(bodySha256, sha256B64u(rawBody))) throw new Error('Delivery body_sha256 mismatch');
  if (!jti || (seenJtis && seenJtis.has(jti))) throw new Error('Replayed or missing delivery jti');
  if (seenJtis) seenJtis.add(jti);
  return parsed.payload;
}

function extractCommandsFromTranscript(node, out = [], depth = 0) {
  if (!node || depth > 25 || out.length >= 200) return out;
  if (Array.isArray(node)) { for (const item of node) extractCommandsFromTranscript(item, out, depth + 1); return out; }
  if (typeof node !== 'object') return out;
  const toolName = String(node.name || node.tool_name || node.toolName || node.type || '').toLowerCase();
  const input = node.input || node.arguments || node.tool_input || node.params;
  if (input && typeof input === 'object') {
    const cmd = input.command || input.cmd || input.script || input.CommandLine;
    if (typeof cmd === 'string' && cmd.trim()) out.push({ command: cmd.trim(), source: toolName || 'agent-tool' });
  } else if (typeof input === 'string' && /bash|shell|exec|terminal|command/.test(toolName)) {
    try {
      const p = JSON.parse(input);
      const cmd = p?.command || p?.cmd || p?.CommandLine;
      if (typeof cmd === 'string' && cmd.trim()) out.push({ command: cmd.trim(), source: toolName });
    } catch { /* ignore non-JSON tool input */ }
  }
  for (const k of ['sessions', 'messages', 'nodes', 'children', 'content', 'parts', 'tool_calls', 'toolCalls', 'turns', 'events', 'steps']) {
    if (node[k]) extractCommandsFromTranscript(node[k], out, depth + 1);
  }
  return out;
}

function evaluateCommandItem(item) {
  const command = typeof item === 'string' ? item : String(item?.command || '');
  if (!command.trim()) return [];
  const findings = [];
  const seen = new Set();
  const push = (gate, decision, message) => {
    const key = `${gate}:${decision}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      gate, decision, severity: DECISION_SEVERITY[decision] || 'medium',
      message, command: redactSecrets(command).slice(0, 240),
      filePath: item?.filePath || null, line: typeof item?.line === 'number' ? item.line : null,
    });
  };
  const baseline = securityBaseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } });
  for (const f of baseline.findings || []) {
    if (f && f.decision !== 'allow') push(f.gate || 'security-baseline', f.decision, f.message || 'Flagged by ThumbGate security baseline.');
  }
  try {
    const raw = gatesEngine.run({ tool_name: 'Bash', tool_input: { command } });
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const hook = parsed?.hookSpecificOutput || parsed;
    const decision = String(hook?.permissionDecision || '').toLowerCase();
    if (decision === 'deny' || decision === 'ask') {
      const reason = String(hook?.permissionDecisionReason || '');
      const m = reason.match(/\[GATE:([^\]]+)\]/);
      push(m ? m[1] : 'gates-engine', decision, reason.split('\n')[0].replace(/^\[GATE:[^\]]+\]\s*/, '').slice(0, 400));
    }
  } catch { /* baseline result remains authoritative */ }
  return findings;
}

function evaluateChange({ commands = [], commitMessage = '', checkpointsScanned = 0, branch = 'main', headSha = '', detailsUrl = DEFAULT_DETAILS_URL, now = new Date() }) {
  const allFindings = [];
  for (const item of commands) allFindings.push(...evaluateCommandItem(item));
  if (commitMessage && (containsSecret(commitMessage) || (securityBaseline.findSecrets(commitMessage) || []).length > 0)) {
    allFindings.push({
      gate: 'commit-message-secret', decision: 'deny', severity: 'high',
      message: 'Potential secret or credential detected in commit message.',
      command: redactSecrets(commitMessage).slice(0, 240), filePath: null, line: null,
    });
  }
  const hasDeny = allFindings.some((f) => f.decision === 'deny');
  const hasAsk = allFindings.some((f) => f.decision === 'ask');
  const conclusion = hasDeny ? 'failure' : (hasAsk ? 'action_required' : 'success');
  const timestamp = new Date(now).toISOString();
  const scanId = `tg-${(headSha || 'local').slice(0, 12)}-${crypto.randomBytes(4).toString('hex')}`;
  const policySummary = allFindings.length === 0
    ? `Scanned ${checkpointsScanned} Entire checkpoint(s) and ${commands.length} agent command(s) — 0 policy violations. Block before execution locally with \`npx thumbgate init\` (${detailsUrl}).`
    : `ThumbGate flagged ${allFindings.length} finding(s) across ${commands.length} agent command(s) (${hasDeny ? 'blocking' : 'review needed'}). Enforce locally: \`npx thumbgate init\` (${detailsUrl}).`;
  const secretFindings = allFindings.filter((f) => /secret|credential|exfil/i.test(`${f.gate} ${f.message}`));
  const checkSuite = {
    key: SUITE_KEY, name: 'ThumbGate Pre-Action Firewall', external_id: scanId, details_url: detailsUrl,
    status: 'completed', conclusion, external_updated_at: timestamp, completed_at: timestamp,
  };
  const checkRuns = [
    {
      key: 'policy-gates', name: 'ThumbGate Policy Gates', external_id: `${scanId}/policy-gates`, details_url: detailsUrl,
      status: 'completed', conclusion, external_updated_at: timestamp, completed_at: timestamp,
      output: { title: allFindings.length === 0 ? 'No policy violations found' : `${allFindings.length} ThumbGate policy finding(s)`, summary: redactSecrets(policySummary) },
    },
    {
      key: 'secret-scan', name: 'ThumbGate Secret Scan', external_id: `${scanId}/secret-scan`, details_url: detailsUrl,
      status: 'completed', conclusion: secretFindings.length > 0 ? 'failure' : 'success', external_updated_at: timestamp, completed_at: timestamp,
      output: {
        title: secretFindings.length === 0 ? 'No leaked secrets detected' : `${secretFindings.length} secret finding(s) detected`,
        summary: secretFindings.length === 0
          ? `Commit metadata and ${commands.length} checkpoint command(s) passed ThumbGate secret detection (${detailsUrl}).`
          : `Secret material detected and redacted. Rotate exposed credentials immediately (${detailsUrl}).`,
      },
    },
  ];
  const comments = allFindings.slice(0, 100).map((f, idx) => ({
    client_id: `thumbgate:${f.gate}:${f.filePath || 'change'}:${f.line || idx}`.slice(0, 255),
    body: redactSecrets(`**ThumbGate [${f.gate}] (${f.decision})**: ${f.message}\n\nCommand: \`${f.command}\`\n\nEnforce locally before execution: \`npx thumbgate init\` — ${detailsUrl}`),
    severity: f.severity,
    confidence: f.decision === 'deny' ? 0.95 : 0.8,
    location: f.filePath && f.line >= 1
      ? { granularity: 'line', file_path: f.filePath, start_line: f.line, selected_text: f.command }
      : (f.filePath ? { granularity: 'file', file_path: f.filePath } : { granularity: 'whole_change' }),
  }));
  return { branch, headSha, scanId, conclusion, findings: allFindings, checkSuite, checkRuns, trailReview: { summary: redactSecrets(policySummary), comments, conclusion: 'success' } };
}

class EntirePluginClient {
  constructor({ slug, privateKeyPem, kid, fetchImpl = globalThis.fetch }) {
    this.slug = slug; this.privateKeyPem = privateKeyPem; this.kid = kid; this.fetch = fetchImpl; this.tokenCache = new Map();
  }
  clearInstallationTokens(installationId) {
    for (const key of this.tokenCache.keys()) if (key.startsWith(`${installationId}:`)) this.tokenCache.delete(key);
  }
  async requestJson(url, { method = 'GET', token, body, headers = {} }) {
    const res = await this.fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) throw Object.assign(new Error(`Entire API ${method} ${url} failed: HTTP ${res.status}`), { status: res.status, code: json?.code || null });
    return json;
  }
  pluginJwt(coreUrl, installationId) {
    return signPluginJwt({ slug: this.slug, installationId, coreUrl, privateKeyPem: this.privateKeyPem, kid: this.kid });
  }
  async listInstallationRepositories({ coreUrl, installationId, cursor }) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const url = `${new URL(coreUrl).origin}/api/v1/plugins/${encodeURIComponent(this.slug)}/installations/${encodeURIComponent(installationId)}/repositories${qs}`;
    return this.requestJson(url, { token: this.pluginJwt(coreUrl, installationId) });
  }
  async resolveProcessingPrimaryApiUrl({ coreUrl, installationId, repoId, fallbackApiUrl }) {
    try {
      const data = await this.listInstallationRepositories({ coreUrl, installationId });
      const repo = (data?.repositories || []).find((r) => r.id === repoId);
      const primary = (repo?.placements || []).find((p) => p.role === 'processing_primary' && p.api_base_url);
      if (primary?.api_base_url) return new URL(primary.api_base_url).origin;
    } catch { /* fall back */ }
    return fallbackApiUrl ? new URL(fallbackApiUrl).origin : null;
  }
  async mintInstallationToken({ coreUrl, installationId, repositoryId, permissions }) {
    const key = `${installationId}:${repositoryId || '*'}:${JSON.stringify(permissions)}`;
    const cached = this.tokenCache.get(key);
    if (cached && cached.expiresAtMs - 60_000 > Date.now()) return cached.token;
    const url = `${new URL(coreUrl).origin}/api/v1/plugins/${encodeURIComponent(this.slug)}/installations/${encodeURIComponent(installationId)}/access-tokens`;
    const data = await this.requestJson(url, { method: 'POST', token: this.pluginJwt(coreUrl, installationId), body: repositoryId ? { repository_id: repositoryId, permissions } : { permissions } });
    this.tokenCache.set(key, { token: data.token, expiresAtMs: data?.expires_at ? Date.parse(data.expires_at) : Date.now() + 40 * 60_000 });
    return data.token;
  }
  repoRequest(apiBaseUrl, repoId, suffix, opts) {
    return this.requestJson(`${new URL(apiBaseUrl).origin}/api/v1/repos/${encodeURIComponent(repoId)}${suffix}`, opts);
  }
  getCommit({ apiBaseUrl, repoId, sha, accessToken }) { return this.repoRequest(apiBaseUrl, repoId, `/commits/${encodeURIComponent(sha)}`, { token: accessToken }); }
  getCommitCheckpoints({ apiBaseUrl, repoId, sha, accessToken }) { return this.repoRequest(apiBaseUrl, repoId, `/commits/${encodeURIComponent(sha)}/checkpoints`, { token: accessToken }); }
  getCheckpointTranscript({ apiBaseUrl, repoId, checkpointId, accessToken }) { return this.repoRequest(apiBaseUrl, repoId, `/checkpoints/${encodeURIComponent(checkpointId)}/transcript`, { token: accessToken }); }
  reportCheckRun({ apiBaseUrl, repoId, sha, accessToken, branch, checkSuite, checkRuns = [] }) {
    return this.repoRequest(apiBaseUrl, repoId, `/commits/${encodeURIComponent(sha)}/check-runs`, { method: 'POST', token: accessToken, body: { branch, check_suite: checkSuite, check_runs: checkRuns } });
  }
  startTrailReview({ apiBaseUrl, repoId, trailNumber, headSha, accessToken, idempotencyKey }) {
    return this.repoRequest(apiBaseUrl, repoId, `/trails/${encodeURIComponent(String(trailNumber))}/reviews`, {
      method: 'POST', token: accessToken, headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}, body: { head_sha: headSha },
    });
  }
  publishTrailFindings({ apiBaseUrl, repoId, trailNumber, reviewId, summary, comments = [], conclusion = 'success', accessToken, idempotencyKey }) {
    return this.repoRequest(apiBaseUrl, repoId, `/trails/${encodeURIComponent(String(trailNumber))}/reviews/${encodeURIComponent(reviewId)}/comments`, {
      method: 'POST', token: accessToken, headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}, body: { summary, comments, conclusion },
    });
  }
}

function createBoundedSet(initial = []) {
  const set = new Set(Array.isArray(initial) ? initial.slice(-MAX_REPLAY_ENTRIES) : []);
  return {
    has: (v) => set.has(v),
    add(v) { set.add(v); if (set.size > MAX_REPLAY_ENTRIES) { const first = set.values().next().value; if (first !== undefined) set.delete(first); } },
    toArray: () => Array.from(set),
  };
}

function parseCookies(cookieHeader) {
  const map = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return map;
}

function createEntirePluginApp(config = {}) {
  const slug = config.slug || process.env.ENTIRE_PLUGIN_SLUG || DEFAULT_SLUG;
  const appOrigin = (config.appOrigin || process.env.THUMBGATE_APP_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, '');
  const detailsUrl = config.detailsUrl || `${appOrigin}/entire`;
  const privateKeyPem = loadPrivateKeyFromEnv(config);
  const derived = derivePublicJwk(privateKeyPem, config.kid || process.env.ENTIRE_PLUGIN_KID);
  const kid = derived?.kid || config.kid || process.env.ENTIRE_PLUGIN_KID || null;
  const stateSecret = config.stateSecret || process.env.ENTIRE_PLUGIN_STATE_SECRET
    || (privateKeyPem ? crypto.createHash('sha256').update(privateKeyPem).digest() : crypto.randomBytes(32));
  const installBaseUrl = config.installBaseUrl || process.env.ENTIRE_INSTALL_URL || `https://entire.com/plugins/${slug}/install`;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const getKey = config.getKey || createJwksFetcher(fetchImpl);
  const trustedDeliveryIssuers = config.trustedDeliveryIssuers || TRUSTED_DELIVERY_ISSUERS;
  const allowedCores = config.allowedCores || null;
  const awaitProcessing = Boolean(config.awaitProcessing);
  const stateDir = config.stateDir || (fs.existsSync('/data') ? '/data/entire-plugin' : path.join(process.cwd(), '.thumbgate', 'entire-plugin'));
  const statePath = config.statePath || path.join(stateDir, 'state.json');
  const client = privateKeyPem ? new EntirePluginClient({ slug, privateKeyPem, kid, fetchImpl }) : null;

  const loadState = () => {
    try {
      if (statePath && fs.existsSync(statePath)) {
        const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        return {
          installations: new Map(Object.entries(raw.installations || {})),
          seenReceiptJtis: createBoundedSet(raw.seenReceiptJtis),
          seenDeliveryJtis: createBoundedSet(raw.seenDeliveryJtis),
          handledDeliveries: createBoundedSet(raw.handledDeliveries),
        };
      }
    } catch { /* fresh state */ }
    return { installations: new Map(), seenReceiptJtis: createBoundedSet(), seenDeliveryJtis: createBoundedSet(), handledDeliveries: createBoundedSet() };
  };
  const state = loadState();

  function persistState() {
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        installations: Object.fromEntries(state.installations.entries()),
        seenReceiptJtis: state.seenReceiptJtis.toArray(),
        seenDeliveryJtis: state.seenDeliveryJtis.toArray(),
        handledDeliveries: state.handledDeliveries.toArray(),
      }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, statePath);
    } catch { /* non-fatal on read-only fs */ }
  }

  const signStateCookie = (val) => `${val}.${crypto.createHmac('sha256', stateSecret).update(val).digest('base64url')}`;
  function readVerifiedStateCookie(req) {
    const raw = parseCookies(req.headers.cookie)[STATE_COOKIE_NAME];
    if (!raw || !raw.includes('.')) return null;
    const [val, sig] = raw.split('.');
    return constantTimeEqual(sig, crypto.createHmac('sha256', stateSecret).update(val).digest('base64url')) ? val : null;
  }

  function applyInstallationEvent(installationId, eventType, inst) {
    const existing = state.installations.get(installationId) || { installationId, revision: -1, suspended: false, repositorySelection: 'selected', repositoryIds: [] };
    const rev = typeof inst?.revision === 'number' ? inst.revision : existing.revision + 1;
    if (rev <= existing.revision) return existing;
    if (eventType === 'installation.deleted') {
      state.installations.delete(installationId);
      if (client) client.clearInstallationTokens(installationId);
      persistState();
      return null;
    }
    const updated = { ...existing, revision: rev, updatedAt: new Date().toISOString() };
    if (inst?.project_id) updated.projectId = inst.project_id;
    if (inst?.project) updated.project = inst.project;
    if (inst?.manage_url) updated.manageUrl = inst.manage_url;
    if (eventType === 'installation.created' || eventType === 'installation.updated') {
      updated.repositorySelection = inst?.repository_selection || 'selected';
      if (!inst?.repositories_omitted) updated.repositoryIds = Array.isArray(inst?.repository_ids) ? [...inst.repository_ids] : [];
    } else if (eventType === 'installation.repositories_added') {
      updated.repositoryIds = [...new Set([...updated.repositoryIds, ...(inst?.added_repository_ids || [])])];
    } else if (eventType === 'installation.repositories_removed') {
      const rm = new Set(inst?.removed_repository_ids || []);
      updated.repositoryIds = updated.repositoryIds.filter((id) => !rm.has(id));
    } else if (eventType === 'installation.suspended') {
      updated.suspended = true;
      if (client) client.clearInstallationTokens(installationId);
    } else if (eventType === 'installation.resumed') {
      updated.suspended = false;
    }
    state.installations.set(installationId, updated);
    persistState();
    return updated;
  }

  async function processChangeEvent(delivery) {
    if (!client) return { skipped: 'no-private-key' };
    if (state.installations.get(delivery.installation_id)?.suspended) return { skipped: 'installation-suspended' };
    const type = delivery.event?.type;
    const payload = delivery.event?.payload || {};
    let repoId = null; let branch = 'main'; let headSha = null; let trailNumber = null;
    if (type === 'ref.created' || type === 'ref.updated') {
      if (!String(payload.ref || '').startsWith('refs/heads/') || !payload.after || ZERO_SHA_RE.test(payload.after)) return { skipped: 'non-branch-or-zero-sha' };
      repoId = payload.repository?.id; branch = String(payload.ref).replace(/^refs\/heads\//, ''); headSha = payload.after;
    } else if (type === 'trail.change.opened' || type === 'trail.change.updated' || type === 'trail.change.reopened') {
      const ch = payload.change || {};
      if (ch.state === 'closed' || ch.state === 'merged') return { skipped: 'closed-change' };
      repoId = payload.repository?.id || ch.repository_id; branch = ch.branch || 'main'; headSha = ch.head_sha; trailNumber = ch.number ?? payload.trail?.number ?? null;
    } else {
      return { skipped: 'unhandled-event' };
    }
    if (!repoId || !headSha || !delivery.core_url || !delivery.api_url) return { skipped: 'missing-routing-fields' };

    let apiBaseUrl = delivery.api_url;
    const commands = [];
    let commitMessage = ''; let checkpointsScanned = 0;
    try {
      const readToken = await client.mintInstallationToken({ coreUrl: delivery.core_url, installationId: delivery.installation_id, repositoryId: repoId, permissions: { contents: 'read' } });
      try { const c = await client.getCommit({ apiBaseUrl, repoId, sha: headSha, accessToken: readToken }); commitMessage = String(c?.commit?.message || c?.message || ''); } catch { /* optional */ }
      try {
        const cpData = await client.getCommitCheckpoints({ apiBaseUrl, repoId, sha: headSha, accessToken: readToken });
        for (const cp of (cpData?.checkpoints || []).slice(0, MAX_CHECKPOINTS_PER_COMMIT)) {
          const cpId = cp?.checkpointId || cp?.id || cp?.checkpoint_id;
          if (!cpId) continue;
          try {
            const transcript = await client.getCheckpointTranscript({ apiBaseUrl, repoId, checkpointId: cpId, accessToken: readToken });
            if (transcript?.status !== 'complete') continue;
            checkpointsScanned += 1;
            extractCommandsFromTranscript(transcript, commands);
          } catch { /* no usable command evidence from this checkpoint */ }
        }
      } catch { /* no checkpoints */ }
    } catch { /* contents:read optional */ }

    // Commit metadata or a successful HTTP response is not command evidence.
    if (!commands.length) {
      return { evaluated: false, conclusion: 'neutral', skipped: 'no-command-evidence', checkpointsScanned, commandsScanned: 0 };
    }
    const evaluation = evaluateChange({ commands, commitMessage, checkpointsScanned, branch, headSha, detailsUrl });
    const checkToken = await client.mintInstallationToken({ coreUrl: delivery.core_url, installationId: delivery.installation_id, repositoryId: repoId, permissions: { checks: 'write' } });
    try {
      await client.reportCheckRun({ apiBaseUrl, repoId, sha: headSha, accessToken: checkToken, branch, checkSuite: evaluation.checkSuite, checkRuns: evaluation.checkRuns });
    } catch (err) {
      if (err?.status === 409 && err?.code === 'wrong_cell') {
        apiBaseUrl = await client.resolveProcessingPrimaryApiUrl({ coreUrl: delivery.core_url, installationId: delivery.installation_id, repoId, fallbackApiUrl: apiBaseUrl }) || apiBaseUrl;
        await client.reportCheckRun({ apiBaseUrl, repoId, sha: headSha, accessToken: checkToken, branch, checkSuite: evaluation.checkSuite, checkRuns: evaluation.checkRuns });
      } else { throw err; }
    }

    if (trailNumber !== null) {
      try {
        const findingsToken = await client.mintInstallationToken({ coreUrl: delivery.core_url, installationId: delivery.installation_id, repositoryId: repoId, permissions: { findings: 'write' } });
        const review = await client.startTrailReview({ apiBaseUrl, repoId, trailNumber, headSha, accessToken: findingsToken, idempotencyKey: `${delivery.delivery_id}:review` });
        const reviewId = review?.review_id || review?.id;
        if (reviewId) {
          await client.publishTrailFindings({
            apiBaseUrl, repoId, trailNumber, reviewId, summary: evaluation.trailReview.summary,
            comments: evaluation.trailReview.comments, conclusion: evaluation.trailReview.conclusion,
            accessToken: findingsToken, idempotencyKey: `${delivery.delivery_id}:publish`,
          });
        }
      } catch { /* findings:write optional */ }
    }
    return { evaluated: true, conclusion: evaluation.conclusion, findingCount: evaluation.findings.length, checkpointsScanned, commandsScanned: commands.length };
  }

  function renderCallbackHtml({ ok, title, message, projectLabel, manageUrl }) {
    const safeManage = isSafeHttpsUrl(manageUrl) ? `<a class="btn-secondary" href="${escapeHtml(manageUrl)}" rel="noopener">Manage in Entire</a>` : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} | ThumbGate for Entire</title><style>body{margin:0;font-family:Inter,system-ui,sans-serif;background:#f5f2e9;color:#171d1a;display:grid;place-items:center;min-height:100vh;padding:24px}.card{max-width:560px;background:#fffdf8;border:1px solid #d8d4c8;border-radius:16px;padding:32px}.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;background:${ok ? '#dcfce7' : '#fee2e2'};color:${ok ? '#166534' : '#991b1b'}}h1{margin:14px 0 8px;font-size:26px}p{color:#4b5563;line-height:1.55}pre{background:#171d1a;color:#f5f2e9;padding:12px 14px;border-radius:10px;overflow:auto;font-size:13px}.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:20px}.btn{background:#006e52;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:700}.btn-secondary{border:1px solid #d8d4c8;color:#171d1a;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:600}</style></head><body><main class="card"><span class="badge">${ok ? 'Connected' : 'Install Incomplete'}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${projectLabel ? `<p><strong>Project:</strong> ${escapeHtml(projectLabel)}</p>` : ''}${ok ? '<p>Enforce the same firewall locally before agents execute commands:</p><pre>npx thumbgate init</pre>' : ''}<div class="actions"><a class="btn" href="${escapeHtml(appOrigin)}/entire">ThumbGate for Entire</a>${safeManage}<a class="btn-secondary" href="${escapeHtml(appOrigin)}/pricing">Pro &amp; Team Plans</a></div></main></body></html>`;
  }

  const readRawBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on('data', (c) => { total += c.length; if (total > MAX_BODY_BYTES) { reject(Object.assign(new Error('Payload too large'), { statusCode: 413 })); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  const sendJson = (res, status, data, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(JSON.stringify(data)); };

  async function handleRequest(req, res, parsedUrl) {
    const pathname = parsedUrl.pathname;
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/entire/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
        ok: true, plugin: slug, configured: Boolean(derived), kid, issuer: `urn:entire:plugin:${slug}`,
        permissions: ['contents:read', 'trails:read', 'checks:write', 'findings:write'], events: ['ref', 'trail_change'],
        installUrl: `${appOrigin}/entire/install`, callbackUrl: `${appOrigin}/entire/callback`,
        webhookUrl: `${appOrigin}/entire/webhook`, jwksUrl: `${appOrigin}/entire/.well-known/jwks.json`, docsUrl: `${appOrigin}/entire`,
      }));
      return true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/entire/.well-known/jwks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ keys: derived ? [derived.jwk] : [] }));
      return true;
    }
    if (req.method === 'GET' && pathname === '/entire/install') {
      const stateVal = crypto.randomBytes(24).toString('base64url');
      const target = `${installBaseUrl}?redirect_uri=${encodeURIComponent(`${appOrigin}/entire/callback`)}&state=${encodeURIComponent(stateVal)}`;
      res.writeHead(302, {
        Location: target, 'Cache-Control': 'no-store',
        'Set-Cookie': `${STATE_COOKIE_NAME}=${encodeURIComponent(signStateCookie(stateVal))}; Path=/entire; HttpOnly; SameSite=Lax; Max-Age=600${appOrigin.startsWith('https://') ? '; Secure' : ''}`,
      });
      res.end();
      return true;
    }
    if (req.method === 'GET' && pathname === '/entire/callback') {
      const clear = `${STATE_COOKIE_NAME}=; Path=/entire; HttpOnly; SameSite=Lax; Max-Age=0`;
      const queryState = parsedUrl.searchParams.get('state') || '';
      const cookieState = readVerifiedStateCookie(req);
      if (parsedUrl.searchParams.get('error') === 'access_denied') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': clear });
        res.end(renderCallbackHtml({ ok: false, title: 'Installation canceled', message: 'You canceled the Entire plugin installation.' }));
        return true;
      }
      const receiptToken = parsedUrl.searchParams.get('receipt') || '';
      if (!cookieState || !constantTimeEqual(queryState, cookieState) || !receiptToken) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': clear });
        res.end(renderCallbackHtml({ ok: false, title: 'Invalid installation state', message: 'Restart installation from thumbgate.ai/entire/install.' }));
        return true;
      }
      try {
        const claims = await verifyInstallReceipt({ receiptToken, expectedState: cookieState, slug, seenJtis: state.seenReceiptJtis, getKey, allowedCores });
        state.installations.set(claims.installation_id, {
          installationId: claims.installation_id, projectId: claims.project_id,
          project: claims.project_name ? { id: claims.project_id, name: claims.project_name, forge: claims.forge || 'entire' } : undefined,
          manageUrl: claims.manage_url || null, revision: 0, suspended: false, repositorySelection: 'selected', repositoryIds: [], installedAt: new Date().toISOString(),
        });
        persistState();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': clear });
        res.end(renderCallbackHtml({
          ok: true, title: 'ThumbGate is connected to Entire',
          message: 'Every push and Trail change on your selected repositories will now receive ThumbGate policy checks and Trail findings automatically.',
          projectLabel: claims.project_name ? `${claims.project_name} (${claims.forge || 'entire'})` : claims.project_id, manageUrl: claims.manage_url,
        }));
      } catch (err) {
        res.writeHead(err?.isJwksUnavailable ? 503 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': clear });
        res.end(renderCallbackHtml({ ok: false, title: 'Receipt verification failed', message: err.message || 'Could not verify Entire install receipt.' }));
      }
      return true;
    }
    if (pathname === '/entire/webhook') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' }); return true; }
      let rawBody;
      try { rawBody = await readRawBody(req); } catch (err) { sendJson(res, err.statusCode || 400, { error: err.message }); return true; }
      try { await verifyWebhookDelivery({ authHeader: req.headers.authorization, rawBody, slug, seenJtis: state.seenDeliveryJtis, getKey, trustedIssuers: trustedDeliveryIssuers }); }
      catch (err) { sendJson(res, err?.isJwksUnavailable ? 503 : 401, { error: err.message || 'Unauthorized' }); return true; }
      let delivery;
      try { delivery = JSON.parse(rawBody.toString('utf8')); } catch { sendJson(res, 400, { error: 'Malformed JSON body' }); return true; }
      if (delivery.plugin_id && delivery.plugin_id !== slug) { sendJson(res, 400, { error: 'Plugin slug mismatch' }); return true; }
      if (delivery.delivery_id && state.handledDeliveries.has(delivery.delivery_id)) { sendJson(res, 200, { ok: true, duplicate: true }); return true; }
      if (delivery.delivery_id) state.handledDeliveries.add(delivery.delivery_id);
      persistState();
      const eventType = delivery.event?.type || '';
      if (eventType.startsWith('installation.')) {
        applyInstallationEvent(delivery.installation_id, eventType, delivery.event?.payload?.installation || {});
        sendJson(res, 200, { ok: true, handled: eventType });
        return true;
      }
      if (awaitProcessing) {
        try { sendJson(res, 200, { ok: true, ...(await processChangeEvent(delivery)) }); }
        catch (err) { sendJson(res, 500, { error: err.message || 'Processing failed' }); }
        return true;
      }
      sendJson(res, 200, { ok: true, accepted: true, delivery_id: delivery.delivery_id || null });
      processChangeEvent(delivery).catch(() => {});
      return true;
    }
    return false;
  }

  return { slug, kid, state, client, handleRequest, processChangeEvent, applyInstallationEvent, getJwks: () => ({ keys: derived ? [derived.jwk] : [] }) };
}

module.exports = {
  DEFAULT_SLUG, SUITE_KEY, TRUSTED_DELIVERY_ISSUERS, isTrustedCoreOrigin, generateKeyPair, derivePublicJwk,
  signEdDsaJwt, signPluginJwt, sha256B64u, createJwksFetcher, verifyInstallReceipt, verifyWebhookDelivery,
  extractCommandsFromTranscript, evaluateCommandItem, evaluateChange, EntirePluginClient, createEntirePluginApp,
};
