'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ROLE_CAPABILITY_MATRIX } = require('./agent-identity-boundary');

const AUTHZEN_VERSION = '1.0';
const DEFAULT_PDP_ORIGIN = 'https://thumbgate.ai';
const GENESIS_HASH = '0'.repeat(64);

const ACTION_CAPABILITY_MAP = Object.freeze({
  read: 'fs:read', get: 'fs:read', list: 'fs:read', search: 'web:search',
  query: 'mcp:read', select: 'mcp:read', consume: 'mcp:read',
  write: 'fs:write', edit: 'fs:write', create: 'fs:write', update: 'fs:write', produce: 'fs:write', delete: 'fs:write',
  commit: 'git:commit', push: 'git:push_branch', test: 'tests:run', deploy: 'ci:deploy', publish: 'npm:publish', release: 'ci:deploy',
});

function stripSqlCommentsAndStrings(sql) {
  const s = String(sql || '');
  let out = '';
  for (let i = 0; i < s.length; ) {
    if (s[i] === '-' && s[i + 1] === '-') { const nl = s.indexOf('\n', i + 2); out += ' '; i = nl < 0 ? s.length : nl + 1; continue; }
    if (s[i] === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); out += ' '; i = end < 0 ? s.length : end + 2; continue; }
    if (s[i] === "'") {
      i += 1;
      while (i < s.length) {
        if (s[i] === "'" && s[i + 1] === "'") { i += 2; continue; }
        if (s[i] === "'") { i += 1; break; }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += s[i];
    i += 1;
  }
  return out;
}

const DESTRUCTIVE_SQL_RE = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)\b|TRUNCATE\s+TABLE\b|ALTER\s+TABLE\s+\S+\s+DROP\b|DELETE\s+FROM\s+\S+\s*(?:;|$))/i;
const READ_ONLY_SQL_RE = /^\s*(?:SELECT|WITH|EXPLAIN|SHOW|DESCRIBE|DESC)\b/i;
const READ_ONLY_CAPABILITIES = new Set(['fs:read', 'mcp:read', 'web:search']);
const CATASTROPHIC_SHELL_RE = /(?:rm\s+-rf\s+\/(?:\s|$)|git\s+push\s+(?:--force|-f)\b[^\n]{0,200}\b(?:main|master)\b|curl\b[^|\n]{0,120}\|\s*(?:sh|bash)\b|:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;)/i;
const SECRET_LEAK_RE = /(?:\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;
const SQL_MCP_TOOL_RE = /(?:^|[_-])(?:sql|postgres|pg|mysql|sqlite|trino|bigquery|snowflake|duckdb|clickhouse|db|database)(?:$|[_-])/i;
const PRIVATE_DATA_LEVELS = new Set(['private', 'confidential', 'restricted', 'pii']);

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmacHex(signingMaterial, input) {
  return crypto.createHmac('sha256', signingMaterial).update(input, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function normalizeOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return DEFAULT_PDP_ORIGIN;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_PDP_ORIGIN;
    }
    const cleanPath = parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return DEFAULT_PDP_ORIGIN;
  }
}

function containsSecretLeak(text) {
  SECRET_LEAK_RE.lastIndex = 0;
  return SECRET_LEAK_RE.test(String(text || ''));
}

function scrubRedactedText(text) {
  SECRET_LEAK_RE.lastIndex = 0;
  return String(text || '').replace(SECRET_LEAK_RE, '[REDACTED]');
}

function buildAuthZenDiscovery(baseUrl) {
  const origin = normalizeOrigin(baseUrl);
  return {
    policy_decision_point: origin,
    access_evaluation_endpoint: `${origin}/v1/synapse/evaluation`,
    access_evaluations_endpoint: `${origin}/v1/synapse/evaluations`,
    synapse_ext_authz_endpoint: `${origin}/v1/synapse/ext-authz`,
    authzen_version: AUTHZEN_VERSION,
    supported_profiles: ['openid-authzen-1.0', 'agentic-obo-delegation', 'synapse-context-enrichment', 'airgapped-onprem-policy-bundle'],
    supported_adapters: ['authzen', 'envoy-ext-authz', 'mcp-tool-call', 'kafka-topic', 'trino-sql'],
  };
}

