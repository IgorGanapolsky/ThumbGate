#!/usr/bin/env node
// Hook: PreToolUse (matcher: every tool)
//
// Replaces the advisory-only hook-verify-before-done.sh with an enforcing
// PreToolUse hook that:
//
//   1. (Always) Preserves the curl-to-prod timestamp tracking used by the
//      Stop hook hook-stop-verify-deploy.sh.
//   2. (Always) Retrieves matching ThumbGate lessons for the about-to-run
//      tool call and injects them as additionalContext so the agent
//      receives them as top-level reminders, not stderr noise.
//   3. (Flag: THUMBGATE_HOOKS_ENFORCE=1) Blocks the tool call with
//      decision:"block" when a matched lesson carries highRiskTags that
//      overlap the command and risk score meets the threshold (default 5).
//   4. (Flag: THUMBGATE_AUTOGATE_PR_COMMITS=1) When the Bash command is a
//      `git commit` on a non-main branch, registers a "thread-resolution-
//      verified" claim_gate before allowing the commit through. Subsequent
//      tool calls must satisfy that gate.
//   5. (Always unless THUMBGATE_OBSERVED_FAILURES=off) Evaluates promoted
//      observed-failure patterns on Bash calls via scripts/observed-failure-learner.js:
//      emits pre-action reminders on allow, supports `# thumbgate:proceed`, and
//      enforces opt-in same-session retry deny when THUMBGATE_OBSERVED_FAILURE_BLOCK=1.
//
// Hook I/O contract (Claude Code):
//   stdin  : JSON { session_id, tool_name, tool_input, hook_event_name, cwd }
//   stdout : JSON { decision?, reason?, hookSpecificOutput? }
//   exit   : 0 always; blocking is signaled via decision:"block" in stdout.
//
// Advisory lesson/retrieval failures remain fail-open. The financial-control
// evaluator itself is fail-closed for every tool surface matched by the host.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PROD_URL = 'thumbgate-production.up.railway.app';
// Use the OS-assigned temp dir (per-user on macOS; /tmp on Linux) so the
// marker is not placed in a world-writable literal path. The companion
// bash hook scripts/hook-stop-verify-deploy.sh reads ${TMPDIR:-/tmp} so
// both resolve to the same location on each platform.
const VERIFICATION_MARKER = path.join(os.tmpdir(), '.thumbgate-last-deploy-verify');
const DEFAULT_RISK_THRESHOLD = 5;
const MAX_LESSONS = 3;
const MAX_LESSON_TEXT_LEN = 300;
const MAX_ACTION_CONTEXT_LEN = 512;
const MAX_WRITE_SNIPPET_LEN = 240;

// Uniform swallow function for best-effort side paths.
// The hook contract (see header) requires fail-open behavior: a bug in any
// sub-step (I/O, DB load, git probe, JSON parse) must never prevent the
// tool call from proceeding. Naming it makes every catch site explicit.
function failOpen(err) {
  // Expose through env flag for local debugging only; silent in production.
  if (process.env.THUMBGATE_HOOKS_DEBUG) {
    try {
      process.stderr.write(`[thumbgate-hook] fail-open: ${err?.message || String(err)}\n`);
    } catch {
      // stderr write itself failed; nothing further to do.
    }
  }
}

function readStdinSync() {
  try {
    const data = fs.readFileSync(0, 'utf8');
    if (!data?.trim()) return null;
    return JSON.parse(data);
  } catch (err) {
    failOpen(err);
    return null;
  }
}

function isTrueEnv(value) {
  if (!value) return false;
  const v = String(value).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function respond(output) {
  try {
    process.stdout.write(JSON.stringify(output || {}));
  } catch (err) {
    failOpen(err);
  }
  process.exit(0);
}

// Defer a baseline ask until later checks run so an independent denial still wins.
let pendingAsk = '';
let financialCheckPending = false;
function askOutput(additionalContext) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: pendingAsk, ...(additionalContext ? { additionalContext } : {}) } };
}

function allow() {
  respond(pendingAsk ? askOutput() : {});
}

// What the current call is, for the one-line block log (scripts/block-log.js).
const blockLogContext = { tool: '', toolInput: {}, sessionId: '', test: false };

