'use strict';

const { run: runGatesEngine } = require('../../scripts/gates-engine');
const { applyBaseline } = require('../../scripts/security-baseline');
const { isOfflineMode } = require('../../scripts/airgap-mode');
const { redactSecrets } = require('../../scripts/secret-redaction');

const AUTHZEN_SPEC_VERSION = '1.0';
const ADAPTER_ID = 'thumbgate-authzen-1.0';
const SUPPORTED_SEMANTICS = new Set([
  'execute_all',
  'deny_on_first_deny',
  'permit_on_first_permit',
]);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function buildDiscoveryDocument(baseUrl = 'http://127.0.0.1:8787') {
  const origin = String(baseUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  return {
    policy_decision_point: origin,
    access_evaluation_endpoint: `${origin}/access/v1/evaluation`,
    access_evaluations_endpoint: `${origin}/access/v1/evaluations`,
    authzen_version: AUTHZEN_SPEC_VERSION,
    adapter: ADAPTER_ID,
  };
}

function mapAuthzenToPreToolUse(payload) {
  const req = asObject(payload);
  const subject = asObject(req.subject);
  const action = asObject(req.action);
  const resource = asObject(req.resource);
  const context = asObject(req.context);
  const resourceProps = asObject(resource.properties);
  const actionProps = asObject(action.properties);

  const rawAction = String(action.name || actionProps.tool_name || '').trim();
  const resourceType = String(resource.type || '').trim().toLowerCase();
  const resourceId = String(resource.id || '').trim();

  let toolName = rawAction || 'Bash';
  let toolInput = {};

  if (resourceType === 'shell_command' || toolName === 'Bash' || resourceProps.command) {
    toolName = 'Bash';
    toolInput = {
      ...resourceProps,
      command: String(resourceProps.command || resourceId || ''),
    };
  } else if (resourceType === 'file' || toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'Read') {
    toolInput = {
      ...resourceProps,
      file_path: String(resourceProps.file_path || resourceId || ''),
      ...(resourceProps.content != null ? { content: String(resourceProps.content) } : {}),
    };
  } else {
    toolInput = {
      ...(resourceId ? { target: resourceId } : {}),
      ...resourceProps,
    };
  }

  return {
    tool_name: toolName,
    tool_input: toolInput,
    cwd: String(context.cwd || process.cwd()),
    session_id: String(context.session_id || subject.id || 'authzen-pdp'),
    authzen_subject: {
      type: String(subject.type || 'agent'),
      id: String(subject.id || 'anonymous'),
    },
  };
}

function parseGatesEngineVerdict(rawOutput) {
  if (!rawOutput) return { decision: 'allow', gateId: null, reason: null };
  if (typeof rawOutput === 'object') {
    const decision = String(rawOutput.decision || rawOutput.hookSpecificOutput?.permissionDecision || 'allow').toLowerCase();
    return {
      decision,
      gateId: rawOutput.gateId || rawOutput.gate || null,
      reason: rawOutput.reason || rawOutput.hookSpecificOutput?.permissionDecisionReason || null,
    };
  }
  try {
    const parsed = JSON.parse(String(rawOutput));
    const hso = asObject(parsed.hookSpecificOutput);
    const decision = String(hso.permissionDecision || parsed.decision || 'allow').toLowerCase();
    const reason = hso.permissionDecisionReason || parsed.reason || null;
    const gateMatch = String(reason || '').match(/\[GATE:([^\]]+)\]/);
    return {
      decision,
      gateId: parsed.gateId || (gateMatch ? gateMatch[1] : null),
      reason,
    };
  } catch {
    return { decision: 'deny', gateId: 'parse-error', reason: 'Fail-closed on unparseable gate output.' };
  }
}

function defaultEvaluate(hookPayload, env = process.env) {
  return applyBaseline(runGatesEngine(hookPayload), hookPayload, { env });
}

function evaluateAuthzenRequest(payload, { env = process.env, evaluateFn } = {}) {
  const req = asObject(payload);
  const subject = asObject(req.subject);
  const action = asObject(req.action);
  const resource = asObject(req.resource);

  if (!subject.type || !subject.id || !action.name || !resource.type || !resource.id) {
    return {
      decision: false,
      context: {
        error: 'invalid_authzen_request',
        reason: 'AuthZEN 1.0 requires subject.{type,id}, action.name, and resource.{type,id}.',
        adapter: ADAPTER_ID,
        offline: isOfflineMode(env),
      },
    };
  }

  const hookPayload = mapAuthzenToPreToolUse(req);
  const rawVerdict = typeof evaluateFn === 'function' ? evaluateFn(hookPayload) : defaultEvaluate(hookPayload, env);
  const verdict = parseGatesEngineVerdict(rawVerdict);
  const gateDecision = String(verdict.decision || 'allow').toLowerCase();
  const allowed = gateDecision === 'allow' || gateDecision === 'warn';

  return {
    decision: allowed,
    context: {
      adapter: ADAPTER_ID,
      offline: isOfflineMode(env),
      gate_decision: gateDecision,
      ...(gateDecision === 'ask' ? { approval_required: true } : {}),
      gate_id: verdict.gateId || null,
      reason: verdict.reason ? redactSecrets(String(verdict.reason)).slice(0, 400) : null,
      subject_id: String(subject.id),
      action: String(action.name),
      resource_type: String(resource.type),
    },
  };
}

function evaluateAuthzenBatch(payload, opts = {}) {
  const req = asObject(payload);
  const options = asObject(req.options);
  const semantic = SUPPORTED_SEMANTICS.has(options.evaluations_semantic)
    ? options.evaluations_semantic
    : 'execute_all';
  const items = Array.isArray(req.evaluations) ? req.evaluations : [];
  const baseDefaults = {
    subject: req.subject,
    resource: req.resource,
    action: req.action,
    context: req.context,
  };

  const evaluations = [];
  for (const item of items) {
    const merged = {
      subject: item?.subject || baseDefaults.subject,
      resource: item?.resource || baseDefaults.resource,
      action: item?.action || baseDefaults.action,
      context: { ...asObject(baseDefaults.context), ...asObject(item?.context) },
    };
    const result = evaluateAuthzenRequest(merged, opts);
    evaluations.push(result);
    if (semantic === 'deny_on_first_deny' && result.decision === false) break;
    if (semantic === 'permit_on_first_permit' && result.decision === true) break;
  }

  return { evaluations };
}

module.exports = {
  AUTHZEN_SPEC_VERSION,
  ADAPTER_ID,
  buildDiscoveryDocument,
  mapAuthzenToPreToolUse,
  evaluateAuthzenRequest,
  evaluateAuthzenBatch,
};
