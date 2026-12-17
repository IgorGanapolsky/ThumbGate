'use strict';

// `thumbgate nemotron "<prompt>"`: one OpenAI-compatible chat call to an NVIDIA Nemotron model.
// - Provider order: NVIDIA_API_KEY (build.nvidia.com, free dev tier), then OPENROUTER_API_KEY (free Nemotron models),
//   then THUMBGATE_NEMOTRON_BASE_URL + THUMBGATE_NEMOTRON_API_KEY for any other endpoint.
// - Keys come from the environment only. The prompt is secret- and PII-redacted before it leaves the machine.
// - Dry run by default: without --send it prints which provider and model it would call and sends nothing.

const VERCEL_AI_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
const VERCEL_AI_GATEWAY_MODEL = 'nvidia/nemotron-3.5-lightning-free';
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
const NVIDIA_MODEL = 'nvidia/nemotron-3-nano-30b-a3b';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_MODEL = 'nvidia/nemotron-3.5-lightning:free';

function trimSlash(url) {
  return String(url).replace(/\/+$/, '');
}

function resolveNemotron(env = process.env, args = {}) {
  const model = args.model || env.THUMBGATE_NEMOTRON_MODEL || '';
  const customBase = args['base-url'] || env.THUMBGATE_NEMOTRON_BASE_URL || '';
  if (customBase) {
    return { name: 'custom', baseUrl: trimSlash(customBase), model, apiKey: env.THUMBGATE_NEMOTRON_API_KEY || '' };
  }
  const gatewayKey = env.AI_GATEWAY_API_KEY || env.VERCEL_AI_GATEWAY_API_KEY || '';
  if (gatewayKey) {
    return {
      name: 'vercel-ai-gateway',
      baseUrl: trimSlash(env.AI_GATEWAY_BASE_URL || VERCEL_AI_GATEWAY_BASE_URL),
      model: model || env.THUMBGATE_AI_GATEWAY_MODEL || VERCEL_AI_GATEWAY_MODEL,
      apiKey: gatewayKey,
    };
  }
  const nvidiaKey = env.NVIDIA_API_KEY || env.NGC_API_KEY || '';
  if (nvidiaKey) {
    return { name: 'nvidia', baseUrl: trimSlash(env.NVIDIA_NIM_BASE_URL || NVIDIA_BASE_URL), model: model || NVIDIA_MODEL, apiKey: nvidiaKey };
  }
  if (env.OPENROUTER_API_KEY) {
    return { name: 'openrouter', baseUrl: OPENROUTER_BASE_URL, model: model || OPENROUTER_MODEL, apiKey: env.OPENROUTER_API_KEY };
  }
  return { name: 'none', baseUrl: '', model, apiKey: '' };
}

function redactPrompt(text) {
  let out = String(text);
  try {
    // redactPii redacts secrets first, then emails, SSNs and other personal data.
    const { redactPii } = require('./pii-scanner');
    if (typeof redactPii === 'function') out = redactPii(out);
  } catch (_) { /* the basic redaction below still runs */ }
  // The shared scanner does not know NVIDIA keys, so always cover them here too.
  return out
    .replace(/\b(nvapi|sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/g, 'Bearer [REDACTED]');
}

/** `send` and `json` are boolean flags; only model, base-url and max-tokens take a value, so a prompt after a flag is kept. */
function parseNemotronArgs(rest) {
  const valueFlags = new Set(['model', 'base-url', 'max-tokens']);
  const boolFlags = new Set(['send', 'json']);
  const words = [];
  const args = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [key, ...inline] = arg.slice(2).split('=');
    if (boolFlags.has(key)) {
      // Only an affirmative value turns a boolean flag on: `--send=false` must stay a dry run.
      const value = inline.length ? inline.join('=').toLowerCase() : 'true';
      args[key] = value === 'true' || value === '1';
    } else if (valueFlags.has(key)) {
      const value = inline.length ? inline.join('=') : rest[i + 1];
      if (!inline.length) i += 1;
      if (value === undefined || value === '' || (!inline.length && /^--(send|json|model|base-url|max-tokens)(=|$)/.test(value))) {
        throw new Error(`--${key} needs a value.`);
      }
      args[key] = value;
    } else {
      args[key] = inline.length ? inline.join('=') : true;
    }
  }
  return { args, prompt: words.join(' ') };
}

async function askNemotron({ prompt, send = false, env = process.env, args = {}, fetchImpl = globalThis.fetch, timeoutMs = 60000 }) {
  const provider = resolveNemotron(env, args);
  const plan = { provider: provider.name, baseUrl: provider.baseUrl, model: provider.model, sent: false };
  if (!prompt || !String(prompt).trim()) throw new Error('No prompt. Usage: thumbgate nemotron "<prompt>" [--send] [--model=id]');
  if (provider.name === 'none') {
    throw new Error('No provider. Set AI_GATEWAY_API_KEY (Vercel AI Gateway), NVIDIA_API_KEY (build.nvidia.com), OPENROUTER_API_KEY (free Nemotron models), or THUMBGATE_NEMOTRON_BASE_URL + THUMBGATE_NEMOTRON_API_KEY.');
  }
  if (!provider.model) throw new Error('No model. Pass --model=<id> or set THUMBGATE_NEMOTRON_MODEL.');
  const maxTokens = args['max-tokens'] === undefined ? 1024 : Number(args['max-tokens']);
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new Error('--max-tokens must be a positive whole number.');
  if (!send) return plan;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this Node version.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
      body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: redactPrompt(prompt) }], max_tokens: maxTokens }),
      signal: controller.signal,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${provider.name} returned HTTP ${res.status}: ${redactPrompt(body).slice(0, 300)}`);
    const reply = JSON.parse(body).choices?.[0]?.message?.content || '';
    return { ...plan, sent: true, reply };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { VERCEL_AI_GATEWAY_BASE_URL, VERCEL_AI_GATEWAY_MODEL, NVIDIA_BASE_URL, NVIDIA_MODEL, OPENROUTER_BASE_URL, OPENROUTER_MODEL, resolveNemotron, redactPrompt, parseNemotronArgs, askNemotron };