function block(reason, personMessage) {
  try {
    const gate = (/\[GATE:([\w:.-]+)\]/.exec(String(reason)) || /^([a-z][\w-]{2,40}):\s/.exec(String(reason)) || [])[1] || 'plugin-hook';
    require('./block-log').appendBlockLine({ decision: 'block', gate, host: 'claude-plugin', tool: blockLogContext.tool, toolInput: blockLogContext.toolInput, reason, sessionId: blockLogContext.sessionId, test: blockLogContext.test });
  } catch (err) {
    failOpen(err);
  }
  respond({
    decision: 'block',
    reason,
    // A person-only line (an approve-once code) rides in systemMessage, which the host shows the person, not the model.
    ...(personMessage ? { systemMessage: String(personMessage) } : {}),
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

function allowWithContext(additionalContext) {
  if (pendingAsk) return respond(askOutput(additionalContext));
  respond({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext,
    },
  });
}

function trackCurlToProd(toolName, toolInput) {
  if (toolName !== 'Bash') return;
  const command = toolInput?.command || toolInput?.cmd || '';
  if (/curl\b[^\n]*\b/i.test(command) && command.includes(PROD_URL)) {
    try {
      fs.writeFileSync(VERIFICATION_MARKER, new Date().toISOString());
    } catch (err) {
      failOpen(err);
    }
  }
}

function extractActionContext(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (toolName === 'Bash') return String(toolInput.command || toolInput.cmd || '');
  if (toolName === 'Edit') {
    return [toolInput.file_path, toolInput.old_string, toolInput.new_string]
      .filter(Boolean)
      .join(' | ');
  }
  if (toolName === 'Write') {
    return [toolInput.file_path, String(toolInput.content || '').slice(0, MAX_WRITE_SNIPPET_LEN)]
      .filter(Boolean)
      .join(' | ');
  }
  return JSON.stringify(toolInput).slice(0, MAX_ACTION_CONTEXT_LEN);
}

function retrieveLessons(toolName, actionContext, options = {}) {
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const { retrieveWithRerankingSync } = require(path.join(pkgRoot, 'scripts', 'cross-encoder-reranker'));
    const results = retrieveWithRerankingSync(toolName, actionContext, {
      candidateCount: 20,
      maxResults: MAX_LESSONS,
      cwd: options.cwd,
      project: options.project,
    });
    return Array.isArray(results) ? results : [];
  } catch (err) {
    failOpen(err);
    return [];
  }
}

function getHighRiskTags() {
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const { getRiskSummary } = require(path.join(pkgRoot, 'scripts', 'risk-scorer'));
    const summary = getRiskSummary();
    if (!summary || !Array.isArray(summary.highRiskTags)) return [];
    return summary.highRiskTags;
  } catch (err) {
    failOpen(err);
    return [];
  }
}

function tagsForLesson(lesson) {
  if (!lesson) return [];
  const raw = lesson.tags || lesson.memory?.tags || [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (err) {
      failOpen(err);
    }
  }
  return [];
}

function buildRiskByTagMap(riskTagBuckets) {
  const riskByTag = new Map();
  for (const bucket of riskTagBuckets) {
    const key = bucket?.key || bucket?.tag;
    if (!key) continue;
    const score = Number(bucket.risk || bucket.score || bucket.riskScore || 0);
    if (Number.isFinite(score)) riskByTag.set(String(key), score);
  }
  return riskByTag;
}

function findBlockingRisk(lessons, threshold) {
  const riskTagBuckets = getHighRiskTags();
  if (riskTagBuckets.length === 0) return null;
  const riskByTag = buildRiskByTagMap(riskTagBuckets);
  for (const lesson of lessons) {
    for (const tag of tagsForLesson(lesson)) {
      const score = riskByTag.get(tag);
      if (typeof score === 'number' && score >= threshold) {
        return { tag, score, lesson };
      }
    }
  }
  return null;
}

// Resolve git to a vetted absolute path instead of relying on $PATH lookup.
// Falls back to bare 'git' only when none of the standard locations exist,
// so users with custom installs still work. Result is cached.
let cachedGitPath = null;
function resolveGitBinary() {
  if (cachedGitPath !== null) return cachedGitPath;
  const override = process.env.THUMBGATE_GIT_BIN;
  if (override) {
    cachedGitPath = override;
    return cachedGitPath;
  }
  const candidates = [
    '/usr/bin/git',
    '/usr/local/bin/git',
    '/opt/homebrew/bin/git',
    '/bin/git',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        cachedGitPath = candidate;
        return cachedGitPath;
      }
    } catch (err) {
      failOpen(err);
    }
  }
  cachedGitPath = 'git';
  return cachedGitPath;
}