function createPolicyBundle(rules, options = {}) {
  const payload = {
    schema: 'thumbgate.policy.bundle/v1',
    version: String(options.version || '1.0.0'),
    issuer: String(options.issuer || 'thumbgate-onprem-hub'),
    createdAt: Number.isInteger(options.createdAt) ? options.createdAt : Math.floor(Date.now() / 1000),
    rules: Array.isArray(rules) ? rules : [],
  };
  const serialized = canonicalJson(payload);
  const digest = `sha256:${sha256Hex(serialized)}`;
  const bundle = { ...payload, digest };
  if (typeof options.signingKey === 'string' && options.signingKey.length > 0) {
    bundle.signature = `hmac-sha256:${hmacHex(options.signingKey, serialized)}`;
  }
  return bundle;
}

function verifyPolicyBundle(bundle, options = {}) {
  if (!bundle || typeof bundle !== 'object' || bundle.schema !== 'thumbgate.policy.bundle/v1') {
    return { valid: false, reason: 'invalid_bundle_schema' };
  }
  if (!Array.isArray(bundle.rules)) {
    return { valid: false, reason: 'invalid_bundle_rules' };
  }
  const payload = {
    schema: bundle.schema,
    version: bundle.version,
    issuer: bundle.issuer,
    createdAt: bundle.createdAt,
    rules: bundle.rules,
  };
  const serialized = canonicalJson(payload);
  const expectedDigest = `sha256:${sha256Hex(serialized)}`;
  if (!safeEqualHex(bundle.digest, expectedDigest)) {
    return { valid: false, reason: 'bundle_digest_mismatch' };
  }
  const hasSigningKey = typeof options.signingKey === 'string' && options.signingKey.length > 0;
  if ((bundle.signature || options.requireSignature) && !hasSigningKey) {
    return { valid: false, reason: 'bundle_signing_key_required' };
  }
  if (hasSigningKey) {
    const expectedSig = `hmac-sha256:${hmacHex(options.signingKey, serialized)}`;
    if (!safeEqualHex(bundle.signature, expectedSig)) {
      return { valid: false, reason: 'bundle_signature_mismatch' };
    }
  }
  return { valid: true, reason: 'ok' };
}

function resolveCapability(actionName, explicitCapability) {
  if (typeof explicitCapability === 'string' && explicitCapability.trim()) {
    return explicitCapability.trim().toLowerCase();
  }
  const clean = String(actionName || '').trim().toLowerCase();
  if (clean.includes(':')) return clean;
  if (ACTION_CAPABILITY_MAP[clean]) return ACTION_CAPABILITY_MAP[clean];
  const prefix = clean.split(/[._/-]/)[0];
  return ACTION_CAPABILITY_MAP[prefix] || 'fs:write';
}

function capabilityMatches(grantedList, requiredCap) {
  if (!Array.isArray(grantedList)) return false;
  if (grantedList.includes('*') || grantedList.includes(requiredCap)) return true;
  const [ns] = String(requiredCap || '').split(':');
  return grantedList.includes(`${ns}:*`);
}

