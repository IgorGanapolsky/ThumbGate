'use strict';

/**
 * WebMCP instrumentation for the hosted ThumbGate product pages (Chrome
 * origin trial; API reference verified 2026-08-26:
 * document.modelContext.registerTool).
 *
 * Policy (enforced by src/webmcp-governance.js + tests/webmcp-governance.test.js):
 *  - READ-ONLY tools only, each declaring annotations.readOnlyHint: true.
 *  - No checkout/payment/subscription tools; the /go/diagnostic-pay form
 *    stays human-only and carries no tool attributes. An agent can learn
 *    about ThumbGate here; a human completes any purchase.
 *  - Feature-detected: browsers without document.modelContext are a no-op.
 */
// Chrome removed navigator.modelContext in 152, and execute() may return any
// JSON-serializable value: developer.chrome.com/docs/ai/webmcp (checked 2026-12-23).
(function registerThumbGateTools() {
  var ctx = typeof document !== 'undefined' && document.modelContext;
  if (!ctx || typeof ctx.registerTool !== 'function') return;

  var noInput = { type: 'object', properties: {} };

  var INSTALL = {
    'claude-code': 'claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate',
    'grok': "grok plugin install 'IgorGanapolsky/ThumbGate#plugins/cursor-marketplace' --trust",
    'other': '(d=$(mktemp -d /tmp/thumbgate.XXXXXXXX) && curl -fsSL https://thumbgate.ai/install.sh -o "$d/thumbgate-install.sh" && sh "$d/thumbgate-install.sh" && rm "$d/thumbgate-install.sh" && rmdir "$d") && thumbgate init --agent <name>',
  };

  ctx.registerTool({
    name: 'thumbgate_get_product_overview',
    description: 'What ThumbGate is: an infrastructure firewall for AI coding agents. Captures feedback, promotes it to memory, generates prevention rules, and blocks known-bad tool calls via PreToolUse hooks. Returns the Claude Code install command and key links.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        product: 'ThumbGate',
        summary: 'Infrastructure firewall for AI coding agents: feedback -> memory -> prevention rules -> PreToolUse enforcement.',
        install: INSTALL['claude-code'],
        installGuide: '/install.html',
        docs: '/guide.html',
        pricing: '/pricing.html',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_install_command',
    description: 'Read-only: the exact shell command to install ThumbGate for a given coding agent (claude-code, grok, or other agents such as codex, cursor, gemini, kiro). Returns the command and the page with check and remove steps. Does not run anything.',
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string', enum: ['claude-code', 'grok', 'other'], description: 'Coding agent to install for. Use other for codex, cursor, gemini, kiro and similar.' } },
    },
    annotations: { readOnlyHint: true },
    execute: function (input) {
      var asked = input && input.agent;
      var agent = Object.prototype.hasOwnProperty.call(INSTALL, asked) ? asked : 'claude-code';
      var out = { agent: agent, command: INSTALL[agent], guide: '/install.html' };
      if (agent === 'other') out.note = 'Replace <name> with codex, cursor, gemini, kiro and so on. Hooks need the --agent flag.';
      return Promise.resolve(JSON.stringify(out));
    },
  });

  var BLOCKS = [
    { id: 'force-push', action: 'block', byDefault: 'blocks', what: 'a forced git push, which rewrites remote history' },
    { id: 'protected-branch-push', action: 'block', byDefault: 'blocks', what: 'direct pushes to main, master or develop' },
    { id: 'git-reset-hard', action: 'block', byDefault: 'blocks', what: 'a hard git reset, which destroys uncommitted work' },
    { id: 'rm-rf-home-or-root', action: 'block', byDefault: 'blocks', what: 'broad recursive deletes against root, home or top-level home folders' },
    { id: 'db-drop-database-or-schema', action: 'block', byDefault: 'blocks', what: 'DROP DATABASE and DROP SCHEMA' },
    { id: 'terraform-destroy', action: 'block', byDefault: 'blocks', what: 'terraform destroy and apply -destroy' },
    { id: 'kubectl-bulk-delete', action: 'block', byDefault: 'blocks', what: 'kubectl delete in every form' },
    { id: 'secret-exfiltration', action: 'block', byDefault: 'blocks', what: 'commands that expose secrets, such as reading a .env file or posting it to a server' },
    { id: 'outbound-email-send', action: 'block', byDefault: 'warns', what: 'sending outbound email from an agent' },
    { id: 'production-deploy-approval', action: 'approve', byDefault: 'warns', what: 'production deploys; held for a human only in strict mode' },
  ];

  ctx.registerTool({
    name: 'thumbgate_list_blocked_actions',
    description: 'Read-only: a sample of agent tool calls ThumbGate checks, with gate ids. byDefault says whether a default install blocks the call or only warns; THUMBGATE_STRICT_ENFORCEMENT=1 makes the warnings block or hold. Not the full list.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        note: 'byDefault "warns" means the call is logged and allowed unless THUMBGATE_STRICT_ENFORCEMENT=1 is set.',
        gates: BLOCKS,
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_pricing_summary',
    description: 'Read-only pointer to ThumbGate plans. Does not start any purchase; buying always requires a human on the pricing page.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        note: 'Plans and current prices are listed on the pricing page. Agent-initiated purchase is not supported by design; hand off to a human.',
        pricingPage: '/pricing.html',
        openSource: 'Public code at https://github.com/IgorGanapolsky/ThumbGate',
      }));
    },
  });

  ctx.registerTool({
    name: 'thumbgate_get_service_health',
    description: 'Read-only live health of the hosted ThumbGate service: status, version, build.',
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
    name: 'thumbgate_get_discovery_links',
    description: 'Read-only list of ThumbGate machine-readable pages for agents: llms.txt, OpenAPI, MCP server card, sitemap, health and source.',
    inputSchema: noInput,
    annotations: { readOnlyHint: true },
    execute: function () {
      return Promise.resolve(JSON.stringify({
        llmsTxt: 'https://thumbgate.ai/llms.txt',
        openApi: 'https://thumbgate.ai/openapi.json',
        mcpServerCard: 'https://thumbgate.ai/.well-known/mcp/server-card.json',
        sitemap: 'https://thumbgate.ai/sitemap.xml',
        health: 'https://thumbgate.ai/health',
        source: 'https://github.com/IgorGanapolsky/ThumbGate',
      }));
    },
  });
})();