function currentGitBranch() {
  try {
    // Safe: absolute binary path (no PATH lookup), fixed argv, no shell
    // interpolation, no user input. Only used to decide whether to
    // register a claim gate before allowing the commit through.
    return execFileSync(resolveGitBinary(), ['rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    failOpen(err);
    return '';
  }
}

function maybeRegisterPrCommitGate(toolName, toolInput) {
  if (toolName !== 'Bash') return null;
  if (!isTrueEnv(process.env.THUMBGATE_AUTOGATE_PR_COMMITS)) return null;
  const command = toolInput?.command || toolInput?.cmd || '';
  if (!/\bgit\s+commit\b/.test(command)) return null;
  const branch = currentGitBranch();
  if (!branch || branch === 'main' || branch === 'master') return null;
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const { registerClaimGate } = require(path.join(pkgRoot, 'scripts', 'gates-engine'));
    registerClaimGate(
      'thread-resolution-verified',
      ['gh_pr_view_threads'],
      `Before merging ${branch}, run 'gh pr view --json reviewThreads' and confirm 0 unresolved threads.`
    );
    return { branch, gate: 'thread-resolution-verified' };
  } catch (err) {
    failOpen(err);
    return null;
  }
}

function formatLessonsAsReminder(lessons, extras) {
  const lines = [
    '<system-reminder>',
    'ThumbGate retrieved prior lessons relevant to this tool call.',
    'REVIEW BEFORE PROCEEDING:',
  ];
  lessons.forEach((lesson, idx) => {
    const text = lesson.whatToChange || lesson.howToAvoid || lesson.content || lesson.title || '';
    if (!text) return;
    const tags = tagsForLesson(lesson);
    const tagSuffix = tags.length ? ` [${tags.slice(0, 4).join(', ')}]` : '';
    lines.push(`${idx + 1}. ${String(text).trim().slice(0, MAX_LESSON_TEXT_LEN)}${tagSuffix}`);
  });
  if (extras?.autogate) {
    lines.push(
      '',
      `ThumbGate auto-registered claim gate "${extras.autogate.gate}" on branch ${extras.autogate.branch}.`,
      'You MUST satisfy this gate (show gh pr view output with 0 unresolved threads) before merging.'
    );
  }
  const riskContext = summarizeActionRiskContext(extras?.toolName, extras?.toolInput, lessons);
  if (riskContext.surfaceSignals.length > 0) {
    lines.push('', `ACTION PROFILE: ${riskContext.surfaceSignals.join(' · ')}`);
  }
  if (riskContext.hotSignals.length > 0) {
    lines.push(`HOT RISK SIGNALS: ${riskContext.hotSignals.join(' · ')}`);
  }
  const saferMove = buildSaferNextMove(lessons);
  if (saferMove) {
    lines.push(`SAFER NEXT MOVE: ${saferMove}`);
  }
  lines.push('</system-reminder>');
  return lines.join('\n');
}

function summarizeActionRiskContext(toolName, toolInput, lessons) {
  const actionContext = extractActionContext(toolName, toolInput).toLowerCase();
  const surfaceSignals = [];
  if (toolName === 'Bash') {
    if (/\bgit\s+push\b/.test(actionContext)) surfaceSignals.push('remote git write');
    if (/\bgh\s+pr\s+(?:create|merge|close|edit|ready)\b/.test(actionContext)) surfaceSignals.push('pull-request mutation');
    if (/\b(?:npm|pnpm|yarn)\s+publish\b/.test(actionContext)) surfaceSignals.push('package publish');
    if (/\brm\s+-rf\b/.test(actionContext)) surfaceSignals.push('destructive shell');
  }
  if ((toolName === 'Edit' || toolName === 'Write') && /(^|\/)(agents\.md|claude(\.local)?\.md|gemini\.md|readme\.md|skill\.md)$|^config\/gates\//i.test(String(toolInput && toolInput.file_path || ''))) {
    surfaceSignals.push('protected policy file');
  }

  let summary = null;
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const { getRiskSummary } = require(path.join(pkgRoot, 'scripts', 'risk-scorer'));
    summary = getRiskSummary();
  } catch (err) {
    failOpen(err);
  }

  const lessonTags = new Set();
  for (const lesson of lessons || []) {
    for (const tag of tagsForLesson(lesson)) lessonTags.add(String(tag).toLowerCase());
  }

  const hotSignals = [];
  if (summary) {
    const highRiskTags = Array.isArray(summary.highRiskTags) ? summary.highRiskTags : [];
    for (const bucket of highRiskTags) {
      const key = String(bucket && bucket.key || '').toLowerCase();
      if (!key) continue;
      if (actionContext.includes(key) || lessonTags.has(key)) {
        hotSignals.push(`${key} (${Math.round(Number(bucket.riskRate || 0) * 100)}% risk)`);
      }
      if (hotSignals.length >= 2) break;
    }
    const highRiskDomains = Array.isArray(summary.highRiskDomains) ? summary.highRiskDomains : [];
    for (const bucket of highRiskDomains) {
      const key = String(bucket && bucket.key || '').toLowerCase();
      if (!key) continue;
      if ((key === 'git-workflow' && /\bgit\b|\bgh\s+pr\b/.test(actionContext))
        || (key === 'security' && /\bsecret|token|credential|key\b/.test(actionContext))
        || (key === 'testing' && /\btest|coverage|verify\b/.test(actionContext))) {
        hotSignals.push(`${key} domain (${Math.round(Number(bucket.riskRate || 0) * 100)}% risk)`);
      }
      if (hotSignals.length >= 3) break;
    }
  }

  return {
    surfaceSignals: [...new Set(surfaceSignals)].slice(0, 3),
    hotSignals: [...new Set(hotSignals)].slice(0, 3),
  };
}

