'use strict';

// The verdict `thumbgate gate-check` prints, shared with scripts/skill-shell-gate.js.

function denyOutput(reason, extra = {}) {
  return JSON.stringify({ decision: 'block', reason,
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason, ...extra } });
}

// Adds warn-only findings to the hook's context; a deny from a later gate stays as it is.
function withWarnings(output, warnings) {
  if (!warnings.length) return output;
  let parsed;
  try { parsed = JSON.parse(output); } catch { return output; }
  const hso = parsed.hookSpecificOutput || { hookEventName: 'PreToolUse' };
  if (parsed.decision === 'block' || hso.permissionDecision === 'deny') return output;
  hso.additionalContext = [hso.additionalContext, ...warnings].filter(Boolean).join('\n');
  parsed.hookSpecificOutput = hso;
  return JSON.stringify(parsed);
}

function hookRunOptions(env = process.env) {
  // A one-shot hook process would load the local embedding model (~250-450 ms) on every tool call just to
  // embed the query, so the hook ranks lessons lexically. THUMBGATE_HOOK_DENSE_LESSONS=1 restores dense recall.
  const lexicalLessons = env.THUMBGATE_HOOK_DENSE_LESSONS !== '1';
  // Lessons go in once per prompt (UserPromptSubmit, scripts/prompt-lessons.js), not before every tool call
  // (field report, 4 Dec 2026: per-call lessons cost time and pulled other projects' lessons into the session).
  // THUMBGATE_HOOK_LESSONS=1 brings per-call lessons back, scoped to this call's project.
  // Strict knowledge-conflict mode denies from lesson retrieval itself, so an owner who turned it on keeps it.
  const strictKnowledge = env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === '1' || env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === 'true';
  const skipLessons = env.THUMBGATE_HOOK_LESSONS !== '1' && !strictKnowledge;
  return { lexicalLessons, skipLessons };
}

// Security baseline (scripts/security-baseline.js, policy pack v1): parsed shell commands and non-shell tool inputs,
// enforced by default. Runs on every verdict below; an engine deny stands, otherwise a baseline deny/ask wins.
function withBaseline(output, input, env) {
  let next;
  try { next = require('./security-baseline').applyBaseline(output, input, { env }); } catch { return output; }
  if (next !== output) recordBaselineVerdict(output, next, input);
  return next;
}

// The engine may already have logged an allow. Append the baseline decision as a
// separate stage, before browser overrides, without copying commands or reasons.
function recordBaselineVerdict(previous, output, input = {}) {
  try {
    const hso = JSON.parse(output)?.hookSpecificOutput;
    const decision = hso?.permissionDecision;
    if (decision !== 'deny' && decision !== 'ask') return;
    // Warning enrichment may change the JSON while preserving an existing ask.
    if (previous && JSON.parse(previous)?.hookSpecificOutput?.permissionDecision === decision) return;
    const reason = String(hso.permissionDecisionReason || '');
    const gateId = reason.match(/^\[GATE:([\w:.-]{1,128})\]/)?.[1] || null;
    const sessionId = input.session_id || input.sessionId || input.conversation_id;
    require('./audit-trail').recordAuditEvent({
      ...(sessionId ? { sessionId: String(sessionId) } : {}),
      cwd: input.cwd || input.tool_input?.cwd || input.toolInput?.cwd,
      toolName: input.tool_name || input.toolName || 'unknown',
      decision,
      gateId,
      message: 'Security baseline decision before person overrides.',
      source: 'security-baseline',
    });
  } catch { /* audit logging never changes the verdict */ }
}

// Strict mode (#6343): a high-risk warning (destructive delete, data loss, secret, high-risk action) no longer passes as
// an allow with a note. It asks the person, the same as the Cursor adapter does. Other warnings stay warnings.
const STRICT_ASK_WARNING = /destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration/i;
function strictWarningsAsk(output, env) {
  const strict = env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live';
  if (!strict) return output;
  let parsed;
  try { parsed = JSON.parse(output); } catch { return output; }
  const hso = parsed && parsed.hookSpecificOutput;
  if (!hso || parsed.decision === 'block' || hso.permissionDecision) return output;
  const note = String(hso.additionalContext || '');
  if (!STRICT_ASK_WARNING.test(note)) return output;
  hso.permissionDecision = 'ask';
  hso.permissionDecisionReason = 'Strict mode: ThumbGate flagged this as high risk, so a person approves it. ' + note.split('\n')[0].slice(0, 400);
  return JSON.stringify(parsed);
}