function enrichSynapseContext(request, resolvers = {}) {
  const subject = { ...(request.subject || {}) };
  const subjectProps = { ...(subject.properties || {}) };
  const resource = { ...(request.resource || {}) };
  const resourceProps = { ...(resource.properties || {}) };
  const action = { ...(request.action || {}) };
  const actionProps = { ...(action.properties || {}) };
  const context = { ...(request.context || {}) };

  const subjectId = String(subject.id || '').trim();
  if (typeof resolvers.resolveIdentity === 'function' && subjectId) {
    const extra = resolvers.resolveIdentity(subjectId) || {};
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        if (subjectProps[k] === undefined) subjectProps[k] = v;
      }
    }
  }

  const resType = String(resource.type || '').trim();
  const resId = String(resource.id || '').trim();
  if (typeof resolvers.resolveResource === 'function' && resId) {
    const extraRes = resolvers.resolveResource(resType, resId) || {};
    if (extraRes && typeof extraRes === 'object') {
      for (const [k, v] of Object.entries(extraRes)) {
        if (resourceProps[k] === undefined) resourceProps[k] = v;
      }
    }
  }

  const subjectType = String(subject.type || 'agent').trim().toLowerCase();
  const agentId = String(subjectProps.agent_id || (subjectType === 'agent' ? subjectId : '') || '').trim();
  const delegatedBy = String(
    subjectProps.delegated_by || context.delegated_by || (subjectType === 'user' ? subjectId : '')
  ).trim();
  const role = String(subjectProps.role || (subjectType === 'user' ? 'developer' : '')).trim().toLowerCase();

  subjectProps.agent_id = agentId;
  subjectProps.delegated_by = delegatedBy;
  if (role) subjectProps.role = role;

  subject.properties = subjectProps;
  resource.properties = resourceProps;
  action.properties = actionProps;
  context.airgapped = Boolean(context.airgapped);
  context.enriched_at = Math.floor(Date.now() / 1000);

  return { subject, resource, action, context };
}

function matchesBundleRule(rule, enriched) {
  const sProps = enriched.subject.properties || {};
  const rProps = enriched.resource.properties || {};
  const checks = [
    ['roles', sProps.role],
    ['agents', sProps.agent_id],
    ['resourceTypes', enriched.resource.type],
    ['resourceIds', enriched.resource.id],
    ['classifications', rProps.classification],
    ['actions', enriched.action.name],
  ];
  for (const [field, actual] of checks) {
    const allowed = rule[field];
    if (!Array.isArray(allowed) || allowed.length === 0) continue;
    if (allowed.includes('*')) continue;
    const lowered = String(actual || '').toLowerCase();
    if (!allowed.some((v) => String(v).toLowerCase() === lowered)) {
      return false;
    }
  }
  return true;
}