function buildSaferNextMove(lessons) {
  for (const lesson of lessons || []) {
    const text = lesson && (lesson.whatToChange || lesson.howToAvoid || lesson.content || lesson.title);
    if (!text) continue;
    const safeText = String(text).trim().replace(/\s+/g, ' ');
    if (!safeText) continue;
    return safeText.slice(0, MAX_LESSON_TEXT_LEN);
  }
  return null;
}

function resolveEffectiveInput(rawToolInput) {
  if (rawToolInput) return rawToolInput;
  if (process.env.CLAUDE_TOOL_INPUT) {
    // Backward-compat: older hook convention used CLAUDE_TOOL_INPUT env string.
    return { command: process.env.CLAUDE_TOOL_INPUT };
  }
  return {};
}

function maybeBlockOnRisk(lessons) {
  if (!isTrueEnv(process.env.THUMBGATE_HOOKS_ENFORCE)) return null;

  // Bayes-optimal path: cost-weighted argmax over {block, allow} using a
  // loss matrix that can make a single `deploy-prod`-tagged lesson veto
  // the call on its own. Falls back transparently to the legacy threshold
  // rule when disabled or when the scorer has no signal yet.
  const bayesReason = maybeBlockViaBayesOptimal(lessons);
  if (bayesReason) return bayesReason;

  const rawThreshold = Number(process.env.THUMBGATE_HOOKS_ENFORCE_THRESHOLD || DEFAULT_RISK_THRESHOLD);
  const threshold = Number.isFinite(rawThreshold) ? rawThreshold : DEFAULT_RISK_THRESHOLD;
  const risk = findBlockingRisk(lessons, threshold);
  if (!risk) return null;
  return (
    `ThumbGate blocked: this action matches high-risk tag "${risk.tag}" (risk=${risk.score}). `
    + `Prior lesson: ${(risk.lesson.whatToChange || risk.lesson.title || '').toString().slice(0, MAX_WRITE_SNIPPET_LEN)}. `
    + `Set THUMBGATE_HOOKS_ENFORCE=0 to override after you have addressed the lesson.`
  );
}

// Bayes-optimal enforcement is opt-in today: set
// `THUMBGATE_HOOKS_BAYES_OPTIMAL=1` (or `bayesOptimalEnabled: true` in
// `config/enforcement.json`) to flip the decision rule from threshold-on-
// heuristic to cost-weighted argmax. The path is defensively fail-open: any
// exception inside the Bayes layer returns null and lets the legacy rule run.
function maybeBlockViaBayesOptimal(lessons) {
  try {
    if (!isBayesOptimalEnabled()) return null;

    const pkgRoot = path.resolve(__dirname, '..');
    const riskScorer = require(path.join(pkgRoot, 'scripts', 'risk-scorer'));
    const bayes = require(path.join(pkgRoot, 'scripts', 'bayes-optimal-gate'));

    const summary = riskScorer.getRiskSummary();
    if (!summary) return null;

    const rateMap = bayes.buildRiskRateMap(summary.highRiskTags);
    if (rateMap.size === 0) return null;

    const lossMatrix = bayes.loadLossMatrix();
    let worst = null;
    for (const lesson of lessons || []) {
      const tags = tagsForLesson(lesson);
      if (tags.length === 0) continue;
      const posterior = bayes.computeBayesPosterior({
        tags,
        riskByTag: rateMap,
        baseRate: summary.baseRate,
      });
      const decision = bayes.bayesOptimalDecision(posterior, tags, lossMatrix);
      if (decision.decision !== 'block') continue;
      const dominantTag = findDominantTag(tags, lossMatrix);
      const candidate = { lesson, tags, posterior, decision, dominantTag };
      if (!worst || decision.expectedLoss.allow > worst.decision.expectedLoss.allow) {
        worst = candidate;
      }
    }
    if (!worst) return null;

    const { lesson, dominantTag, posterior, decision } = worst;
    const lessonText = (lesson.whatToChange || lesson.title || '').toString().slice(0, MAX_WRITE_SNIPPET_LEN);
    return (
      `ThumbGate blocked (Bayes-optimal): P(harmful|tags) = ${posterior.pHarmful}; `
      + `dominant tag "${dominantTag}" — E[loss|allow]=${decision.expectedLoss.allow} vs E[loss|block]=${decision.expectedLoss.block}. `
      + `Prior lesson: ${lessonText}. `
      + `Override via THUMBGATE_HOOKS_BAYES_OPTIMAL=0 or adjust config/enforcement.json.`
    );
  } catch (err) {
    failOpen(err);
    return null;
  }
}

