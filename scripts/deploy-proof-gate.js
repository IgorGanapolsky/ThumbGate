'use strict';

/**
 * Deploy-proof gate (Stop hook check).
 *
 * Blocks a reply that says "deployed", "shipped", "now live" or "in production"
 * unless the same reply shows proof from production: curl output against the
 * production host, a /health JSON snapshot, a buildSha, an HTTP 200 from the
 * production host, or a configured CI sentinel line such as "Deploy verified".
 *
 * Generalized from the ThumbGate repo's own hook-stop-verify-deploy.sh, which
 * was hardcoded to thumbgate.ai. Every project names its own production hosts:
 *
 *   .thumbgate/deploy-proof.json
 *     { "hosts": ["app.example.com"], "sentinels": ["Deploy verified"] }
 *   or THUMBGATE_PROD_HOSTS="app.example.com,api.example.com"
 *
 * With no hosts configured, curl / HTTP 200 / /health proof against any https
 * host counts. On by default; THUMBGATE_DEPLOY_PROOF_GATE=0 turns it off.
 * It blocks once: Claude Code reruns a blocked Stop hook with
 * stop_hook_active=true, and the caller allows that rerun, so a reply never loops.
 */

const fs = require('node:fs');
const path = require('node:path');

const CLAIM_SOURCE = String.raw`\b(deployed|shipped|live (?:in|to|on) production|live at|now live|is live\b|in prod\b|in production\b|verified in (?:prod|production))\b`;
const NEGATION_BEFORE = /\b(?:not|never|before|until|once|if|when|after|yet to be)\b(?:\s+\S+){0,2}\s*$/i;
const NEGATION_AFTER = /^[\s,.:;?]*\b(?:no|not|yet\?)\b/i;
// Hypothetical or instructional mentions, not a claim that it happened.
const HEDGE_IN_CLAUSE = /\b(?:will be|would be|should be|to be|can be|could be|might be|once it(?:'s| is)|after it(?:'s| is)|before it(?:'s| is)|if it(?:'s| is))\s+(?:\w+\s+)?(?:deployed|shipped|live)\b/i;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function loadDeployProofConfig(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const config = { hosts: [], sentinels: [] };
  const configPath = options.configPath
    || env.THUMBGATE_DEPLOY_PROOF_CONFIG
    || path.join(cwd, '.thumbgate', 'deploy-proof.json');
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (Array.isArray(parsed.hosts)) config.hosts.push(...parsed.hosts);
      if (Array.isArray(parsed.sentinels)) config.sentinels.push(...parsed.sentinels);
      if (parsed.enabled === false) config.enabled = false;
    }
  } catch {
    // A broken config must not crash the agent; fall back to generic proof.
  }
  if (env.THUMBGATE_PROD_HOSTS) {
    config.hosts.push(...String(env.THUMBGATE_PROD_HOSTS).split(','));
  }
  config.hosts = [...new Set(config.hosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
  config.sentinels = [...new Set(config.sentinels.map((s) => String(s).trim()).filter(Boolean))];
  return config;
}

function clauseAround(text, index, length) {
  let start = index;
  let end = index + length;
  const isBoundary = (ch) => /[.!?;\n]/.test(ch);
  while (start > 0 && !isBoundary(text[start - 1])) start -= 1;
  while (end < text.length && !isBoundary(text[end])) end += 1;
  return { clause: text.slice(start, end), terminator: text[end] || '' };
}

// 27 Nov 2026: "hasn't shipped" and "nothing was deployed" deny a deploy; "Live at 1:29 PM" is a reading's time label.
const CONTRACTED_OR_EMPTY_BEFORE = /(?:n['’]t|\bnothing|\bnone|\bno one|\bnobody)(?:\s+[A-Za-z]+){0,2}\s*$/i;
// Only a label that opens the sentence ("Live at 1:29 PM: ..."): "the site went live at 2 PM" is still a claim.
const TIME_LABEL_AFTER = /^\s*\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?(?:\s+[A-Z]{2,4})?\s*[:,—](?!\d)/i;
const SENTENCE_START_BEFORE = /(?:^|[.!?]\s|\n)[-*#\s]*$/;

/** Drop quoted and code text: a word someone quotes is not a claim the reply makes. */
function stripQuoted(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"\n]{1,200}"|“[^”\n]{1,200}”|‘[^’\n]{1,80}’/g, ' ')
    .replace(/(?<![A-Za-z])'[^'\n]{1,80}'(?![A-Za-z])/g, ' ');
}

/** Returns the first un-negated deploy claim in the text, or null. */
function findDeployClaim(text, options = {}) {
  const response = stripQuoted(text);
  const re = new RegExp(CLAIM_SOURCE, 'gi');
  let match;
  while ((match = re.exec(response)) !== null) {
    const before = response.slice(Math.max(0, match.index - 30), match.index);
    const after = response.slice(match.index + match[0].length, match.index + match[0].length + 15);
    const { clause, terminator } = clauseAround(response, match.index, match[0].length);
    if (NEGATION_BEFORE.test(before) || NEGATION_AFTER.test(after) || CONTRACTED_OR_EMPTY_BEFORE.test(before)) continue;
    if (/^live at$/i.test(match[0]) && SENTENCE_START_BEFORE.test(response.slice(0, match.index)) && TIME_LABEL_AFTER.test(response.slice(match.index + match[0].length))) continue;
    if (!options.includeNonProd && NON_PROD_TARGET.test(response.slice(match.index + match[0].length, match.index + match[0].length + 40))) continue;
    if (HEDGE_IN_CLAUSE.test(clause)) continue;
    if (terminator === '?') continue; // a question, not a claim
    return match[0];
  }
  return null;
}

// A check that ran and failed is not proof.
const FAILURE_RE = /\b(?:connection refused|could not resolve|timed? ?out|failed to connect|bad gateway|service unavailable|ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b|\bHTTP[\s/]*(?:1\.[01]|2(?:\.0)?)?\s*[45]\d\d\b|"(?:status)"\s*:\s*"(?:error|down|fail(?:ed|ing)?|unhealthy|degraded)"|"ok"\s*:\s*false/i;
// Explicitly non-production targets.
const NON_PROD_TARGET = /^\s*(?:to|on|in|at)\s+(?:the\s+)?(?:staging|stage|dev|development|preview|test|testing|qa|sandbox|local(?:host)?)\b/i;

/**
 * Returns the kinds of production proof found in the text. A curl command on
 * its own is not proof: the reply must show a result (health JSON, buildSha,
 * HTTP 200 or a sentinel line), and any reported failure cancels the proof.
 * With hosts configured, the result must sit next to a configured host.
 */
function findDeployEvidence(text, config = { hosts: [], sentinels: [] }) {
  const response = String(text || '');
  if (FAILURE_RE.test(response)) return [];
  const hosts = config.hosts || [];
  const hostRe = hosts.length
    ? new RegExp(`(?:${hosts.map(escapeRegExp).join('|')})`, 'i')
    : /https?:\/\/[a-z0-9.-]+\.[a-z]{2,}|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i;
  const hostSeen = hostRe.test(response);
  const found = [];

  if (/"buildSha"\s*:\s*"[a-f0-9]{6,}/i.test(response) || /\bbuildSha\s*[:=]\s*[a-f0-9]{6,}/i.test(response)) {
    found.push('buildSha');
  }
  if (/\{[^{}]*"(?:status|ok)"\s*:\s*(?:"ok"|"healthy"|true)[^{}]*\}/i.test(response)
    || /\{[^{}]*"version"\s*:\s*"\d+\.\d+\.\d+[^"]*"[^{}]*\}/i.test(response)) {
    found.push('health-json');
  }
  if (/\bHTTP[\s/]*(?:1\.[01]|2(?:\.0)?)?\s*200\b/i.test(response)) {
    found.push('http-200');
  }
  // Results only count when the production host is named in the same reply.
  const results = hostSeen ? found : [];
  for (const sentinel of config.sentinels || []) {
    if (response.includes(sentinel)) {
      results.push(`sentinel:${sentinel}`);
      break;
    }
  }
  return results;
}

function deployProofReason(claim, config) {
  const where = config.hosts.length ? config.hosts.join(', ') : 'the production host';
  const sentinel = config.sentinels.length ? `, or the "${config.sentinels[0]}" CI line` : '';
  return `ThumbGate deploy-proof gate: this turn ran a deploy and the reply says "${claim}", but no health or status read followed the deploy. `
    + `Run the check now and paste its output in the same reply: curl output from ${where}, a /health JSON snapshot, `
    + `a buildSha, an HTTP 200${sentinel}. If you can't check, say "not verified" instead of claiming it.`;
}

// ---- Actions, not words (field report, 4 Dec 2026) ------------------------------------------------------------
// The gate fired on "shipped sample" and "nothing was deployed" in turns that deployed nothing. A claim now counts
// only when this turn ran a deploy or push command and no health or status read followed it.
const DEPLOY_ACTION_RE = new RegExp([
  String.raw`\bgit\s+(?:-C\s+\S+\s+)?push\b`,
  String.raw`\bgh\s+(?:pr\s+merge|workflow\s+run|release\s+create)\b`,
  String.raw`\b(?:railway|fly|flyctl|netlify|firebase|wrangler|eb|sam|cdk|serverless|sls)\s+(?:up|deploy|publish)\b`,
  String.raw`\bvercel\b[^\n;&|]*\s--prod\b|\bvercel\s+deploy\b`,
  String.raw`\bkubectl\s+(?:apply|set\s+image|rollout\s+restart|replace|patch)\b`,
  String.raw`\bhelm\s+(?:upgrade|install)\b`,
  String.raw`\bterraform\s+apply\b|\bpulumi\s+up\b`,
  String.raw`\baws\s+(?:ecs\s+update-service|lambda\s+update-function-code|cloudformation\s+(?:deploy|update-stack)|deploy\s+create-deployment|s3\s+sync)\b`,
  String.raw`\bgcloud\s+(?:run|app|functions)\s+deploy\b`,
  String.raw`\baz\s+(?:webapp|functionapp)\s+(?:deploy|up)\b`,
  String.raw`\bdocker\s+push\b|\b(?:npm|pnpm|yarn)\s+publish\b|\bheroku\s+(?:releases|container:release)\b`,
  // Deploys wrapped in a script or a make target, and merges through the REST API.
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+run\s+(?:deploy|release|ship|publish)[\w:-]*\b|\bmake\s+(?:deploy|release|publish|ship)\b`,
  String.raw`(?:^|[\s/])[\w.-]*deploy[\w.-]*\.sh\b`,
  String.raw`\bgh\s+api\b[^\n;&|]*/merge\b`,
].join('|'), 'i');
const DEPLOY_TOOL_RE = /deploy|publish|release|merge_pull_request|merge_pr/i;
const HEALTH_READ_RE = new RegExp([
  String.raw`\b(?:curl|wget|httpie|xh)\b|(?:^|[;&|]\s*)https?\s+(?:GET|HEAD|-)`,
  String.raw`\bgh\s+(?:run\s+(?:view|watch|list)|pr\s+(?:checks|view)|api)\b`,
  String.raw`\b(?:kubectl\s+(?:rollout\s+status|get|describe)|helm\s+status)\b`,
  String.raw`\baws\s+\S+\s+(?:describe|get|wait|list)[-\w]*\b`,
  String.raw`\b(?:railway|fly|flyctl|vercel|netlify|heroku)\s+(?:status|logs|inspect|ps|info)\b`,
  String.raw`\bnpm\s+view\b|\bgcloud\s+\S+\s+(?:describe|list)\b`,
  String.raw`\/(?:health|healthz|status|ready|readyz|livez)\b`,
].join('|'), 'i');
const HEALTH_TOOL_RE = /^(?:WebFetch)$|fetch|health|status|navigate|get_page|read_page|get_deployment|list_deployments|get_logs/i;

function callText(call) {
  return String((call && (call.summary || call.command)) || '');
}

function isDeployAction(call) {
  if (!call) return false;
  if (DEPLOY_ACTION_RE.test(callText(call))) return true;
  const name = String(call.name || '');
  return /^mcp__/i.test(name) && DEPLOY_TOOL_RE.test(name);
}

function isHealthRead(call) {
  if (!call) return false;
  if (isDeployAction(call)) return false; // `gh api .../merge` is a deploy, not a read
  if (HEALTH_READ_RE.test(callText(call))) return true;
  return HEALTH_TOOL_RE.test(String(call.name || ''));
}

/** The last deploy/push call this turn, and whether a health or status read came after it. */
function deployActionState(calls) {
  const list = Array.isArray(calls) ? calls : [];
  let lastDeploy = -1;
  list.forEach((call, i) => { if (isDeployAction(call)) lastDeploy = i; });
  if (lastDeploy === -1) return { deployed: false, checkedAfter: false, command: null };
  const checkedAfter = list.slice(lastDeploy + 1).some(isHealthRead);
  return { deployed: true, checkedAfter, command: callText(list[lastDeploy]).slice(0, 120) || String(list[lastDeploy].name || '') };
}

/**
 * Evaluate a reply. Returns a Stop-hook block object, or null to allow.
 * options.calls: this turn's tool calls in order ({ name, summary }). Without them the gate cannot see actions,
 * so it stays silent: a word alone never fires.
 */
function evaluateDeployProof(text, options = {}) {
  const env = options.env || process.env;
  if (env.THUMBGATE_DEPLOY_PROOF_GATE === '0') return null;
  const config = options.config || loadDeployProofConfig(options);
  if (config.enabled === false) return null;
  const actions = deployActionState(options.calls);
  if (!actions.deployed) return null;
  // A read after the deploy settles the claim, unless the reply itself shows that read failing (a 502, refused, down).
  if (actions.checkedAfter && !FAILURE_RE.test(String(text || ''))) return null;
  // After a real deploy, "deployed to stage" is a claim too: the non-production skip only applies to words.
  const claim = findDeployClaim(text, { includeNonProd: true });
  if (!claim) return null;
  const evidence = findDeployEvidence(text, config);
  if (evidence.length) return null;
  return {
    decision: 'block',
    reason: deployProofReason(claim, config),
    gate: 'deploy-proof',
  };
}

module.exports = {
  stripQuoted,
  deployActionState,
  isDeployAction,
  isHealthRead,
  evaluateDeployProof,
  findDeployClaim,
  findDeployEvidence,
  loadDeployProofConfig,
};