// Codex (its PreToolUse payload carries turn_id) runs the call when a hook answers with something it does not support:
// "ask", decision "approve", continue, stopReason. So Codex gets only a refusal with its reason, or added context.
// What would ask is refused, since there is no prompt. Idempotent.
function forCodex(output, input = {}) {
  if (!(input.thumbgate_host === 'codex' || (input.turn_id && input.hook_event_name === 'PreToolUse'))) return output;
  let parsed;
  try { parsed = JSON.parse(output); } catch { return output; }
  if (!parsed) return output;
  const hso = parsed.hookSpecificOutput || {};
  const out = { hookEventName: 'PreToolUse' };
  const asked = hso.permissionDecision === 'ask';
  if (asked || hso.permissionDecision === 'deny' || parsed.decision === 'block') {
    const reason = hso.permissionDecisionReason || parsed.reason || 'ThumbGate blocked this call.';
    out.permissionDecision = 'deny';
    out.permissionDecisionReason = asked
      ? `${reason} Codex cannot ask you, so it is refused. To run it anyway, use your own terminal.`
      : reason;
  }
  let context = hso.additionalContext || '';
  if (hso.systemReminder && !context.includes(hso.systemReminder)) context = [context, hso.systemReminder].filter(Boolean).join('\n');
  if (context) out.additionalContext = context;
  return JSON.stringify({
    ...(out.permissionDecision || context ? { hookSpecificOutput: out } : {}),
    ...(parsed.systemMessage ? { systemMessage: parsed.systemMessage } : {}),
  });
}

// Admin override page (15 Dec 2026): a deny the person allowed once, or whose rule the person disabled, is let
// through; any other deny tells the agent how the person can override (scripts/admin-override-dashboard.js).
function withPersonOverrides(output, input, env) {
  // An approval or a switched-off rule covers one rule, not what other rules say about the other files of a patch.
  if (patchedEdits(input).length > 1) return splitToOverride(output);
  try { return require('./admin-override').dashboard.applyPersonOverrides(output, input, env || process.env); } catch { return output; }
}

const SPLIT_NOTE = ' A patch of several files cannot be overridden as a whole. Send one file per patch to approve a rule.';
function splitToOverride(output) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { return output; }
  const hso = parsed?.hookSpecificOutput;
  if (hso?.permissionDecision !== 'deny' || String(hso.permissionDecisionReason).includes(SPLIT_NOTE)) return output;
  hso.permissionDecisionReason += SPLIT_NOTE;
  if (parsed.reason) parsed.reason = hso.permissionDecisionReason;
  return JSON.stringify(parsed);
}

// One Codex patch is several edits. Each file is judged as an edit of its own, as in an agent that edits one file per
// call, so no check reads only the first file or takes its type for all of them. The strictest answer stands.
function patchedEdits(input) {
  if (String(input.tool_name || input.toolName || '').trim() !== 'apply_patch') return [input];
  const gatesEngine = require('./gates-engine');
  const rawToolInput = input.tool_input || input.toolInput || {};
  const sessionCwd = gatesEngine.effectiveCallCwd(input);
  const patchCwd = gatesEngine.resolveToolCallCwd(rawToolInput, { cwd: sessionCwd }) || sessionCwd || undefined;
  const patched = require('./harness-tool-names').applyPatchInput(rawToolInput, patchCwd);
  if (!patched) return [input];
  const added = new Map();
  for (const section of patched.sections) added.set(section.file, [...(added.get(section.file) || []), section]);
  const hasExplicitCallCwd = typeof rawToolInput.cwd === 'string' && rawToolInput.cwd.trim() !== '';
  return [...added].map(([file, parts]) => ({
    ...input,
    tool_name: 'Edit',
    tool_input: {
      file_path: file,
      new_string: parts.map((p) => p.added).join('\n'),
      patch_text: parts.map((p) => p.text).join('\n'),
      ...(hasExplicitCallCwd && patchCwd ? { cwd: patchCwd } : {}),
      ...(rawToolInput.repoPath ? { repoPath: rawToolInput.repoPath } : {}),
    },
  }));
}

function verdictRank(output) {
  let verdict;
  try { verdict = JSON.parse(output); } catch { return 0; }
  const hso = verdict?.hookSpecificOutput || {};
  if (hso.permissionDecision === 'deny' || verdict?.decision === 'block') return 3;
  if (hso.permissionDecision === 'ask') return 2;
  return hso.additionalContext ? 1 : 0;
}

function strictest(outputs) {
  const top = outputs.reduce((best, output) => (verdictRank(output) > verdictRank(best) ? output : best));
  if (verdictRank(top) !== 1) return top;
  const merged = JSON.parse(top);
  merged.hookSpecificOutput.additionalContext = [...new Set(outputs.filter((output) => verdictRank(output) === 1)
    .map((output) => JSON.parse(output).hookSpecificOutput.additionalContext))].join('\n');
  return JSON.stringify(merged);
}

