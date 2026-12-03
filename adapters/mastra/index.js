'use strict';

// ThumbGate for Mastra agents (https://mastra.ai), as a Mastra processor.
//
//   import { Agent } from '@mastra/core/agent';
//   import { ThumbGateProcessor } from 'thumbgate/adapters/mastra/index.js';
//   const guard = new ThumbGateProcessor();
//   const agent = new Agent({ ..., outputProcessors: [guard] });
//
// processOutputStep runs after each model step and before Mastra executes the step's tools (Mastra processor
// interface docs). For every tool call in the step we run the same check as the Claude Code PreToolUse hook
// (learned thumbs-down rules, default gates, hard floor). A deny calls abort(reason, { retry: true }), so Mastra
// replays the step with the reason as feedback and the model picks another action; after `maxRetries` the run
// stops. processToolResult redacts secrets in a tool's result before the model sees it, and replaces lines that read
// like instructions to the model (prompt injection in a fetched page or file).
//
// Mastra tools have free-form names, so a call is mapped onto ThumbGate's tool vocabulary before the check: an
// argument object with a string `command` (or `cmd`) is checked as a shell command (Bash), one with a path and
// `content` as a file write (Write). Pass `mapToolCall` to map your own tools.

const sdk = require('../claude-agent-sdk/index.js');

function pickString(obj, keys) {
  for (const key of keys) if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  return '';
}

/** Map a Mastra tool call ({ toolName, args }) to a ThumbGate { tool_name, tool_input }. */
function defaultMapToolCall(call) {
  const args = call && call.args && typeof call.args === 'object' ? call.args : {};
  const command = pickString(args, ['command', 'cmd']);
  if (command) return { tool_name: 'Bash', tool_input: { command } };
  const filePath = pickString(args, ['file_path', 'filePath', 'path']);
  if (filePath && typeof args.content === 'string') return { tool_name: 'Write', tool_input: { file_path: filePath, content: args.content } };
  return { tool_name: String((call && call.toolName) || 'unknown'), tool_input: args };
}

function denyReason(result) {
  const out = (result && result.hookSpecificOutput) || {};
  if (out.permissionDecision === 'deny') return out.permissionDecisionReason || 'blocked by a ThumbGate rule';
  if (result && result.decision === 'block') return result.reason || 'blocked by a ThumbGate rule';
  return '';
}

/**
 * @param {{ maxRetries?: number, mapToolCall?: Function, cwd?: string, scrub?: boolean,
 *           injection?: 'strip'|'off', onBlock?: Function }} [options]
 */
class ThumbGateProcessor {
  constructor(options = {}) {
    this.id = 'thumbgate';
    this.name = 'ThumbGate';
    this.options = options;
    this.maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 2;
    this.mapToolCall = typeof options.mapToolCall === 'function' ? options.mapToolCall : defaultMapToolCall;
  }

  /** Check one tool call. Resolves to '' when allowed, or the reason it was blocked. */
  async check(call) {
    const mapped = this.mapToolCall(call) || defaultMapToolCall(call);
    const result = await sdk.preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: mapped.tool_name,
      tool_input: mapped.tool_input || {},
      cwd: this.options.cwd || process.cwd(),
    });
    return denyReason(result);
  }

  async processOutputStep(args) {
    const { toolCalls = [], abort, retryCount = 0, messages } = args;
    for (const call of toolCalls) {
      const reason = await this.check(call);
      if (!reason) continue;
      if (typeof this.options.onBlock === 'function') {
        try { this.options.onBlock({ toolName: call.toolName, toolCallId: call.toolCallId, reason }); } catch { /* observer only */ }
      }
      const text = `ThumbGate blocked the ${call.toolName} tool call: ${reason}. Choose a different action.`;
      abort(text, { retry: retryCount < this.maxRetries, metadata: { thumbgate: { toolName: call.toolName, toolCallId: call.toolCallId, reason } } });
    }
    return args.messageList || messages;
  }

  async processToolResult(args) {
    if (this.options.scrub === false || args.result === undefined) return undefined;
    // Mastra has no side channel for a note next to a tool result, so instruction-like lines are replaced by default.
    const { output, changed } = sdk.scrubToolResponse(args.result, { injection: this.options.injection || 'strip' });
    if (!changed || !args.messageList || typeof args.messageList.updateToolInvocation !== 'function') return undefined;
    args.messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: { state: 'result', toolCallId: args.toolCallId, toolName: args.toolName, args: args.args, result: output },
    });
    return undefined;
  }
}

module.exports = { ThumbGateProcessor, defaultMapToolCall, denyReason };
