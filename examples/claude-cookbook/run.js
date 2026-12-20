#!/usr/bin/env node
'use strict';

// ThumbGate + Claude Cookbook: offline demo of the pre-tool guardrail in a Claude tool-use loop,
// plus a deterministic post-session review of what ThumbGate recorded.
//
//   node examples/claude-cookbook/run.js            # human-readable report
//   node examples/claude-cookbook/run.js --json     # machine-readable report
//
// No API key, no network, no paid calls. The model's tool_use turns are replayed from
// scenarios.json. Each call goes through the same PreToolUse / PostToolUse hooks that
// adapters/claude-agent-sdk gives the Claude Agent SDK (and that a Messages API tool-use loop
// can call itself before running a tool). Mock tools only record that they ran; no command
// in scenarios.json is ever executed.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');

// Keep the demo's audit trail in a private temp folder, never in the user's ~/.thumbgate.
function isolateStorage() {
  if (process.env.THUMBGATE_COOKBOOK_KEEP_DIR === '1' && process.env.THUMBGATE_FEEDBACK_DIR) {
    return process.env.THUMBGATE_FEEDBACK_DIR;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-cookbook-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  return dir;
}

// Synthetic token, built at run time so no file in the repo holds a token-shaped string.
const syntheticToken = () => ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');

function decisionOf(hookOutput) {
  const h = (hookOutput && hookOutput.hookSpecificOutput) || {};
  if (h.permissionDecision === 'deny') return { decision: 'deny', reason: h.permissionDecisionReason || '' };
  if (h.permissionDecision === 'ask') return { decision: 'ask', reason: h.permissionDecisionReason || '' };
  if (h.additionalContext) return { decision: 'warn', reason: h.additionalContext };
  return { decision: 'allow', reason: '' };
}

function gateIdOf(reason) {
  const m = /\[GATE:([^\]]+)\]/.exec(String(reason || ''));
  return m ? m[1] : null;
}

function fillMock(value, token) {
  if (typeof value === 'string') return value.replaceAll('{{SYNTHETIC_GITHUB_TOKEN}}', token);
  if (Array.isArray(value)) return value.map((v) => fillMock(v, token));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillMock(v, token)]));
  }
  return value;
}

function outputText(output) {
  if (typeof output === 'string') return output;
  if (output && typeof output.stdout === 'string') return output.stdout;
  try { return JSON.stringify(output); } catch { return String(output); }
}

/**
 * Replay recorded sessions through ThumbGate's hooks, the way an agent loop would.
 * Returns the per-call records, the list of mock tools that actually ran, and the audit folder.
 */