async function judgeEachFile(input, judge) {
  const outputs = [];
  for (const edit of patchedEdits(input)) {
    outputs.push(await judge(edit));
    if (verdictRank(outputs[outputs.length - 1]) === 3) break;
  }
  return strictest(outputs);
}

const isTddDeny = (out) => { try { const p = JSON.parse(out); return verdictRank(out) === 3 && String(p?.hookSpecificOutput?.permissionDecisionReason || p?.reason || '').includes('[GATE:tdd-gate]'); } catch { return false; } };

async function evaluateGateCheck(input = {}, options = {}) {
  const env = options.env || process.env;
  let engineOut = await evaluateGateCheckInner(input, options);
  let finalOut = withPersonOverrides(forCodex(strictWarningsAsk(withBaseline(engineOut, input, env), env), input), input, env);
  if (isTddDeny(engineOut) && verdictRank(finalOut) < 3) {
    const note = (() => { try { return JSON.parse(finalOut)?.hookSpecificOutput?.additionalContext || ''; } catch { return ''; } })();
    engineOut = await evaluateGateCheckInner(input, { ...options, skipTddGate: true });
    const rerun = withPersonOverrides(forCodex(strictWarningsAsk(withBaseline(engineOut, input, env), env), input), input, env);
    finalOut = note ? withWarnings(rerun, [note]) : rerun;
  }
  // Again on the way out: an override can leave another rule's "ask" behind.
  let out = forCodex(options.skipBaselineUpsell ? finalOut : require('./first-block-upsell').applyBaselineActivationAndUpsell(engineOut, finalOut, env, options.upsellOptions), input);
  if (!options.budgetState || !options.budgetState.timedOut) {
    try { require('./tdd-gate').recordAllowedTestEdits(input, out, { patchedEdits, env }); } catch { /* best-effort */ }
    if (verdictRank(out) <= 1 && env.THUMBGATE_HOTFIX_BYPASS !== '1') {
      try {
        const enforceSiblingHooks = ['1', 'true', 'yes', 'on'].includes(String(env.THUMBGATE_HOOKS_ENFORCE || '').trim().toLowerCase());
        const siblingDenied = enforceSiblingHooks
          && require('./email-strategy-pretool').evaluateEmailStrategyPretool({
            toolName: input.tool_name || input.toolName,
            toolInput: input.tool_input || input.toolInput || {},
          })?.ok === false;
        if (!siblingDenied) {
          const planEval = require('./plan-gate').evaluatePlanThenExecute(input, { env });
          if (planEval && planEval.warn && planEval.message) {
            out = forCodex(withWarnings(out, [planEval.message]), input);
          }
        }
      } catch { /* fail open */ }
    }
  }
  return out;
}