function createAuditLedger(filePath) {
  const target = path.resolve(String(filePath));
  let cachedLastHash = null;
  let cachedSize = -1;

  function readLastHash() {
    if (!fs.existsSync(target)) { cachedLastHash = GENESIS_HASH; cachedSize = 0; return cachedLastHash; }
    try {
      const size = fs.statSync(target).size;
      if (cachedLastHash !== null && size === cachedSize) return cachedLastHash;
      if (size === 0) { cachedLastHash = GENESIS_HASH; cachedSize = 0; return cachedLastHash; }
      const fd = fs.openSync(target, 'r');
      try {
        let readBytes = Math.min(size, 8192);
        while (true) {
          const offset = size - readBytes;
          const buf = Buffer.alloc(readBytes);
          fs.readSync(fd, buf, 0, readBytes, offset);
          const trimmed = buf.toString('utf8').replace(/\n+$/, '');
          const lastNl = trimmed.lastIndexOf('\n');
          if (lastNl >= 0 || offset === 0) {
            const lastLine = lastNl >= 0 ? trimmed.slice(lastNl + 1) : trimmed;
            const parsed = lastLine ? JSON.parse(lastLine) : null;
            cachedLastHash = String((parsed && parsed.entryHash) || GENESIS_HASH);
            cachedSize = size;
            return cachedLastHash;
          }
          readBytes = Math.min(size, readBytes * 2);
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      cachedLastHash = null;
      cachedSize = -1;
      throw new Error(`Synapse audit ledger read/parse failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  function append(entry) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const prevHash = readLastHash();
    const record = {
      decisionId: scrubRedactedText(entry.decisionId),
      timestamp: Math.floor(Date.now() / 1000),
      decision: Boolean(entry.decision),
      reasonCode: scrubRedactedText(entry.reasonCode),
      agentId: scrubRedactedText(entry.agentId),
      delegatedBy: scrubRedactedText(entry.delegatedBy),
      resourceType: scrubRedactedText(entry.resourceType),
      resourceId: scrubRedactedText(entry.resourceId),
      actionName: scrubRedactedText(entry.actionName),
      policyDigest: scrubRedactedText(entry.policyDigest),
      prevHash,
    };
    const entryHash = sha256Hex(canonicalJson(record));
    const full = { ...record, entryHash };
    const line = canonicalJson(full) + '\n';
    fs.appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 });
    cachedLastHash = entryHash;
    try { cachedSize = fs.statSync(target).size; } catch { cachedSize = -1; }
    return full;
  }

  function verifyChain() {
    if (!fs.existsSync(target)) return { valid: true, count: 0, reason: 'empty' };
    const lines = fs.readFileSync(target, 'utf8').split('\n').filter((line) => line.trim().length > 0);
    let prev = GENESIS_HASH;
    let count = 0;
    for (let i = 0; i < lines.length; i += 1) {
      let parsed;
      try {
        parsed = JSON.parse(lines[i]);
      } catch {
        return { valid: false, count, reason: `invalid_json_line_${i + 1}` };
      }
      if (parsed.prevHash !== prev) {
        return { valid: false, count, reason: `broken_prev_hash_line_${i + 1}` };
      }
      const { entryHash, ...body } = parsed;
      const expected = sha256Hex(canonicalJson(body));
      if (!safeEqualHex(entryHash, expected)) {
        return { valid: false, count, reason: `tampered_hash_line_${i + 1}` };
      }
      prev = entryHash;
      count += 1;
    }
    return { valid: true, count, reason: 'ok' };
  }

  return { path: target, append, verifyChain };
}

function evaluateAuthZen(request, options = {}) {
  const bundle = options.policyBundle || null;
  const auditLedger = options.auditLedger || null;
  let policyDigest = 'thumbgate:builtin:v1';

  const emit = (decision, reasonCode, reasonUser, meta = {}) => {
    const decisionId = `tg_dec_${crypto.randomBytes(8).toString('hex')}`;
    const payload = {
      decision: Boolean(decision),
      context: {
        id: decisionId,
        reason_code: reasonCode,
        reason_user: reasonUser,
        agent_id: meta.agentId || '',
        delegated_by: meta.delegatedBy || '',
        required_capability: meta.requiredCapability || '',
        obligations: meta.obligations || [],
        policy_digest: policyDigest,
      },
    };
    if (auditLedger && typeof auditLedger.append === 'function') {
      auditLedger.append({
        decisionId,
        decision: payload.decision,
        reasonCode,
        agentId: meta.agentId || '',
        delegatedBy: meta.delegatedBy || '',
        resourceType: meta.resourceType || '',
        resourceId: meta.resourceId || '',
        actionName: meta.actionName || '',
        policyDigest,
      });
    }
    return payload;
  };

  if (bundle) {
    const check = verifyPolicyBundle(bundle, { signingKey: options.bundleSigningKey });
    if (!check.valid) {
      policyDigest = 'invalid';
      return emit(false, `deny_${check.reason}`, 'Air-gapped policy bundle verification failed.');
    }
    policyDigest = String(bundle.digest || policyDigest);
  }

  if (!request || typeof request !== 'object') {
    return emit(false, 'deny_invalid_request', 'AuthZEN request must be a JSON object.');
  }

  const subj = request.subject;
  const res = request.resource;
  const act = request.action;
  if (
    !subj || typeof subj !== 'object' || !String(subj.id || '').trim() ||
    !res || typeof res !== 'object' || !String(res.id || '').trim() ||
    !act || typeof act !== 'object' || !String(act.name || '').trim()
  ) {
    return emit(false, 'deny_missing_sarc_fields', 'AuthZEN request requires subject.id, resource.id, and action.name.');
  }

  const enriched = enrichSynapseContext(request, options.resolvers || {});
  const sProps = enriched.subject.properties;
  const rProps = enriched.resource.properties;
  const aProps = enriched.action.properties;
  const ctx = enriched.context;

  const subjectType = String(enriched.subject.type || 'agent').trim().toLowerCase();
  const agentId = sProps.agent_id;
  const delegatedBy = sProps.delegated_by;
  const role = sProps.role || '';
  const resourceType = String(enriched.resource.type || 'resource').trim().toLowerCase();
  const resourceId = String(enriched.resource.id || '').trim();
  const actionName = String(enriched.action.name || '').trim().toLowerCase();
  // Never trust untrusted JSON action.properties.required_capability to downgrade a mutating action.
  const requiredCapability = resolveCapability(actionName, options.requiredCapability);

  const meta = { agentId, delegatedBy, resourceType, resourceId, actionName, requiredCapability };
  const serializedRequest = canonicalJson(request);

  if (containsSecretLeak(serializedRequest)) {
    return emit(false, 'deny_secret_egress', 'Blocked because request payload contains secret material.', meta);
  }

  const commandText = String(aProps.command || rProps.command || '');
  if (commandText && CATASTROPHIC_SHELL_RE.test(commandText)) {
    return emit(false, 'deny_catastrophic_command', 'Blocked by ThumbGate catastrophic pre-action safety floor.', meta);
  }

  const sqlText = String(aProps.sql || rProps.sql || '');
  if (sqlText && DESTRUCTIVE_SQL_RE.test(stripSqlCommentsAndStrings(sqlText)) && !ctx.human_confirmed) {
    return emit(false, 'deny_destructive_data_query', 'Destructive SQL statement requires explicit human confirmation.', {
      ...meta,
      obligations: ['require_human_confirmation'],
    });
  }

  if (subjectType === 'agent') {
    if (!delegatedBy) {
      return emit(false, 'deny_missing_obo_delegation', 'Agent calls must identify the delegating human principal (delegated_by).', meta);
    }
    if (!ROLE_CAPABILITY_MATRIX[role]) {
      return emit(false, 'deny_unregistered_agent_role', `Unknown agent role '${role || 'none'}'; failing closed.`, meta);
    }
  }

  const classification = String(rProps.classification || '').trim().toLowerCase();
  if (role === 'researcher' && PRIVATE_DATA_LEVELS.has(classification) && !READ_ONLY_CAPABILITIES.has(requiredCapability)) {
    return emit(false, 'deny_private_mutation_by_researcher', 'Read-only researcher agent cannot mutate private or PII resources.', meta);
  }

  let explicitBundleAllow = false;
  if (bundle) {
    for (const rule of bundle.rules) {
      if (!rule || typeof rule !== 'object' || !matchesBundleRule(rule, enriched)) continue;
      const effect = String(rule.effect || 'deny').trim().toLowerCase();
      if (effect === 'deny') return emit(false, String(rule.reasonCode || 'deny_policy_bundle_rule'), String(rule.description || 'Denied by air-gapped policy bundle.'), meta);
      if (effect === 'allow') explicitBundleAllow = true;
    }
  }

  if (subjectType === 'agent' && !capabilityMatches(ROLE_CAPABILITY_MATRIX[role], requiredCapability)) {
    return emit(false, 'deny_agent_role_scope', `Agent role '${role}' lacks capability '${requiredCapability}'.`, meta);
  }

  if (Array.isArray(sProps.delegated_scopes) && !capabilityMatches(sProps.delegated_scopes, requiredCapability)) {
    return emit(false, 'deny_human_delegation_scope', `Delegating human scope does not include '${requiredCapability}'.`, meta);
  }

  if (typeof options.gateEvaluator === 'function') {
    const gateVerdict = options.gateEvaluator(enriched);
    const decision = String((gateVerdict && gateVerdict.decision) || '').trim().toLowerCase();
    if (decision === 'block' || decision === 'deny' || decision === 'ask') {
      return emit(false, String(gateVerdict.gate || (decision === 'ask' ? 'deny_approval_required' : 'deny_thumbgate_rule')), String(gateVerdict.reason || gateVerdict.message || 'Blocked by ThumbGate pre-action gate.'), { ...meta, obligations: decision === 'ask' ? ['require_human_approval'] : [] });
    }
  }

  return emit(true, explicitBundleAllow ? 'allow_policy_bundle_match' : 'allow_obo_intersection', 'Allowed under OpenID AuthZEN Human ∩ Agent evaluation.', meta);
}

function evaluateAuthZenBatch(request, options = {}) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.evaluations)) {
    return { evaluations: [] };
  }
  const semantic = String(
    (request.options && request.options.evaluations_semantic) || 'execute_all'
  ).trim().toLowerCase();

  const defaults = {
    subject: request.subject,
    resource: request.resource,
    action: request.action,
    context: request.context,
  };

  const results = [];
  for (const item of request.evaluations) {
    const merged = {};
    const entry = item && typeof item === 'object' ? item : {};
    for (const key of ['subject', 'resource', 'action', 'context']) {
      const base = defaults[key];
      const over = entry[key];
      if (base && typeof base === 'object' && over && typeof over === 'object') {
        merged[key] = { ...base, ...over };
      } else if (over !== undefined) {
        merged[key] = over;
      } else if (base !== undefined) {
        merged[key] = base;
      }
    }
    const verdict = evaluateAuthZen(merged, options);
    results.push(verdict);
    if (semantic === 'deny_on_first_deny' && !verdict.decision) break;
    if (semantic === 'permit_on_first_permit' && verdict.decision) break;
  }

  return { evaluations: results };
}

function runPolicyTestSuite(bundle, cases, options = {}) {
  const failures = [];
  let passed = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const tc = cases[i] || {};
    const verdict = evaluateAuthZen(tc.request, { policyBundle: bundle, bundleSigningKey: options.signingKey, resolvers: tc.resolvers || options.resolvers });
    if (verdict.decision === Boolean(tc.expectedDecision) && (!tc.expectedReasonCode || verdict.context.reason_code === tc.expectedReasonCode)) passed += 1;
    else failures.push({ name: String(tc.name || `case_${i}`), expectedDecision: Boolean(tc.expectedDecision), actualDecision: verdict.decision, expectedReasonCode: tc.expectedReasonCode || null, actualReasonCode: verdict.context.reason_code });
  }
  return { ok: failures.length === 0, total: cases.length, passed, failed: failures.length, failures };
}

function adaptEnvoyExtAuthz(payload = {}, options = {}) {
  const safe = payload && typeof payload === 'object' ? payload : {};
  const http = (safe.attributes && safe.attributes.request && safe.attributes.request.http) || {};
  const rawHeaders = http.headers || {};
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    headers[String(k).toLowerCase()] = String(v);
  }
  const method = String(http.method || safe.method || 'GET').toUpperCase();
  const host = String(http.host || headers.host || safe.host || 'gateway');
  const reqPath = String(http.path || safe.path || '/');
  const methodAction = { GET: 'read', HEAD: 'read', OPTIONS: 'read', POST: 'write', PUT: 'write', PATCH: 'write', DELETE: 'delete' }[method] || 'write';
  // Never trust client-supplied HTTP headers or body fields for role, delegation, action downgrade, or human confirmation.
  // Identity/delegation must come only from server-supplied options.trustedContext or an explicit server-side identity resolver.
  const trusted = options && options.trustedContext && typeof options.trustedContext === 'object' ? options.trustedContext : {};
  const agentId = String(trusted.agentId || (options.trustedIdentity ? headers['x-agent-id'] : '') || '').trim();
  const resolved = typeof options.resolveIdentity === 'function' && agentId ? (options.resolveIdentity(agentId) || {}) : {};
  const role = String(trusted.role || resolved.role || '').trim().toLowerCase();
  const delegatedBy = String(trusted.delegatedBy || resolved.delegated_by || '').trim();
  const delegatedScopes = Array.isArray(trusted.delegatedScopes) ? trusted.delegatedScopes : (Array.isArray(resolved.delegated_scopes) ? resolved.delegated_scopes : undefined);
  const classification = String(trusted.classification || resolved.classification || 'restricted').trim().toLowerCase();

  return {
    subject: { type: 'agent', id: agentId, properties: { role, delegated_by: delegatedBy, ...(delegatedScopes !== undefined ? { delegated_scopes: delegatedScopes } : {}) } },
    resource: { type: 'http_route', id: `${host}${reqPath}`, properties: { classification } },
    action: { name: methodAction, properties: { method, protocol: 'envoy-ext-authz' } },
    context: { human_confirmed: Boolean(trusted.humanConfirmed), airgapped: Boolean(trusted.airgapped) },
  };
}

function formatEnvoyResponse(authzenVerdict) {
  const ctx = (authzenVerdict && authzenVerdict.context) || {};
  const allowed = Boolean(authzenVerdict && authzenVerdict.decision);
  return {
    statusCode: allowed ? 200 : 403,
    headers: {
      'x-thumbgate-decision': allowed ? 'allow' : 'deny',
      'x-thumbgate-decision-id': String(ctx.id || ''),
      'x-thumbgate-reason': String(ctx.reason_code || ''),
      'x-thumbgate-policy-digest': String(ctx.policy_digest || ''),
    },
    body: authzenVerdict,
  };
}

function adaptDataPlatformAction(payload = {}) {
  const safe = payload && typeof payload === 'object' ? payload : {};
  const platform = String(safe.platform || 'trino').trim().toLowerCase();
  const sql = safe.sql ? String(safe.sql) : '';
  const cleanedSql = sql ? stripSqlCommentsAndStrings(sql) : '';
  const inferredOp = platform === 'kafka' ? 'consume' : (sql ? (READ_ONLY_SQL_RE.test(cleanedSql) && !/;\s*\S/.test(cleanedSql) ? 'select' : 'write') : 'select');
  const operation = String(safe.operation || inferredOp).trim().toLowerCase();
  return {
    subject: {
      type: 'agent',
      id: String(safe.agentId || ''),
      properties: {
        role: String(safe.role || 'researcher'),
        delegated_by: String(safe.delegatedBy || ''),
        delegated_scopes: Array.isArray(safe.delegatedScopes) ? safe.delegatedScopes : undefined,
      },
    },
    resource: {
      type: platform === 'kafka' ? 'kafka_topic' : 'trino_table',
      id: String(safe.target || ''),
      properties: {
        classification: String(safe.classification || 'internal'),
      },
    },
    action: {
      name: operation,
      properties: {
        protocol: platform,
        sql,
      },
    },
    context: {
      human_confirmed: Boolean(safe.humanConfirmed),
    },
  };
}

function adaptMcpToolCall(payload = {}) {
  const safe = payload && typeof payload === 'object' ? payload : {};
  const toolName = String(safe.toolName || '').trim();
  const toolInput = safe.toolInput && typeof safe.toolInput === 'object' ? safe.toolInput : {};
  const rawAction = String(safe.actionName || toolName || 'write').trim().toLowerCase();
  const explicitCap = typeof safe.requiredCapability === 'string' && safe.requiredCapability.trim() ? safe.requiredCapability.trim().toLowerCase() : '';
  const baseCap = resolveCapability(rawAction);
  const canEncodeCap = Boolean(explicitCap && (!ACTION_CAPABILITY_MAP[rawAction] || READ_ONLY_CAPABILITIES.has(baseCap) === READ_ONLY_CAPABILITIES.has(explicitCap)));
  return {
    subject: {
      type: 'agent',
      id: String(safe.agentId || ''),
      properties: {
        role: String(safe.role || 'developer'),
        delegated_by: String(safe.delegatedBy || ''),
        delegated_scopes: Array.isArray(safe.delegatedScopes) ? safe.delegatedScopes : undefined,
      },
    },
    resource: {
      type: 'mcp_tool',
      id: toolName,
      properties: {
        classification: String(safe.classification || 'internal'),
      },
    },
    action: {
      name: canEncodeCap ? explicitCap : rawAction,
      properties: {
        protocol: 'mcp',
        tool_name: toolName,
        command: typeof toolInput.command === 'string' ? toolInput.command : '',
        sql: typeof toolInput.sql === 'string' ? toolInput.sql : (typeof toolInput.query === 'string' && SQL_MCP_TOOL_RE.test(toolName) ? toolInput.query : ''),
        tool_input: toolInput,
      },
    },
    context: {
      human_confirmed: Boolean(safe.humanConfirmed),
    },
  };
}

module.exports = {
  AUTHZEN_VERSION,
  buildAuthZenDiscovery,
  createPolicyBundle,
  verifyPolicyBundle,
  enrichSynapseContext,
  createAuditLedger,
  evaluateAuthZen,
  evaluateAuthZenBatch,
  runPolicyTestSuite,
  adaptEnvoyExtAuthz,
  formatEnvoyResponse,
  adaptDataPlatformAction,
  adaptMcpToolCall,
};
