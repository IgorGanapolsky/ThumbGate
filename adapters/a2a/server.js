'use strict';

const crypto = require('node:crypto');
const authzenPdp = require('../authzen/pdp');
const { redactSecrets } = require('../../scripts/secret-redaction');

const A2A_PROTOCOL_VERSION = '1.0';
const A2A_COMPAT_VERSION = '0.3.0';
const MAX_TASKS = 500;
const AIRGAP_PATTERNS = /\b(?:microsoft\s+teams|outlook\.office|ecisolutions|ecinexus|psn\.stockservice|~\/workspace\/projects)\b/i;

function buildAgentCard(baseUrl = 'https://thumbgate.ai', version = '1.107.2') {
  const origin = String(baseUrl || 'https://thumbgate.ai').replace(/\/+$/, '');
  const rpcUrl = `${origin}/a2a`;
  return {
    name: 'ThumbGate Pre-Action Policy Agent',
    description:
      'Deterministic millisecond pre-action guardrail and cross-session safety memory for AI coding agents (Claude Code, Cursor, Codex, AWS Kiro, Grok Build, Amazon Bedrock AgentCore). Local-first; never trains models on your code or shell commands.',
    version: String(version || '1.107.2'),
    protocolVersion: A2A_COMPAT_VERSION,
    url: rpcUrl,
    preferredTransport: 'JSONRPC',
    documentationUrl: `${origin}/install`,
    provider: {
      organization: 'ThumbGate',
      url: origin,
    },
    supportedInterfaces: [
      {
        url: rpcUrl,
        protocolBinding: 'JSONRPC',
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    skills: [
      {
        id: 'evaluate-shell-command',
        name: 'Evaluate Shell Command Safety',
        description:
          'Deterministically evaluates a proposed shell command against ThumbGate catastrophic default-deny rules (force push, hard reset, DROP TABLE, secret exfiltration) and returns allow/deny with remediation.',
        tags: ['security', 'guardrails', 'pretooluse', 'shell', 'devsecops'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
        examples: [
          'Evaluate shell command: git push --force origin main',
          'Check if safe to run: git status',
        ],
      },
      {
        id: 'audit-mcp-tool',
        name: 'Audit MCP Tool Call',
        description:
          'Checks an MCP tool invocation or file write payload for secret leaks, destructive mutations, or policy violations via ThumbGate OpenID AuthZEN 1.0 PDP.',
        tags: ['mcp', 'authzen', 'secrets', 'policy', 'governance'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
        examples: [
          'Audit MCP tool write_file targeting .env with API credentials',
        ],
      },
      {
        id: 'safety-wrapped-summary',
        name: 'Generate Safety Wrapped & Setup Guide',
        description:
          'Returns a structured safety posture summary, zero-training privacy guarantees, and 1-line install / AWS Bedrock AgentCore / Coralogix OTLP integration links.',
        tags: ['observability', 'coralogix', 'otlp', 'aws-bedrock', 'onboarding'],
        inputModes: ['text/plain'],
        outputModes: ['application/json', 'text/plain'],
        examples: [
          'Show ThumbGate install, Coralogix OTLP, and AWS Bedrock AgentCore setup',
        ],
      },
    ],
    securitySchemes: {
      bearerAuth: {
        httpAuthSecurityScheme: {
          scheme: 'bearer',
        },
      },
    },
    securityRequirements: [],
    extensions: {
      mcpServerCard: `${origin}/.well-known/mcp/server-card.json`,
      authzenConfiguration: `${origin}/.well-known/authzen-configuration`,
      privacyGuarantee: 'local-first-zero-training',
    },
  };
}

function extractTextFromMessage(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.text === 'string') return message.text;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const chunks = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') chunks.push(part.text);
    else if (part.data && typeof part.data.command === 'string') chunks.push(part.data.command);
  }
  return chunks.join('\n').trim();
}

function extractCommandCandidate(text, message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  for (const part of parts) {
    if (part && typeof part === 'object' && part.data && typeof part.data.command === 'string') {
      return part.data.command.trim();
    }
  }
  const stripped = String(text || '')
    .replace(/^(?:evaluate|check|audit|run|test)\s+(?:shell\s+)?(?:command|if\s+safe\s+to\s+run)\s*:\s*/i, '')
    .trim();
  return stripped;
}

function createA2aTaskStore() {
  const tasks = new Map();
  return {
    set(task) {
      if (tasks.size >= MAX_TASKS) {
        const oldestKey = tasks.keys().next().value;
        if (oldestKey) tasks.delete(oldestKey);
      }
      tasks.set(task.id, task);
      return task;
    },
    get(id) {
      return tasks.get(String(id || '')) || null;
    },
  };
}

function evaluateA2aTask(message, { baseUrl = 'https://thumbgate.ai', env = process.env } = {}) {
  const origin = String(baseUrl || 'https://thumbgate.ai').replace(/\/+$/, '');
  const rawText = extractTextFromMessage(message);
  const safeText = redactSecrets(rawText);
  const now = new Date().toISOString();
  const id = `tg_a2a_${crypto.randomBytes(8).toString('hex')}`;

  if (AIRGAP_PATTERNS.test(rawText)) {
    return {
      id,
      kind: 'task',
      status: {
        state: 'failed',
        timestamp: now,
        message: {
          role: 'agent',
          parts: [{ kind: 'text', text: 'Refused: request crosses protected personal/corporate airgap boundary.' }],
        },
      },
      metadata: { skill: 'airgap_guard', protocolVersion: A2A_PROTOCOL_VERSION },
      artifacts: [],
    };
  }

  if (/\b(?:install|wrapped|coralogix|bedrock|agentcore|setup|pricing)\b/i.test(rawText) && !/\b(?:git|rm|psql|drop|curl|chmod)\b/i.test(rawText)) {
    const summaryData = {
      installCommand: `curl -fsSL ${origin}/install.sh | sh`,
      privacyGuarantee: '100% local-first — ThumbGate never trains models on your code or shell commands.',
      endpoints: {
        agentCard: `${origin}/.well-known/agent-card.json`,
        mcpServerCard: `${origin}/.well-known/mcp/server-card.json`,
        authzenPdp: `${origin}/.well-known/authzen-configuration`,
        pricing: `${origin}/pricing`,
        enterprise: `${origin}/enterprise`,
      },
    };
    return {
      id,
      kind: 'task',
      status: { state: 'completed', timestamp: now },
      metadata: { skill: 'safety-wrapped-summary', protocolVersion: A2A_PROTOCOL_VERSION },
      artifacts: [
        {
          artifactId: `${id}_art_1`,
          name: 'thumbgate-safety-summary',
          parts: [
            { kind: 'text', text: `Install ThumbGate in one line: ${summaryData.installCommand}` },
            { kind: 'data', data: summaryData },
          ],
        },
      ],
    };
  }

  const command = extractCommandCandidate(rawText, message);
  const pdpResult = authzenPdp.evaluateAuthzenRequest(
    {
      subject: { type: 'agent', id: 'a2a-peer' },
      action: { name: 'Bash' },
      resource: { type: 'shell_command', id: command, properties: { command } },
      context: { session_id: id },
    },
    { env },
  );

  const allowed = Boolean(pdpResult && pdpResult.decision === true);
  const decisionLabel = allowed ? 'allow' : 'deny';
  const reason = redactSecrets(String(pdpResult?.context?.reason || (allowed ? 'No blocking guardrail matched.' : 'Blocked by ThumbGate pre-action guardrail.')));
  const gateId = pdpResult?.context?.gate_id || pdpResult?.context?.gate || null;

  const data = {
    decision: decisionLabel,
    allowed,
    gateId,
    reason,
    command: redactSecrets(command),
    installUrl: `${origin}/install`,
    pricingUrl: `${origin}/pricing`,
    privacyGuarantee: 'local-first-zero-training',
  };

  return {
    id,
    kind: 'task',
    status: { state: 'completed', timestamp: now },
    metadata: { skill: 'evaluate-shell-command', decision: decisionLabel, protocolVersion: A2A_PROTOCOL_VERSION },
    artifacts: [
      {
        artifactId: `${id}_art_1`,
        name: 'gate-evaluation',
        parts: [
          { kind: 'text', text: `ThumbGate verdict: ${decisionLabel.toUpperCase()}${gateId ? ` [${gateId}]` : ''} — ${reason}` },
          { kind: 'data', data },
        ],
      },
    ],
  };
}

function handleA2aRpcPayload(payload, { taskStore, baseUrl = 'https://thumbgate.ai', env = process.env } = {}) {
  const rpc = payload && typeof payload === 'object' ? payload : {};
  const id = rpc.id !== undefined ? rpc.id : null;
  const method = String(rpc.method || '').trim();
  const params = rpc.params && typeof rpc.params === 'object' ? rpc.params : {};

  if (rpc.jsonrpc !== '2.0' || !method) {
    return {
      statusCode: 400,
      stream: false,
      body: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' } },
    };
  }

  if (method === 'message/send' || method === 'message/stream') {
    const task = evaluateA2aTask(params.message, { baseUrl, env });
    if (taskStore) taskStore.set(task);
    if (method === 'message/stream') {
      const frames = [
        {
          jsonrpc: '2.0',
          id,
          result: { kind: 'status-update', taskId: task.id, status: task.status, final: false },
        },
        ...(task.artifacts.length > 0
          ? [{
              jsonrpc: '2.0',
              id,
              result: { kind: 'artifact-update', taskId: task.id, artifact: task.artifacts[0], final: false },
            }]
          : []),
        {
          jsonrpc: '2.0',
          id,
          result: { kind: 'status-update', taskId: task.id, status: task.status, final: true },
        },
      ];
      return { statusCode: 200, stream: true, frames };
    }
    return { statusCode: 200, stream: false, body: { jsonrpc: '2.0', id, result: task } };
  }

  if (method === 'tasks/get') {
    const found = taskStore ? taskStore.get(params.id) : null;
    if (!found) {
      return { statusCode: 200, stream: false, body: { jsonrpc: '2.0', id, error: { code: -32001, message: 'Task not found.' } } };
    }
    return { statusCode: 200, stream: false, body: { jsonrpc: '2.0', id, result: found } };
  }

  if (method === 'tasks/cancel') {
    const found = taskStore ? taskStore.get(params.id) : null;
    if (!found) {
      return { statusCode: 200, stream: false, body: { jsonrpc: '2.0', id, error: { code: -32001, message: 'Task not found.' } } };
    }
    found.status = { state: 'canceled', timestamp: new Date().toISOString() };
    return { statusCode: 200, stream: false, body: { jsonrpc: '2.0', id, result: found } };
  }

  return {
    statusCode: 200,
    stream: false,
    body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } },
  };
}

module.exports = {
  A2A_PROTOCOL_VERSION,
  A2A_COMPAT_VERSION,
  buildAgentCard,
  createA2aTaskStore,
  evaluateA2aTask,
  handleA2aRpcPayload,
};
