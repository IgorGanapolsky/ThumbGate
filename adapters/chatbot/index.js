'use strict';

// ThumbGate SDK for people who build chatbots and personal assistants (web, mobile, bots).
//
//   const { createChatbotGuard } = require('thumbgate/adapters/chatbot');
//   const guard = createChatbotGuard();
//   const tools = guard.guardTools({ send_email, run_shell });   // call these from your tool-call loop
//   guard.feedback('down', { context: '...', whatWentWrong: '...', whatToChange: '...' });
//
// guardTools runs the same check as the Claude Code PreToolUse hook (learned thumbs-down rules, default gates, hard
// floor) before each tool runs. A blocked tool never executes: the model gets a short message with the reason and
// can pick another action. Tool results are cleaned of secrets and instruction-like text before the model sees them.
//
// Mobile and browser apps cannot load this module, so createGuardServer wraps the same calls in a small HTTP API
// (POST /v1/check, /v1/scrub, /v1/feedback; GET /health) that the app calls over HTTP. It always needs a token.
//
// This module is a local library: rules and feedback live on the machine or server that runs it.

const http = require('node:http');
const crypto = require('node:crypto');
const sdk = require('../claude-agent-sdk/index.js');
const { defaultMapToolCall, denyReason } = require('../mastra/index.js');

const MAX_BODY_BYTES = 64 * 1024;

/**
 * @param {{ cwd?: string, mapToolCall?: Function, scrub?: boolean, injection?: 'strip'|'warn'|'off',
 *           onBlock?: Function }} [options]
 */
function createChatbotGuard(options = {}) {
  const mapToolCall = typeof options.mapToolCall === 'function' ? options.mapToolCall : defaultMapToolCall;
  const injection = options.injection || 'strip';

  /** @param {{ name: string, args?: object }} toolCall */
  async function check(toolCall) {
    const name = String((toolCall && (toolCall.name || toolCall.toolName)) || 'unknown');
    const mapped = mapToolCall({ toolName: name, args: (toolCall && toolCall.args) || {} }) || defaultMapToolCall({ toolName: name, args: toolCall && toolCall.args });
    const result = await sdk.preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: mapped.tool_name,
      tool_input: mapped.tool_input || {},
      cwd: options.cwd || process.cwd(),
    });
    const reason = denyReason(result);
    return { allowed: !reason, reason };
  }

  /** Clean one tool result. Returns the result with the same shape. */
  function scrub(result) {
    if (options.scrub === false || result === undefined) return result;
    return scrubValue(result, 0);
  }

  // Clean string leaves only. Dates, Buffers, class instances and other non-plain values pass through untouched,
  // so a tool result keeps its shape.
  function scrubValue(value, depth) {
    if (typeof value === 'string') return sdk.scrubToolResponse(value, { injection }).output;
    if (depth > 20 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item, depth + 1);
    return out;
  }

  /** Wrap `{ toolName: async (args) => result }` so each call is checked first and each result cleaned. */
  function guardTools(tools) {
    const wrapped = {};
    for (const [name, fn] of Object.entries(tools || {})) {
      if (typeof fn !== 'function') { wrapped[name] = fn; continue; }
      wrapped[name] = async function guarded(args, ...rest) {
        const verdict = await check({ name, args });
        if (!verdict.allowed) {
          if (typeof options.onBlock === 'function') {
            try { options.onBlock({ toolName: name, args, reason: verdict.reason }); } catch { /* observer only */ }
          }
          return { blocked: true, reason: verdict.reason, message: `ThumbGate blocked the ${name} tool call: ${verdict.reason}. Choose a different action.` };
        }
        return scrub(await fn.call(this, args, ...rest));
      };
    }
    return wrapped;
  }

  /** Record a thumbs-up or thumbs-down from your user. signal: 'up' | 'down'. */
  function feedback(signal, details = {}) {
    const feedbackLoop = require('../../scripts/feedback-loop');
    const cwd = options.cwd || process.cwd();
    return feedbackLoop.captureFeedback({
      signal,
      cwd,
      context: details.context || '',
      whatWentWrong: details.whatWentWrong,
      whatToChange: details.whatToChange,
      whatWorked: details.whatWorked,
      tags: Array.isArray(details.tags) ? details.tags : [],
    }, { cwd });
  }

  return { check, scrub, guardTools, feedback };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * HTTP wrapper for apps that cannot load this module (React Native, Swift, Kotlin, browser).
 * Call .listen(port, host) on the result. A token is always required: Node binds listen(port) to every interface,
 * so this module cannot promise the server is loopback-only.
 * @param {{ token: string }} options plus any createChatbotGuard option
 */
function createGuardServer(options = {}) {
  if (typeof options.token !== 'string' || options.token.length < 8) throw new Error('createGuardServer needs a token of at least 8 characters');
  const guard = createChatbotGuard(options);
  const expected = Buffer.from(`Bearer ${options.token}`);
  const tokenOk = (header) => {
    const got = Buffer.from(String(header || ''));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
      if (!tokenOk(req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      const body = await readJson(req);
      if (url.pathname === '/v1/check') {
        if (!body.name || typeof body.name !== 'string') return send(res, 400, { error: 'name is required' });
        return send(res, 200, await guard.check({ name: body.name, args: body.args }));
      }
      if (url.pathname === '/v1/scrub') {
        if (body.result === undefined) return send(res, 400, { error: 'result is required' });
        return send(res, 200, { result: guard.scrub(body.result) });
      }
      if (url.pathname === '/v1/feedback') return send(res, 200, guard.feedback(body.signal, body));
      return send(res, 404, { error: 'not found' });
    } catch (error) {
      send(res, error.status || 500, { error: error.status ? error.message : 'internal error' });
    }
  });
}

module.exports = { createChatbotGuard, createGuardServer };
