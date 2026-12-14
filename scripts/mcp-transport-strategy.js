'use strict';

function scoreTransportNeed(service = {}) {
  let score = 0;
  if ((service.callsPerMinute || 0) >= 120) score += 30;
  if ((service.concurrentAgents || 0) >= 10) score += 20;
  if (service.streaming) score += 20;
  if (service.existingGrpc) score += 15;
  if (service.doubleStackedJsonShim) score += 15;
  if (service.inferenceDominated) score -= 25;
  return Math.max(0, Math.min(100, score));
}

function recommendMcpTransport(service = {}) {
  const score = scoreTransportNeed(service);
  const reasons = [];

  if ((service.callsPerMinute || 0) >= 120) reasons.push('high_frequency_tool_calls');
  if ((service.concurrentAgents || 0) >= 10) reasons.push('many_concurrent_agents');
  if (service.streaming) reasons.push('streaming_or_long_running_flow');
  if (service.existingGrpc) reasons.push('backend_already_grpc');
  if (service.doubleStackedJsonShim) reasons.push('json_shim_exists_only_for_agents');
  if (service.inferenceDominated) reasons.push('llm_latency_dominates_transport');

  const transport = score >= 50 ? 'grpc' : 'json_rpc_http';
  return {
    service: service.name || 'unnamed-service',
    score,
    transport,
    reasons,
    rollout: transport === 'grpc'
      ? [
        'pilot pluggable transport behind config',
        'reuse protobuf contracts where present',
        'add contract tests and stream retry policy',
        'compare latency throughput and error rate against JSON-RPC baseline',
        'deprecate redundant JSON shim only after soak evidence',
      ]
      : [
        'keep JSON-RPC over HTTP',
        'avoid transport churn until tool-call volume or streaming pressure changes',
        'continue validating payloads at MCP boundary',
      ],
  };
}

function buildMcpTransportMigrationPlan(services = []) {
  const recommendations = services.map((x) => recommendMcpTransport(x));
  return {
    recommendations,
    pilots: recommendations.filter((item) => item.transport === 'grpc').slice(0, 1),
    guardrails: [
      'tool definitions remain transport agnostic',
      'wire protocol lives behind adapters',
      'semantic tool descriptions stay available to the LLM',
      'no JSON shim removal before contract tests and soak metrics pass',
    ],
    metrics: ['p95_tool_latency_ms', 'tool_error_rate', 'stream_reconnects', 'payload_validation_failures'],
  };
}

// Streamable HTTP guard (MCP transport spec): servers MUST validate Origin to stop DNS
// rebinding, and a server bound to loopback must also check Host. Hosted deployments
// authenticate with a Bearer header (no cookies); browser-based clients are limited to
// the caller's allowlist (own origin, first-party AI apps, THUMBGATE_MCP_ALLOWED_ORIGINS)
// plus loopback origins. Requests without an Origin header (every non-browser client) pass.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']);

function hostnameOf(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  try {
    return new URL(text.includes('://') ? text : `http://${text}`).hostname;
  } catch {
    return '';
  }
}

function isLoopbackHost(value) {
  return LOOPBACK_HOSTS.has(String(value || '').trim().toLowerCase());
}

function evaluateMcpTransportRequest({ listenHost, hostHeader, originHeader, allowedOrigins = [] } = {}) {
  const allowed = new Set(allowedOrigins.map((o) => String(o).trim().toLowerCase().replace(/\/$/, '')).filter(Boolean));
  const local = isLoopbackHost(listenHost);
  if (originHeader !== undefined && originHeader !== '') {
    const origin = String(originHeader).trim().toLowerCase().replace(/\/$/, '');
    const originOk = allowed.has(origin) || isLoopbackHost(hostnameOf(origin));
    if ((local || allowed.size > 0) && !originOk) return { allowed: false, status: 403, reason: 'origin_not_allowed' };
  }
  if (local && !isLoopbackHost(hostnameOf(hostHeader))) return { allowed: false, status: 403, reason: 'host_not_allowed' };
  return { allowed: true, status: 200, reason: 'ok' };
}

module.exports = {
  evaluateMcpTransportRequest,
  isLoopbackHost,
  buildMcpTransportMigrationPlan,
  recommendMcpTransport,
  scoreTransportNeed,
};