function isBayesOptimalEnabled() {
  if (process.env.THUMBGATE_HOOKS_BAYES_OPTIMAL !== undefined) {
    return isTrueEnv(process.env.THUMBGATE_HOOKS_BAYES_OPTIMAL);
  }
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const configPath = path.join(pkgRoot, 'config', 'enforcement.json');
    if (!fs.existsSync(configPath)) return false;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return Boolean(raw?.bayesOptimalEnabled);
  } catch (err) {
    failOpen(err);
    return false;
  }
}

// Pick the tag whose false-allow cost dominates the decision, for the
// operator-facing block message. When nothing overrides `default`, we
// just return the first normalized tag so the reason stays explainable.
function findDominantTag(tags, lossMatrix) {
  let best = { tag: null, cost: -Infinity };
  for (const tag of tags || []) {
    const key = String(tag || '').trim().toLowerCase();
    if (!key) continue;
    const cost = Number(lossMatrix?.falseAllow?.[key]);
    if (Number.isFinite(cost) && cost > best.cost) {
      best = { tag: key, cost };
    }
  }
  if (best.tag) return best.tag;
  for (const tag of tags || []) {
    const key = String(tag || '').trim().toLowerCase();
    if (key) return key;
  }
  return '(unknown)';
}

const { selfProtectionTarget, evaluateSelfProtection } = require('./self-protection');
const { finalizeFinancialAuthorization, runHardFloor } = require('./gates-engine');
const {
  detectEconomicAction,
  getFinancialControlRuntimeOptions,
} = require('./financial-control-plane');

function pairedWithGateCheck(argv = process.argv, env = process.env) {
  if (argv.includes('--with-gate-check')) return true;
  if (env.THUMBGATE_HOOK_PAIRED === '1') return true;
  const pluginRoot = env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) return false;
  try { return fs.realpathSync(pluginRoot) === fs.realpathSync(path.resolve(__dirname, '..')); } catch { return false; }
}