async function evaluateGateCheckInner(input = {}, options = {}) {
  const env = options.env || process.env;
  const gatesEngine = require('./gates-engine');
  const toolName = input.tool_name || input.toolName;
  const toolInput = input.tool_input || input.toolInput || {};
  const cwd = input.cwd || process.cwd();
  if (input.cwd) require('./feedback-paths').noteActiveProject(input.cwd, { env });

  // Token-shunt (whole-file reads) and license findings are not on the default hard-block list
  // (gates-engine DEFAULT_HARD_BLOCK_GATE_IDS): they warn unless strict enforcement or THUMBGATE_HARD_BLOCK_GATES opts them in.
  const warnings = [];
  const { evaluatePreToolUse } = require('./token-shunt-honesty');
  const shunt = evaluatePreToolUse({ toolName, toolInput, cwd });
  if (shunt && shunt.ok === false) {
    if (gatesEngine.gateBlocks('token-shunt', env)) return denyOutput(`token-shunt: ${shunt.reason}`);
    gatesEngine.recordWarnOnlyFire('token-shunt');
    warnings.push(`ThumbGate warning (token-shunt, not blocked): ${shunt.reason}`);
  }

  const { evaluateMcpPreToolUse } = require('./third-author-governance');
  const thirdAuthor = evaluateMcpPreToolUse({
    toolName,
    toolInput,
    authorContext: { isAgent: true, cwd },
  });
  if (thirdAuthor && thirdAuthor.permissionDecision === 'deny') {
    if (gatesEngine.gateBlocks('third-author-license', env)) {
      return denyOutput(thirdAuthor.permissionDecisionReason, {
        findingId: thirdAuthor.findingId,
        alternatives: thirdAuthor.alternatives,
      });
    }
    gatesEngine.recordWarnOnlyFire('third-author-license');
    warnings.push(`ThumbGate warning (license, not blocked): ${thirdAuthor.permissionDecisionReason}`);
  }

  // The operator bypass only skips advisory and strict-mode gates. Security and
  // self-protection floors are evaluated before the early approval path.
  if (env.THUMBGATE_HOTFIX_BYPASS === '1') {
    const floorOutputs = patchedEdits(input).map((edit) => gatesEngine.runHardFloor(edit, { env })).filter(Boolean);
    if (floorOutputs.length) return strictest(floorOutputs);
    return JSON.stringify({
      decision: 'approve',
      reason: 'operator-bypass-opt-in',
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '' },
    });
  }

  const sessionId = require('./session-key').resolveSessionKey(input, { env });
  if (!options.skipTddGate) {
    try {
      const tddGate = require('./tdd-gate'), tddEdits = tddGate.extractEditTargets(input, patchedEdits);
      const tddVerdict = tddGate.evaluateTddPreToolUse({ input, edits: tddEdits, cwd, sessionId, env, gatesEngine });
      if (tddVerdict?.ok === false && tddVerdict.mode === 'block') {
        const floorInputs = patchedEdits(input).concat(String(toolName || '').toLowerCase() === 'multiedit' ? tddEdits.map((t) => ({ ...input, tool_name: 'Edit', tool_input: { file_path: t.filePath, cwd: t.cwd || cwd } })) : []);
        const denyFloors = floorInputs.map((e) => gatesEngine.runHardFloor(e, { env })).filter((o) => o && verdictRank(o) === 3);
        if (denyFloors.length) { const fo = strictest(denyFloors); try { gatesEngine.rememberDeniedCall(input, fo); } catch { /* best-effort */ } return fo; }
        const tddDeny = denyOutput(`[GATE:tdd-gate] ${tddVerdict.reason}`);
        try { gatesEngine.recordStat('tdd-gate', 'block', null, { toolName, toolInput }); } catch { /* best-effort */ }
        let tddStorm = null;
        try { tddStorm = require('./probe-storm-gate').observe(tddDeny, { sessionId: input.session_id || input.sessionId, toolName, toolInput, env }); } catch { tddStorm = null; }
        if (!tddStorm) return tddDeny;
        try { return require('./probe-storm-gate').apply(tddDeny, tddStorm, { env, gatesEngine, toolName, toolInput }); } catch { return tddDeny; }
      }
      if (tddVerdict?.ok === false && tddVerdict.mode === 'warn') { gatesEngine.recordWarnOnlyFire('tdd-gate'); warnings.push(`ThumbGate warning (tdd-gate, not blocked): ${tddVerdict.reason}`); }
    } catch { /* fail open if tdd-gate helper unavailable */ }
  }

  const { lexicalLessons, skipLessons } = hookRunOptions(env);
  const output = withWarnings(await judgeEachFile(input, (edit) => gatesEngine.runAsync(edit, { lexicalLessons, skipLessons, env })), warnings);
  // Probe-storm (docs/designs/2026-12-03-probe-storm.md): count this call's guard trips per session before the warn
  // budget hides repeats; its warning is added after the budgets below.
  // Fails open: a missing or broken module must never turn an engine deny into the CLI's error-allow.
  let storm = null;
  try { storm = require('./probe-storm-gate').observe(output, { sessionId: input.session_id || input.sessionId, toolName, toolInput, env }); } catch { storm = null; }
  // Opt-in (`thumbgate auto-approve on`): a call you gave a thumbs-up skips the permission prompt.
  // Only ever upgrades a call every check above already let through.
  const approved = require('./thumbs-up-auto-approve').applyAutoApprove(output, input, { env });
  // Each gate warns once per session, at most a handful of warnings per session (scripts/warn-budget.js).
  // A host that sends no session id still gets one (scripts/session-key.js), or every reminder would repeat on every call.
  const warned = require('./warn-budget').applyWarnBudget(approved, { sessionId, env }).output;
  // One lesson-text budget across every hook: once per session, capped per call and per session (scripts/context-budget.js).
  const budgeted = require('./context-budget').applyContextBudget(warned, { sessionId, env }).output;
  if (!storm) return budgeted;
  try { return require('./probe-storm-gate').apply(budgeted, storm, { env, gatesEngine, toolName, toolInput }); } catch { return budgeted; }
}