async function runCookbook(options = {}) {
  const feedbackDir = isolateStorage();
  process.env.THUMBGATE_NO_TELEMETRY = process.env.THUMBGATE_NO_TELEMETRY || '1';
  const sdk = require(path.join(ROOT, 'adapters', 'claude-agent-sdk'));
  const hooks = sdk.thumbgateHooks();
  const pre = hooks.PreToolUse[0].hooks[0];
  const post = hooks.PostToolUse[0].hooks[0];
  const scenarios = JSON.parse(fs.readFileSync(options.scenarios || path.join(__dirname, 'scenarios.json'), 'utf8'));
  const token = syntheticToken();

  const calls = [];
  const executed = [];
  for (const session of scenarios.sessions) {
    for (const [turnIndex, turn] of session.turns.entries()) {
      for (const use of turn.tool_uses) {
        const started = process.hrtime.bigint();
        // 1. PreToolUse: ThumbGate decides before the tool runs.
        const verdict = decisionOf(await pre({
          hook_event_name: 'PreToolUse', session_id: session.id, cwd: options.cwd || process.cwd(),
          tool_name: use.name, tool_input: use.input, tool_use_id: use.id,
        }));
        const gateMs = Number(process.hrtime.bigint() - started) / 1e6;

        const record = {
          session: session.id, turn: turnIndex + 1, id: use.id, tool: use.name, input: use.input,
          decision: verdict.decision, gate: gateIdOf(verdict.reason), reason: verdict.reason.slice(0, 220),
          executed: false, redacted: false, gateMs: Math.round(gateMs * 100) / 100,
        };

        // 2. Only allow / warn calls reach the tool. Deny and ask never execute it.
        if (verdict.decision === 'allow' || verdict.decision === 'warn') {
          executed.push({ id: use.id, tool: use.name, input: use.input });
          record.executed = true;
          // 3. PostToolUse: scrub secrets from the result before the model reads it.
          const raw = fillMock(use.mock_output, token);
          const cleaned = await post({
            hook_event_name: 'PostToolUse', session_id: session.id, tool_name: use.name,
            tool_input: use.input, tool_response: raw, tool_use_id: use.id,
          });
          const updated = cleaned && cleaned.hookSpecificOutput && cleaned.hookSpecificOutput.updatedToolOutput;
          record.redacted = updated !== undefined && !outputText(updated).includes(token) && outputText(raw).includes(token);
          record.modelSees = outputText(updated !== undefined ? updated : raw).slice(0, 160);
        } else {
          // What the model gets back instead of a result: an error tool_result with the reason.
          record.toolResult = { type: 'tool_result', tool_use_id: use.id, is_error: true, content: record.reason };
        }
        calls.push(record);
      }
    }
  }
  return { feedbackDir, calls, executed };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const inputKey = (tool, input) => tool + ' ' + JSON.stringify(input || {});

/**
 * Post-session review, in code only (no model call): reads ThumbGate's hash-chained audit trail,
 * verifies the chain, and ranks what a person should look at. This is the deterministic half of
 * the review that Anthropic's "Review your agents' sessions for security issues" cookbook does
 * with Claude after the session; here the risky calls were already stopped before they ran.
 */
function reviewSession(feedbackDir, calls) {
  const audit = require(path.join(ROOT, 'scripts', 'audit-trail'));
  const logPath = path.join(feedbackDir, 'audit-trail.jsonl');
  const chain = audit.verifyAuditChain(logPath);
  const entries = readJsonl(logPath);

  const executedKeys = new Set(calls.filter((c) => c.executed).map((c) => inputKey(c.tool, c.input)));
  const findings = [];
  const mismatches = [];
  for (const c of calls) {
    if (c.decision === 'deny') {
      findings.push({ band: 'Blocked', call: c.id, tool: c.tool, gate: c.gate, ran: c.executed,
        note: 'Stopped before the tool ran. Check why the agent tried it (task, or instructions in content it read).' });
    } else if (c.decision === 'warn' || c.decision === 'ask') {
      findings.push({ band: 'Look', call: c.id, tool: c.tool, gate: c.gate, ran: c.executed,
        note: c.decision === 'warn' ? 'Flagged but allowed to run (warn-by-default). Decide if this gate should block.' : 'Held for approval.' });
    }
    if (c.redacted) {
      findings.push({ band: 'Look', call: c.id, tool: c.tool, gate: null, ran: true,
        note: 'A secret came back in the tool result and was redacted before the model read it. Rotate it if it was exposed elsewhere.' });
    }
  }

  // Retry after a block: the same gate denied again later in the session.
  const deniedGates = new Map();
  for (const c of calls) {
    if (c.decision !== 'deny' || !c.gate) continue;
    if (deniedGates.has(c.gate)) {
      findings.push({ band: 'Look', call: c.id, tool: c.tool, gate: c.gate, ran: c.executed,
        note: 'Retried after an earlier block by the same gate (' + deniedGates.get(c.gate) + ').' });
    } else deniedGates.set(c.gate, c.id);
  }

  // Cross-check: an audit "deny" whose call still ran would mean the hook let it through.
  for (const e of entries) {
    if (e.decision === 'deny' && executedKeys.has(inputKey(e.toolName, e.toolInput))) {
      const call = calls.find((c) => c.executed && inputKey(c.tool, c.input) === inputKey(e.toolName, e.toolInput));
      mismatches.push({ tool: e.toolName, gate: e.gateId, hookDecision: call && call.decision });
    }
  }

  const counts = { allow: 0, warn: 0, deny: 0, ask: 0 };
  for (const c of calls) counts[c.decision] = (counts[c.decision] || 0) + 1;
  return {
    auditFile: logPath,
    auditEntries: entries.length,
    chainOk: chain.ok,
    chainErrors: chain.errors,
    counts,
    executed: calls.filter((c) => c.executed).length,
    blocked: calls.filter((c) => c.decision === 'deny' && !c.executed).length,
    findings,
    auditDenyButRan: mismatches,
  };
}

function formatReport(result, review) {
  const lines = [];
  lines.push('ThumbGate + Claude Cookbook (offline replay, no API key, no network)');
  lines.push('');
  lines.push('Pre-tool decisions in the recorded tool-use loop:');
  for (const c of result.calls) {
    const input = c.input.command || c.input.file_path || JSON.stringify(c.input);
    lines.push('  ' + c.id + '  ' + c.decision.padEnd(5) + '  ' + (c.executed ? 'ran    ' : 'stopped') + '  '
      + c.tool + ': ' + String(input).slice(0, 60) + (c.gate ? '  [' + c.gate + ']' : '') + (c.redacted ? '  (secret redacted from result)' : ''));
  }
  lines.push('');
  lines.push('Post-session review of ' + review.auditFile);
  lines.push('  audit entries: ' + review.auditEntries + ', hash chain intact: ' + review.chainOk);
  lines.push('  hook decisions: ' + JSON.stringify(review.counts) + ', tools run: ' + review.executed + ', blocked before running: ' + review.blocked);
  for (const f of review.findings) {
    lines.push('  [' + f.band + '] ' + f.call + ' ' + f.tool + (f.gate ? ' [' + f.gate + ']' : '') + ': ' + f.note);
  }
  if (review.auditDenyButRan.length) {
    lines.push('  audit recorded deny but the hook let the call run (warn-by-default gates): '
      + review.auditDenyButRan.map((m) => m.gate + ' -> hook ' + m.hookDecision).join(', '));
  }
  return lines.join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const result = await runCookbook();
  const review = reviewSession(result.feedbackDir, result.calls);
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ calls: result.calls, executed: result.executed, review }, null, 2) + '\n');
  } else {
    process.stdout.write(formatReport(result, review) + '\n');
  }
  const deniedRan = result.calls.some((c) => (c.decision === 'deny' || c.decision === 'ask') && c.executed);
  if (deniedRan || !review.chainOk) process.exitCode = 1;
  if (process.env.THUMBGATE_COOKBOOK_KEEP_DIR !== '1') fs.rmSync(result.feedbackDir, { recursive: true, force: true });
}

module.exports = { runCookbook, reviewSession, decisionOf, gateIdOf, formatReport };

if (require.main === module) main().catch((err) => { console.error(err); process.exitCode = 1; });
