'use strict';

/**
 * WebMCP instrumentation for the hosted ThumbGate product pages (Chrome 149+
 * WebMCP Origin Trial: document.modelContext with navigator.modelContext fallback).
 *
 * Policy (enforced by src/webmcp-governance.js + tests/webmcp-governance.test.js):
 *  - READ-ONLY tools only, each declaring annotations.readOnlyHint: true.
 *  - No checkout/payment/subscription tools; checkout stays human-only and
 *    carries no tool attributes. An agent can learn about ThumbGate here; a
 *    human completes any purchase.
 *  - Feature-detected: browsers without modelContext are a no-op.
 */
(function registerThumbGateTools() {
  var ctx = (typeof document !== 'undefined' && document.modelContext)
    || (typeof navigator !== 'undefined' && navigator.modelContext);
  if (!ctx || typeof ctx.registerTool !== 'function') return;

  var noInput = { type: 'object', properties: {} };

  var INSTALL_GUIDE = {
    claude: {
      agent: 'Claude Code',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init',
      verify: 'thumbgate doctor',
      enforcement: 'PreToolUse hard-block + UserPromptSubmit thumbs capture',
    },
    kiro: {
      agent: 'Amazon Kiro',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init --agent kiro',
      verify: 'thumbgate doctor',
      enforcement: 'Kiro V3 preToolUse hard-block + promptSubmit thumbs capture (project or ~/.kiro)',
    },
    codex: {
      agent: 'OpenAI Codex CLI',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init --agent codex',
      verify: 'thumbgate doctor',
      enforcement: 'PreToolUse hooks + MCP',
    },
    gemini: {
      agent: 'Gemini CLI / Antigravity',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init --agent gemini',
      verify: 'thumbgate doctor',
      enforcement: 'PreToolUse hooks + MCP',
    },
    cursor: {
      agent: 'Cursor',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init --agent cursor',
      verify: 'thumbgate doctor',
      enforcement: 'Pre-execution shell gate + MCP',
    },
    grok: {
      agent: 'Grok Build',
      install: 'curl -fsSL https://thumbgate.ai/install.sh | sh && thumbgate init --agent grok',
      verify: 'thumbgate doctor',
      enforcement: 'Pre-action hook + MCP',
    },
  };

  ctx.registerTool({
    name: 'thumbgate_get_product_overview',
    description: 'What ThumbGate is: the guardrail that learns your rules from your thumbs-downs. Blocks destructive commands and secret leaks out of the box and turns corrections into PreToolUse checks. Returns canonical install and doc links.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        product: 'ThumbGate',
        positioning: 'The guardrail that learns your rules from your thumbs-downs.',
        install: 'curl -fsSL https://thumbgate.ai/install.sh | sh',
        installPage: 'https://thumbgate.ai/install',
        docs: 'https://thumbgate.ai/guide',
        pricing: 'https://thumbgate.ai/pricing',
        compareClaudeMd: 'https://thumbgate.ai/compare/claude-md',
        repository: 'https://github.com/IgorGanapolsky/ThumbGate',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_pricing_summary',
    description: 'Read-only summary of ThumbGate Free, Pro, Team, and Enterprise plans. Does not start any purchase; buying always requires a human on the pricing page.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        plans: {
          free: 'Free local PreToolUse gates + 7-day local Pro trial (no card required).',
          pro: '$19/month or $149/year for one developer (unlimited learned rules and recall).',
          team: '$24/user/month (2-seat minimum = $48/month after 14-day free trial) for shared team rules and hash-chained audit logs.',
          enterprise: 'Custom proposal (centralized policy, SSO, audit export).',
        },
        note: 'Agent-initiated purchase is not supported by design; hand off to a human on /pricing.',
        pricingPage: 'https://thumbgate.ai/pricing',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_service_health',
    description: 'Read-only live health of the hosted ThumbGate service: status, version, build SHA, and active checkout price verification.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function (_input, opts) {
      var signal = opts && opts.signal;
      return fetch('/health', { signal: signal }).then(function (res) {
        return res.text();
      });
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_install_instructions',
    description: 'Read-only setup commands, verification step, and enforcement mode for a supported coding agent (claude, kiro, codex, gemini, cursor, grok).',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['claude', 'kiro', 'codex', 'gemini', 'cursor', 'grok'],
          description: 'Coding agent identifier (defaults to claude when omitted).',
        },
      },
    },
    annotations: { readOnlyHint: true },
    execute: function (input) {
      var key = String((input && input.agent) || 'claude').toLowerCase();
      var guide = INSTALL_GUIDE[key] || INSTALL_GUIDE.claude;
      return Promise.resolve(JSON.stringify({
        selected: key,
        guide: guide,
        installPage: 'https://thumbgate.ai/install',
        uninstall: 'thumbgate uninstall',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_default_gates',
    description: 'Read-only inventory of what ThumbGate hard-blocks out of the box vs what it learns from thumbs-downs, plus MCP pinning and repo security scanning commands.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        defaultHardBlocks: [
          'git push --force / destructive branch rewrites',
          'rm -rf home/root and destructive filesystem wipes',
          'DROP DATABASE / DROP TABLE / terraform destroy / kubectl delete namespace',
          'secret exfiltration (literal keys, .env reads/leaks, canary decoy files)',
          'self-protection against modifying or removing ThumbGate hooks',
        ],
        proactiveScanners: {
          mcpPinning: 'thumbgate mcp-pin && thumbgate mcp-pin --check (OWASP ASI04 schema drift & tool-poisoning detection)',
          repoScan: 'thumbgate scan (fail-open hooks, unenforced CLAUDE.md rules, CVE-2026-21852 API base-URL overrides, CVE-2025-59536 repo hooks, ASI01 rules injection)',
        },
        learningLoop: 'Typed thumbs-down or correction becomes a persistent local rule enforced before future matching tool calls.',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_discovery_links',
    description: 'Read-only directory of ThumbGate machine-readable discovery endpoints for AI agents (llms.txt, OpenAPI, MCP server card, sitemap, GitHub).',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        llmsTxt: 'https://thumbgate.ai/llms.txt',
        openApiJson: 'https://thumbgate.ai/openapi.json',
        mcpServerCard: 'https://thumbgate.ai/.well-known/mcp/server-card.json',
        sitemap: 'https://thumbgate.ai/sitemap.xml',
        health: 'https://thumbgate.ai/health',
        github: 'https://github.com/IgorGanapolsky/ThumbGate',
      }));
    },
  });
})();