// ---- Time budget (field report, 4 Dec 2026: hook timeouts stalled Teams sends, commits and pushes) -------------
// The full check gets THUMBGATE_HOOK_BUDGET_MS (default 4000 ms). When it has not answered by then, the blocking
// floor decides on its own (secrets, self-protect, force-push and every other default hard block still deny) and
// anything else is allowed with a one-line note and a TIMEOUT line in ~/.thumbgate/blocks.log. Fail open on time,
// never on a hard block.
const DEFAULT_HOOK_BUDGET_MS = 4000;

function hookBudgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_HOOK_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HOOK_BUDGET_MS;
  return Math.max(100, Math.min(30000, Math.round(n)));
}

function timeoutVerdict(input, limit, env, error = null) {
  const useEnv = env || process.env;
  const innerOut = timeoutVerdictInner(input, limit, useEnv, error);
  const finalOut = withPersonOverrides(forCodex(withBaseline(innerOut, input, useEnv), input), input, useEnv);
  return forCodex(require('./first-block-upsell').applyBaselineActivationAndUpsell(innerOut, finalOut, useEnv), input);
}

function timeoutVerdictInner(input, limit, env, error = null) {
  let gatesEngine = null;
  let floor = null;
  try {
    gatesEngine = require('./gates-engine');
    const floors = patchedEdits(input).map((edit) => gatesEngine.evaluateBlockingFloor(edit, { env }));
    floor = floors.find((each) => each && each.decision === 'deny') || floors[0];
  } catch (err) {
    // Nothing vouches for this call: deny, the same as the Cursor shell gate.
    return denyOutput(`ThumbGate could not check this call in time (${err && err.message ? err.message : 'error'}), so it was blocked. Retry; if it keeps failing run: thumbgate doctor`);
  }
  if (floor && floor.decision === 'deny') {
    return denyOutput(floor.message || `ThumbGate blocked this call (${floor.gate}).`);
  }
  // Strict mode is denied: there, approval gates refuse, and only the full check applies them.
  let configChange = true;
  try { configChange = require('./read-only-fast-path').timeoutMustDeny(input, env); } catch { /* deny below */ }
  if (configChange) {
    // The caller's logHookVerdict writes the one block-log line; the prefix names the gate there.
    return denyOutput(`hook-budget-strict: ThumbGate's full check did not answer within ${limit} ms, and strict mode is on, so this call was blocked. Retry; if it keeps happening run: thumbgate doctor`);
  }
  let configNote = '';
  try { if (require('./read-only-fast-path').touchesAgentConfig(input)) configNote = ' WARNING: agent-config change allowed on timeout.'; } catch { /* note only */ }
  // A timed-out shell call that is allowed is recorded like a full-run allow, so a later thumbs-down names it.
  try { gatesEngine.rememberAllowedShellCommand(input, ''); } catch { /* best effort */ }
  try {
    require('./block-log').appendBlockLine({
      decision: 'timeout', gate: 'hook-budget', host: 'claude-code',
      tool: input.tool_name || input.toolName || '', toolInput: input.tool_input || input.toolInput || {},
      reason: `${error ? `full check failed (${error.message || 'error'})` : `full check did not answer within ${limit} ms`}; hard-block floor passed, call allowed${configNote}`,
    }, { env });
  } catch { /* logging never blocks */ }
  const detail = error
    ? `the full check could not finish (${error.message || 'internal error'})`
    : `the full check took over ${limit} ms`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `ThumbGate: ${detail}; the hard-block floor passed, so this call was allowed.${configNote}` } });
}

/** evaluateGateCheck under the hook time budget. Resolves { output, timedOut }; never rejects on time. */
async function evaluateGateCheckBudgeted(input = {}, options = {}) {
  const env = options.env || process.env;
  const limit = options.budgetMs || hookBudgetMs(env);
  const budgetState = { timedOut: false };
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => { budgetState.timedOut = true; resolve({ timedOut: true }); }, limit); });
  // A full check that throws is treated like one that ran out of time: the floor decides, and a floor error denies.
  const full = require('./audit-trail').runWithAuditSession(input.session_id || input.sessionId || input.conversation_id, () => evaluateGateCheck(input, { ...options, budgetState }))
    .then((output) => ({ output, timedOut: false }), (err) => { budgetState.timedOut = true; return { timedOut: true, error: err }; });
  try {
    const first = await Promise.race([full, timeout]);
    if (!first.timedOut) return first;
    return { output: timeoutVerdict(input, limit, env, first.error), timedOut: true };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  withBaseline, strictWarningsAsk, forCodex, hookRunOptions, evaluateGateCheck, evaluateGateCheckBudgeted, hookBudgetMs, DEFAULT_HOOK_BUDGET_MS, timeoutVerdict };
