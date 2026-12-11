// Remote MCP server (streamable HTTP, JSON-RPC) exposing one tool, ask_nemotron, for agents that
// accept a custom MCP URL. Auth: Authorization: Bearer NEMOTRON_RELAY_TOKEN. Free models only.
import { safeEqual } from './lib/wa.mjs';
import { askFreeThenNebius, logAttempt, makeLimiter } from './lib/nemotron.mjs';

const allow = makeLimiter(20, 60_000);
const PROTOCOL = '2025-03-26';

export const TOOL = {
  name: 'ask_nemotron',
  description: 'Ask a free NVIDIA Nemotron model (via OpenRouter) one question and get its reply. Free models only.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The question or task, up to 4000 characters.' },
      model: { type: 'string', description: 'Optional nvidia/<name>:free slug. Default nvidia/nemotron-3.5-lightning:free.' },
    },
    required: ['prompt'],
  },
};

const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

export async function handleRpc(msg, env = process.env) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return rpc(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'thumbgate-nemotron', version: '1.0.0' } });
  }
  if (method === 'ping') return rpc(id, {});
  if (method === 'tools/list') return rpc(id, { tools: [TOOL] });
  if (method === 'tools/call') {
    if (params?.name !== TOOL.name) {
      logAttempt('mcp', 'denied', { reason: 'unknown tool' });
      return rpcError(id, -32602, 'unknown tool');
    }
    if (!allow()) {
      logAttempt('mcp', 'rate_limited');
      return rpc(id, { isError: true, content: [{ type: 'text', text: 'rate limited, try again in a minute' }] });
    }
    const out = await askFreeThenNebius({ prompt: params.arguments?.prompt, model: params.arguments?.model, key: env.OPENROUTER_API_KEY, nebiusKey: env.NEBIUS_API_KEY });
    logAttempt('mcp', out.ok ? 'ok' : 'failed', { status: out.status || 200 });
    return rpc(id, out.ok
      ? { content: [{ type: 'text', text: out.reply || '(empty reply)' }] }
      : { isError: true, content: [{ type: 'text', text: out.error }] });
  }
  return rpcError(id, -32601, 'method not found');
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const token = process.env.NEMOTRON_RELAY_TOKEN;
  if (!bearer || !token || !safeEqual(bearer, token)) {
    logAttempt('mcp', 'denied', { reason: 'bad token' });
    return new Response('unauthorized', { status: 401 });
  }
  let msg;
  try {
    msg = JSON.parse(await req.text());
  } catch {
    return reply(rpcError(null, -32700, 'parse error'), 400);
  }
  if (msg && msg.id === undefined) return new Response(null, { status: 202 }); // notification
  return reply(await handleRpc(msg));
};

export const config = { path: '/hooks/nemotron-mcp' };