/** Declarative block gates, then the security baseline: { decision: 'deny'|'ask', reason } or null. Never throws. */
function settingsOnlyFloor(toolName, toolInput, input = {}, checked = false) {
  const payload = { tool_name: toolName, tool_input: toolInput || {}, ...(input.cwd ? { cwd: input.cwd } : {}), session_id: input.session_id || input.sessionId || '' };
  try {
    const gates = require('./gates-engine');
    // Rechecking a single-use secret grant on a reduced payload would discard the call identity.
    const hit = checked ? gates.evaluateDeclarativeBlocks(payload)
      : gates.evaluateBlockingFloor(payload, { skipFinancial: true });
    if (hit && hit.decision === 'deny') {
      const msg = String(hit.message || 'Blocked by a ThumbGate gate.');
      return { decision: 'deny', reason: /\[GATE:/.test(msg) ? msg : '[GATE:' + (hit.gate || 'thumbgate') + '] ' + msg };
    }
    const systemHit = gates.applyEnforcementPosture(gates.evaluateTaskScopeSystemGate(toolName, gates.loadGovernanceState()));
    if (systemHit && systemHit.decision === 'deny') {
      return { decision: 'deny', reason: '[GATE:' + systemHit.gate + '] ' + String(systemHit.message || 'Blocked by the task scope.') };
    }
  } catch (err) {
    failOpen(err);
  }
  try {
    const rawMcpInput = /^mcp__/i.test(String(toolName || ''))
      ? (input.tool_input ?? input.toolInput ?? toolInput)
      : toolInput;
    const basePayload = {
      tool_name: toolName,
      tool_input: rawMcpInput || {},
      ...(input.cwd ? { cwd: input.cwd } : {}),
      session_id: input.session_id,
      sessionId: input.sessionId,
      conversation_id: input.conversation_id,
      conversationId: input.conversationId,
      session: input.session,
    };
    const base = require('./security-baseline').evaluateSecurityBaseline(basePayload, { env: process.env });
    if (base && base.top && (base.decision === 'deny' || base.decision === 'ask')) {
      return { decision: base.decision, reason: '[GATE:' + base.top.gate + '] ' + base.top.message + ' (security baseline; policy pack v1)' };
    }
  } catch (err) {
    failOpen(err);
  }
  return null;
}

function main() {
  const input = readStdinSync() || {};
  const resolvedInput = resolveEffectiveInput(input.tool_input ?? input.toolInput ?? null);
  const { toolName, toolInput: effectiveInput } = require('./harness-tool-names').canonicalizeToolCall(
    input.tool_name || input.toolName || process.env.CLAUDE_TOOL_NAME || '',
    resolvedInput
  );
  blockLogContext.tool = toolName;
  blockLogContext.toolInput = effectiveInput;
  blockLogContext.sessionId = input.session_id || input.sessionId || '';
  blockLogContext.test = input.test === true || input.thumbgate_test === true;
  // A read-like call may still carry explicit economic metadata.
  financialCheckPending = true;
  const economicAction = detectEconomicAction(toolName, effectiveInput);
  financialCheckPending = economicAction;
  try {
    const fast = economicAction ? null : require('./read-only-fast-path').decideReadOnly({ ...input, tool_name: toolName, tool_input: effectiveInput });
    if (fast !== null) {
      // Read-only is not harmless on its own (gh auth token, printenv, a keychain read): settings-only, the baseline still runs.
      if (!pairedWithGateCheck()) {
        const verdict = settingsOnlyFloor(toolName, effectiveInput, input);
        if (verdict && verdict.decision === 'deny') return block(verdict.reason);
        if (verdict && verdict.decision === 'ask') pendingAsk = verdict.reason;
      }
      return allow();
    }
  } catch (err) {
    failOpen(err);
  }

  // Legacy model-token spend tracking remains advisory because a stale
  // budget-state.json once blocked every Bash/Edit/Write call, including the
  // repair path (self-lockout, 2026-07-07). Provider purchases and other
  // economic mutations are separate: the financial-control hard floor below
  // is fail-closed and cannot be bypassed by this advisory accounting path.
  try {
    const pkgRoot = path.resolve(__dirname, '..');
    const { addSpend } = require(path.join(pkgRoot, 'scripts', 'budget-guard'));
    addSpend({
      amountUsd: 0.015, // ~$0.015 per tool call model turn
      source: 'pre-tool-use',
      note: `${toolName}`
    });
  } catch (err) {
    failOpen(err);
  }

  try {
    trackCurlToProd(toolName, effectiveInput);
  } catch (err) {
    failOpen(err);
  }

  // The plugin hook and `thumbgate gate-check` share one hard-floor evaluator.
  // Environment bypasses may skip advisory gates, but not secrets, critical
  // security findings, or changes that disable the guardrail itself.
  let hardFloorChecked = false;
  let hardFloorOutput;
  try {
    hardFloorOutput = runHardFloor(
      {
        tool_name: toolName,
        tool_input: effectiveInput,
        session_id: input.session_id || input.sessionId || '',
        tool_use_id: input.tool_use_id || input.toolUseId || '',
        // Claude Code payload fields: with CLAUDECODE=1 they mark a person-run session (scripts/secret-approve-once.js).
        ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
        ...(input.transcript_path ? { transcript_path: input.transcript_path } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        // This hook forwards only refusals, so the hard floor must not answer "ask" here (it would fall through).
        thumbgate_plugin_hook: true,
        agent_id: input.agent_id || input.agentId || '',
        conversation_id: input.conversation_id || input.conversationId || '',
      },
      getFinancialControlRuntimeOptions()
    );
    hardFloorChecked = hardFloorOutput === null;
  } catch (error) {
    if (economicAction) {
      return block(`financial-control unavailable; economic action denied: ${error.message}`);
    }
    failOpen(error);
  }
  if (hardFloorOutput) {
    try {
      const parsed = JSON.parse(hardFloorOutput);
      hardFloorChecked = true;
      const hook = parsed.hookSpecificOutput || {};
      if (hook.permissionDecision === 'deny') {
        if (parsed.continue === false) {
          process.stdout.write(hardFloorOutput.endsWith('\n') ? hardFloorOutput : `${hardFloorOutput}\n`);
          process.exit(0);
        }
        return block(hook.permissionDecisionReason || 'ThumbGate hard floor denied this action.', parsed.systemMessage);
      }
    } catch (err) {
      if (economicAction) {
        return block(`financial-control returned an invalid decision; economic action denied: ${err.message}`);
      }
      failOpen(err);
    }
  }

  // In standalone settings this hook also owns the declarative gates and baseline.
  // It also owns the contact guard's advice and send record, which gate-check gives a paired hook.
  let standaloneContact = null;
  if (!pairedWithGateCheck()) {
    const verdict = settingsOnlyFloor(toolName, effectiveInput, input, hardFloorChecked);
    if (verdict && verdict.decision === 'deny') return block(verdict.reason);
    if (verdict && verdict.decision === 'ask') pendingAsk = verdict.reason;
    // The whole hook input, so the guard sees the same agent identity (session_id or conversation_id) and workspace as the hard floor.
    standaloneContact = { ...input, conversation_id: input.conversation_id || input.conversationId, tool_name: toolName, tool_input: effectiveInput };
  }

  try {
    const { evaluateEmailStrategyPretool } = require('./email-strategy-pretool');
    const strategy = evaluateEmailStrategyPretool({ toolName, toolInput: effectiveInput });
    if (strategy && strategy.ok === false && isTrueEnv(process.env.THUMBGATE_HOOKS_ENFORCE)) {
      return block(`email-strategy: ${(strategy.blockers || []).join('; ')}`);
    }
  } catch (err) {
    failOpen(err);
  }

  const actionContext = extractActionContext(toolName, effectiveInput);
  const hookCwd = input.cwd || process.cwd();
  if (input.cwd) require('./feedback-paths').noteActiveProject(input.cwd);
  const { resolveProjectFromCwd } = require('./project-scope');
  const { selectInjectableLessons, formatInjectableReminder } = require('./lesson-hook-relevance');
  const hookProject = resolveProjectFromCwd(hookCwd);
  // Lessons go in once per prompt, not before every tool call; THUMBGATE_HOOK_LESSONS=1 restores per-call lessons.
  const retrieved = isTrueEnv(process.env.THUMBGATE_HOOK_LESSONS)
    ? retrieveLessons(toolName, actionContext, { cwd: hookCwd, project: hookProject })
    : [];
  const lessons = selectInjectableLessons(retrieved, {
    toolName,
    actionContext,
    project: hookProject && hookProject.projectId ? hookProject.projectId : hookProject,
    sessionId: input.session_id || input.sessionId || '',
  });

  try {
    const { evaluatePreToolUse } = require('./token-shunt-honesty');
    const shunt = evaluatePreToolUse({
      toolName,
      toolInput: effectiveInput,
      cwd: input.cwd || process.cwd(),
    });
    if (shunt && shunt.ok === false) {
      return block(`token-shunt: ${shunt.reason}`);
    }
  } catch (err) {
    failOpen(err);
  }

  try {
    const { evaluateReliefSeekingAction } = require('./model-distress-detector');
    const distressEval = evaluateReliefSeekingAction({
      toolName,
      toolInput: effectiveInput,
    });
    if (distressEval && distressEval.decision === 'BLOCK') {
      return block(`model-distress: ${distressEval.violation || 'destructive relief-seeking behavior interdicted'}`);
    }
  } catch (err) {
    failOpen(err);
  }

  try {
    const { evaluateSirenToolCall, SIREN_MCP_TOOLS } = require('./siren-mcp-governance');
    const normalizedToolName = toolName.replace(/^(?:mcp__)?(?:siren|mysiren)[._]+/i, '');
    if (SIREN_MCP_TOOLS[normalizedToolName] || SIREN_MCP_TOOLS[toolName]) {
      const sirenTarget = SIREN_MCP_TOOLS[normalizedToolName] ? normalizedToolName : toolName;
      const sirenResult = evaluateSirenToolCall(sirenTarget, effectiveInput || {}, {
        strict: process.env.THUMBGATE_HOOKS_ENFORCE === '1',
      });
      if (sirenResult && !sirenResult.allowed) {
        return block(`siren-governance: ${sirenResult.reasons.join('; ')}`);
      }
    }
  } catch (err) {
    failOpen(err);
  }

  try {
    // Schema layer: malformed MCP arguments, checked only when the inputSchema is known locally.
    const { checkMcpToolInput, recordSchemaDenial } = require('./tool-contract-validator');
    const schemaCheck = checkMcpToolInput(toolName, resolvedInput);
    if (schemaCheck.checked && !schemaCheck.valid) {
      const reason = `[GATE:schema] ${toolName} arguments do not match its inputSchema: ${schemaCheck.errors.slice(0, 3).join('; ')}`;
      if (isTrueEnv(process.env.THUMBGATE_STRICT_ENFORCEMENT)) { recordSchemaDenial(toolName); return block(reason); }
      process.stderr.write(`${reason} (warn mode; THUMBGATE_STRICT_ENFORCEMENT=1 denies)\n`);
    }
  } catch (err) {
    failOpen(err);
  }

  try {
    const { evaluateVulnerabilityRisk } = require('./vulnerability-pre-action-diode');
    const isShell = ['bash', 'shell', 'exec', 'run_command', 'terminal'].includes(toolName.toLowerCase());
    const command = effectiveInput.command || effectiveInput.cmd || (isShell ? effectiveInput.input : null);
    if (command && typeof command === 'string') {
      const vulnResult = evaluateVulnerabilityRisk({ toolName, command });
      if (vulnResult && vulnResult.verdict === 'block') {
        return block(`vulnerability-diode: ${vulnResult.reason}`);
      }
    }
  } catch (err) {
    failOpen(err);
  }

  const blockReason = maybeBlockOnRisk(lessons);
  if (blockReason) return block(blockReason);

  // Autonomous zero-thumb failure learner: evaluate read-only first so a downstream financial
  // block or user-declined ask never mutates reminder/override counters.
  let observedEval = null;
  try {
    observedEval = require('./observed-failure-learner').evaluate({
      tool_name: toolName,
      tool_input: effectiveInput,
      session_id: input.session_id || input.sessionId || input.conversation_id || input.conversationId || '',
    }, { dryRun: true });
    if (observedEval && observedEval.deny) {
      const reason = observedEval.message
        ? `[GATE:observed-failure] ${observedEval.message}`
        : '[GATE:observed-failure] Repeated failing command blocked.';
      return block(reason);
    }
  } catch (err) {
    failOpen(err);
  }

  // Consume the reservation once before prompting. Preserve the current page until navigation is allowed.
  let financialAuthorization;
  try {
    financialAuthorization = finalizeFinancialAuthorization({
      tool_name: toolName,
      tool_input: effectiveInput,
    }, { navigationPending: Boolean(pendingAsk) });
  } catch (error) {
    if (economicAction) {
      return block(`financial-control authorization failed; economic action denied: ${error.message}`);
    }
    failOpen(error);
  }
  if (financialAuthorization?.decision === 'deny') {
    return block(financialAuthorization.message || 'ThumbGate financial control denied this action.');
  }

  financialCheckPending = false;
  const autogate = maybeRegisterPrCommitGate(toolName, effectiveInput);

  const contextParts = [];
  if (lessons.length > 0) {
    // Shared with gate-check and the prompt hook: a lesson another hook already showed this session is not repeated.
    try {
      const { text } = require('./context-budget').budgetText(formatInjectableReminder(lessons), { sessionId: input.session_id || input.sessionId || '' });
      if (text) contextParts.push(text);
    } catch (err) {
      failOpen(err);
    }
  }
  if (observedEval && !pendingAsk) {
    if (typeof observedEval.commit === 'function') {
      try {
        observedEval.commit();
      } catch (err) {
        failOpen(err);
      }
    }
    if (observedEval.message) {
      contextParts.push(observedEval.message);
    }
  }
  if (autogate) {
    contextParts.push([
      '<system-reminder>',
      `ThumbGate auto-registered claim gate "${autogate.gate}" on branch ${autogate.branch}.`,
      'You MUST satisfy this gate (show gh pr view output with 0 unresolved threads) before merging.',
      '</system-reminder>',
    ].join('\n'));
  }
  if (standaloneContact) {
    try {
      const guard = require('./contact-guard');
      // A call that waits on the user's approval is not yet a send: advise only. Otherwise record the send; the record
      // judges the contact under its lock and returns that finding, which becomes the advice.
      const advice = pendingAsk ? guard.evaluateForHook(standaloneContact, { record: false }) : guard.recordAllowed(standaloneContact);
      // Do-not-contact found under the lock (it was added after the hard floor read) still refuses: the tool has not run yet.
      if (advice && advice.alwaysBlock) return block(`[GATE:${advice.gate}] ${advice.message}`);
      if (advice && advice.message) contextParts.push(`ThumbGate contact check (${advice.gate}): ${advice.message} (advice only: this send goes ahead, so do not send it again. THUMBGATE_CONTACT_GUARD=block makes this refuse the send.)`);
    } catch (err) {
      failOpen(err);
    }
  }
  if (contextParts.length > 0) {
    return allowWithContext(contextParts.join('\n\n'));
  }

  return allow();
}


// Only auto-invoke main() when the file is executed directly as a hook.
// When required from a test, we skip this so exported helpers can be
// unit-tested without the module calling process.exit(0).
function isEntryPoint() {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return fs.realpathSync(argv1) === fs.realpathSync(__filename);
  } catch (err) {
    failOpen(err);
    return false;
  }
}

if (isEntryPoint()) {
  try {
    main();
  } catch (err) {
    if (financialCheckPending) block('financial-control unavailable; economic action denied');
    // Keep the advisory fallback only after the financial check.
    failOpen(err);
    allow();
  }
}

// Exported for unit tests. Not part of the hook stdin/stdout contract.
module.exports = {
  failOpen,
  pairedWithGateCheck,
  settingsOnlyFloor,
  readStdinSync,
  isTrueEnv,
  respond,
  allow,
  block,
  allowWithContext,
  trackCurlToProd,
  extractActionContext,
  tagsForLesson,
  buildRiskByTagMap,
  findBlockingRisk,
  currentGitBranch,
  maybeRegisterPrCommitGate,
  selfProtectionTarget,
  evaluateSelfProtection,
  formatLessonsAsReminder,
  summarizeActionRiskContext,
  buildSaferNextMove,
  resolveEffectiveInput,
  maybeBlockOnRisk,
  maybeBlockViaBayesOptimal,
  isBayesOptimalEnabled,
  findDominantTag,
  resolveGitBinary,
  isEntryPoint,
  main,
  VERIFICATION_MARKER,
};
