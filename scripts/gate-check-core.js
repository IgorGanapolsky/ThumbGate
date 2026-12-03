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

async function evaluateGateCheck(input = {}, options = {}) {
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
    const hardFloorOutput = gatesEngine.runHardFloor(input);
    if (hardFloorOutput) return hardFloorOutput;
    return JSON.stringify({
      decision: 'approve',
      reason: 'operator-bypass-opt-in',
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '' },
    });
  }

  // A one-shot hook process would load the local embedding model (~250-450 ms) on every tool call just to
  // embed the query, so the hook ranks lessons lexically. THUMBGATE_HOOK_DENSE_LESSONS=1 restores dense recall.
  const lexicalLessons = env.THUMBGATE_HOOK_DENSE_LESSONS !== '1';
  const output = withWarnings(await gatesEngine.runAsync(input, { lexicalLessons }), warnings);
  // Probe-storm (docs/designs/2026-12-03-probe-storm.md): count this call's guard trips per session before the warn
  // budget hides repeats; its warning is added after the budgets below.
  // Fails open: a missing or broken module must never turn an engine deny into the CLI's error-allow.
  let storm = null;
  try { storm = require('./probe-storm-gate').observe(output, { sessionId: input.session_id || input.sessionId, toolName, toolInput, env }); } catch { storm = null; }
  // Opt-in (`thumbgate auto-approve on`): a call you gave a thumbs-up skips the permission prompt.
  // Only ever upgrades a call every check above already let through.
  const approved = require('./thumbs-up-auto-approve').applyAutoApprove(output, input, { env });
  // Each gate warns once per session, at most a handful of warnings per session (scripts/warn-budget.js).
  const sessionId = input.session_id || input.sessionId;
  const warned = require('./warn-budget').applyWarnBudget(approved, { sessionId, env }).output;
  // One lesson-text budget across every hook: once per session, capped per call and per session (scripts/context-budget.js).
  const budgeted = require('./context-budget').applyContextBudget(warned, { sessionId, env }).output;
  if (!storm) return budgeted;
  try { return require('./probe-storm-gate').apply(budgeted, storm, { env, gatesEngine, toolName, toolInput }); } catch { return budgeted; }
}

module.exports = { evaluateGateCheck };
