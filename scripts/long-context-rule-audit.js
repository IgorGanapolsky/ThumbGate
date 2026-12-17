'use strict';

// `thumbgate rule-audit`: one long-context pass over every rule this project has learned (auto-promoted gates, claim
// rules, prevention rules and lessons), asking a model to find rules that conflict, can never fire, or duplicate each
// other. A rule set grows one thumbs-down at a time, so nobody ever reads it whole; a long-context model can.
//
// Report-only and opt-in:
// - Nothing leaves the machine unless --send is passed. The default is a dry run that shows what would be sent.
// - It never edits, disables or promotes a rule. It prints findings; a person decides.
// - Every line goes through the same secret and PII redaction as `thumbgate export-rules`.
// - Any OpenAI-compatible Chat Completions endpoint works. Nebius Token Factory is used when NEBIUS_API_KEY is set, then SubQ Savant
//   (4M-token context) when SUBQ_API_KEY is set; otherwise THUMBGATE_AUDIT_BASE_URL + THUMBGATE_AUDIT_API_KEY + THUMBGATE_AUDIT_MODEL pick the provider.

const fs = require('fs');
const path = require('path');

const VERCEL_AI_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
const VERCEL_AI_GATEWAY_MODEL = 'nvidia/nemotron-3.5-lightning-free';
const NEBIUS_BASE_URL = 'https://api.tokenfactory.us-north1.nebius.com/v1';
const NEBIUS_MODEL = 'zai-org/GLM-5.4';
const SUBQ_BASE_URL = 'https://api.subq.ai/v1';
const SUBQ_MODEL = 'subq-savant-latest';
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
const NVIDIA_MODEL = 'nvidia/nemotron-3-nano-30b-a3b';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_MODEL = 'nvidia/nemotron-3.5-lightning:free';
const DEFAULT_MAX_FINDINGS = 25;
// Launch-day SubQ Savant generated slowly (~7 tokens/s, reasoning included) and connections without traffic were cut
// at ~10 minutes, so 15k-472k-token requests never answered. The audit is therefore sent in small chunks, each a
// separate streamed request (the stream keeps the connection alive) with a capped output; findings are merged.
const DEFAULT_CHUNK_TOKENS = 8000;
const DEFAULT_MAX_OUTPUT_TOKENS = 17000; // SubQ asks for max_tokens above 16k: reasoning bills against it.
const CATEGORIES = ['conflict', 'dead', 'overlap', 'unclear'];

const SYSTEM_PROMPT = [
  'You audit the learned rules of ThumbGate, a pre-action firewall for AI coding agents.',
  'Each gate has an id, an action (block or warn) and a regex pattern matched against the shell command or tool input.',
  'Find only problems you can show from the text:',
  '- conflict: two rules that give opposite guidance for the same action, or one that silently shadows another.',
  '- dead: a rule that can never fire, such as a regex that cannot match a real command, or a rule about a tool or path that the other rules show is gone.',
  '- overlap: two or more rules with the same intent that should be merged.',
  '- unclear: a rule an agent could not follow because it does not say what to do.',
  'Quote the rule ids you mean. Do not invent ids. If unsure, give confidence below 0.5.',
  'Spend little effort on hidden reasoning: report only what the text shows, and stop when done.',
  'Return only JSON: {"findings":[{"category":"conflict|dead|overlap|unclear","ids":["..."],"confidence":0.0,"explanation":"...","suggested_fix":"..."}]}',
].join('\n');

function resolveProvider(env = process.env, args = {}) {
  const subqKey = env.SUBQ_API_KEY || env.THUMBGATE_SUBQ_API_KEY || '';
  const baseUrl = args['base-url'] || env.THUMBGATE_AUDIT_BASE_URL || '';
  const model = args.model || env.THUMBGATE_AUDIT_MODEL || '';
  if (baseUrl) {
    return { name: 'custom', baseUrl: baseUrl.replace(/\/+$/, ''), model, apiKey: env.THUMBGATE_AUDIT_API_KEY || '' };
  }
  const gatewayKey = env.AI_GATEWAY_API_KEY || env.VERCEL_AI_GATEWAY_API_KEY || '';
  if (gatewayKey) {
    return {
      name: 'vercel-ai-gateway',
      baseUrl: (env.AI_GATEWAY_BASE_URL || VERCEL_AI_GATEWAY_BASE_URL).replace(/\/+$/, ''),
      model: model || env.THUMBGATE_AI_GATEWAY_MODEL || VERCEL_AI_GATEWAY_MODEL,
      apiKey: gatewayKey,
    };
  }
  if (env.NEBIUS_API_KEY) {
    const nebiusBase = (env.NEBIUS_BASE_URL || NEBIUS_BASE_URL).replace(/\/+$/, '');
    return { name: 'nebius', baseUrl: nebiusBase, model: model || env.NEBIUS_MODEL || NEBIUS_MODEL, apiKey: env.NEBIUS_API_KEY };
  }
  if (subqKey) return { name: 'subq', baseUrl: SUBQ_BASE_URL, model: model || SUBQ_MODEL, apiKey: subqKey };
  const nvidiaKey = env.NVIDIA_API_KEY || env.NGC_API_KEY || '';
  if (nvidiaKey) {
    const nvidiaBase = (env.NVIDIA_NIM_BASE_URL || NVIDIA_BASE_URL).replace(/\/+$/, '');
    return { name: 'nvidia', baseUrl: nvidiaBase, model: model || NVIDIA_MODEL, apiKey: nvidiaKey };
  }
  if (env.OPENROUTER_API_KEY) {
    return { name: 'openrouter', baseUrl: OPENROUTER_BASE_URL, model: model || OPENROUTER_MODEL, apiKey: env.OPENROUTER_API_KEY };
  }
  return { name: 'none', baseUrl: '', model, apiKey: '' };
}

// Fields the gate engine uses to decide whether a gate applies; without them two gates can look identical.
const APPLICABILITY_FIELDS = ['trigger', 'toolNames', 'when', 'unless', 'requireTaskScope', 'scopeMode', 'requireProtectedApproval',
  'protectedGlobs', 'requireBranchGovernance', 'requireReleaseReadiness', 'unlessEvidenceFile'];

/** Gates shipped in config/gates/*.json (the defaults every install starts with). Public repo content: not redacted. */
function collectConfigGates(root = path.join(__dirname, '..', 'config', 'gates')) {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(root).filter((f) => f.endsWith('.json')).sort(); } catch { return out; }
  for (const file of files) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')); } catch { continue; }
    for (const g of Array.isArray(doc && doc.gates) ? doc.gates : []) {
      if (!g || !g.id) continue;
      const applies = {};
      for (const k of APPLICABILITY_FIELDS) if (g[k] !== undefined) applies[k] = g[k];
      out.push({ file, id: String(g.id), action: g.action || '', pattern: g.pattern || '', message: g.message || '', applies });
    }
  }
  return out;
}

/** Collect and redact the rules. Uses the same reader and redaction as `thumbgate export-rules`. */
function buildAuditInput({ feedbackDir, cwd = process.cwd(), includeLessons = true, includeConfigGates = false, configGatesDir, now } = {}) {
  const { collectRules, clean } = require('./cloud-rules-export');
  const model = collectRules({ feedbackDir, cwd, includeLessons, now });
  const configGates = includeConfigGates ? collectConfigGates(configGatesDir) : [];
  const lines = [];
  if (configGates.length) {
    // Full patterns (a cut regex reads as broken) and the conditions that decide when each gate applies.
    lines.push('## Shipped gates (file | id | action | pattern | applies-when JSON | message)');
    for (const g of configGates) {
      lines.push(`- ${g.file} | ${g.id} | ${g.action} | ${g.pattern} | ${JSON.stringify(g.applies)} | ${clean(g.message, 400)}`);
    }
    lines.push('');
  }
  lines.push('## Gates (id | action | pattern | message)');
  for (const g of model.gates) lines.push(`- ${clean(g.id, 80)} | ${g.action} | ${clean(g.pattern, 400)} | ${clean(g.message, 400)}`);
  lines.push('', '## Claim rules (id | message)');
  for (const c of model.claims) lines.push(`- ${clean(c.id, 80)} | ${clean(c.message, 400)}`);
  lines.push('', '## Learned rules (domain | rule)');
  model.prevention.forEach((r, i) => lines.push(`- prevention-${i + 1} | ${clean(r.title, 80)} | ${clean(r.detail, 400)}`));
  lines.push('', '## Lessons (id | signal | context)');
  model.lessons.forEach((l, i) => lines.push(`- lesson-${i + 1} | ${l.signal} | ${clean(l.context, 400)}`));
  const text = `${lines.join('\n')}\n`;
  const counts = {
    configGates: configGates.length,
    gates: model.gates.length,
    claims: model.claims.length,
    prevention: model.prevention.length,
    lessons: model.lessons.length,
  };
  return { text, counts, approxTokens: Math.ceil(text.length / 4) };
}

/**
 * Split the input into chunks of at most maxTokens (~4 chars a token), cutting only between lines and repeating the
 * current section heading at the top of each chunk. Rules in different chunks are not compared with each other.
 */
function chunkAuditText(text, maxTokens = DEFAULT_CHUNK_TOKENS) {
  const maxChars = Math.max(200, Math.floor(maxTokens * 4));
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let cur = [];
  let curLen = 0;
  let heading = '';
  const flush = () => {
    if (cur.some((l) => l.startsWith('- '))) chunks.push(`${cur.join('\n')}\n`);
    cur = [];
    curLen = 0;
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) heading = line;
    const add = line.length + 1;
    if (curLen + add > maxChars && cur.length) {
      flush();
      if (heading && line !== heading) { cur.push(heading); curLen = heading.length + 1; }
    }
    cur.push(line.slice(0, maxChars));
    curLen += Math.min(add, maxChars + 1);
  }
  flush();
  return chunks;
}

/** Merge chunk findings: one entry per category + id set, keeping the most confident. */
function mergeFindings(lists, maxFindings = DEFAULT_MAX_FINDINGS) {
  const byKey = new Map();
  for (const f of lists.flat()) {
    const key = `${f.category}|${[...f.ids].sort().join(',')}`;
    const prev = byKey.get(key);
    if (!prev || f.confidence > prev.confidence) byKey.set(key, f);
  }
  return [...byKey.values()].sort((a, b) => b.confidence - a.confidence).slice(0, maxFindings);
}

/** First balanced {...} in text that parses and has a `findings` array (string-aware brace scan). */
function extractFindingsObject(text) {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i += 1) {
      const c = text[i];
      if (inStr) {
        if (c === '\\') i += 1;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const obj = JSON.parse(text.slice(start, i + 1));
            if (obj && Array.isArray(obj.findings)) return obj;
          } catch { /* try the next opening brace */ }
          break;
        }
      }
    }
  }
  return null;
}

function parseFindings(content,maxFindings = DEFAULT_MAX_FINDINGS) {
  // Reasoning models (Nemotron) may wrap the answer in <think> blocks, code fences or prose.
  const raw = String(content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = extractFindingsObject(raw); }
  if (!parsed) return { findings: [], parseError: 'model reply was not JSON' };
  const findings = (Array.isArray(parsed && parsed.findings) ? parsed.findings : [])
    .filter((f) => f && CATEGORIES.includes(f.category) && Array.isArray(f.ids) && f.ids.length)
    .map((f) => ({
      category: f.category,
      ids: f.ids.map((id) => String(id)).slice(0, 10),
      confidence: Math.max(0, Math.min(1, Number(f.confidence) || 0)),
      explanation: String(f.explanation || '').slice(0, 1000),
      suggestedFix: String(f.suggested_fix || f.suggestedFix || '').slice(0, 600),
    }))
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, maxFindings);
  return { findings };
}

/** Drop findings whose ids are not in the input: the model must point at rules that exist. */
function keepGroundedFindings(findings, inputText) {
  return findings.filter((f) => f.ids.every((id) => inputText.includes(id)));
}

/** Read a Chat Completions reply, streamed (SSE) or plain JSON. Throws on an HTTP error. */
async function readReply(res) {
  const type = String((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '');
  if (res.ok && type.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let usage = null;
    const take = (line) => {
      const t = line.trim();
      if (!t.startsWith('data:')) return;
      const data = t.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev.usage) usage = ev.usage;
      const delta = ev.choices && ev.choices[0] && ev.choices[0].delta;
      if (delta && typeof delta.content === 'string') content += delta.content;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    take(buf);
    return { content, usage };
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json && json.error && json.error.message) || `HTTP ${res.status}`);
  const message = json && json.choices && json.choices[0] && json.choices[0].message;
  return { content: message && message.content, usage: json.usage || null };
}

async function runRuleAudit({ feedbackDir, cwd, send = false, env = process.env, args = {}, fetchImpl = globalThis.fetch, now } = {}) {
  const input = buildAuditInput({ feedbackDir, cwd, includeLessons: !args['no-lessons'], includeConfigGates: Boolean(args['config-gates']), now });
  const provider = resolveProvider(env, args);
  const chunkTokens = Number(args['chunk-tokens']) > 0 ? Number(args['chunk-tokens']) : DEFAULT_CHUNK_TOKENS;
  const chunks = chunkAuditText(input.text, chunkTokens);
  const base = { counts: input.counts, approxTokens: input.approxTokens, chunks: chunks.length, provider: { name: provider.name, baseUrl: provider.baseUrl, model: provider.model } };
  const total = Object.values(input.counts).reduce((a, b) => a + b, 0);
  if (total === 0) return { ...base, sent: false, findings: [], note: 'No learned rules yet. Thumbs-down a few mistakes first, or add --config-gates to audit the shipped gates.' };
  if (!send) return { ...base, sent: false, findings: [], note: `Dry run: nothing was sent. Add --send to run the audit (${chunks.length} request${chunks.length === 1 ? '' : 's'}).` };
  if (provider.name === 'none') {
    throw new Error('No provider. Set AI_GATEWAY_API_KEY (Vercel AI Gateway), NEBIUS_API_KEY for Nebius Token Factory, SUBQ_API_KEY for SubQ Savant, NVIDIA_API_KEY for Nemotron on build.nvidia.com, OPENROUTER_API_KEY for free Nemotron on OpenRouter, or THUMBGATE_AUDIT_BASE_URL, THUMBGATE_AUDIT_API_KEY and THUMBGATE_AUDIT_MODEL for any OpenAI-compatible endpoint.');
  }
  if (!provider.model) throw new Error('No model. Pass --model=<id> or set THUMBGATE_AUDIT_MODEL.');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this Node version.');
  const maxFindings = Number(args['max-findings']) || DEFAULT_MAX_FINDINGS;
  const maxTokens = Number(args['max-tokens']) > 0 ? Number(args['max-tokens']) : DEFAULT_MAX_OUTPUT_TOKENS;
  const timeoutMs = Number(args.timeout) > 0 ? Number(args.timeout) * 1000 : 1800000;
  const lists = [];
  const errors = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  let dropped = 0;
  let parseErrors = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    // No temperature: SubQ Savant rejects any value but 1. Low reasoning effort keeps output for the answer.
    const body = {
      model: provider.model,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      ...(provider.name === 'subq' ? { reasoning_effort: 'low', stream: true, stream_options: { include_usage: true } } : {}),
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `${chunks[i]}\nReturn the JSON findings.` },
      ],
    };
    try {
      let parsedReply;
      // One retry when the model did not return JSON: free reasoning models sometimes spend the budget thinking.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
          body: JSON.stringify(body),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
        });
        const { content, usage: u } = await readReply(res);
        if (u) {
          usage.prompt_tokens += Number(u.prompt_tokens) || 0;
          usage.completion_tokens += Number(u.completion_tokens) || 0;
        }
        parsedReply = parseFindings(content, maxFindings);
        if (!parsedReply.parseError) break;
      }
      const { findings, parseError } = parsedReply;
      if (parseError) parseErrors += 1;
      const grounded = keepGroundedFindings(findings, chunks[i]);
      dropped += findings.length - grounded.length;
      lists.push(grounded);
    } catch (err) {
      errors.push(`chunk ${i + 1}/${chunks.length}: ${String(err && err.message ? err.message : err).slice(0, 200)}`);
    }
  }
  if (errors.length === chunks.length) throw new Error(`Provider error on every request: ${errors[0]}`);
  return {
    ...base,
    sent: true,
    findings: mergeFindings(lists, maxFindings),
    dropped,
    usage,
    ...(errors.length ? { errors } : {}),
    ...(parseErrors ? { parseError: `${parseErrors} of ${chunks.length} replies were not JSON` } : {}),
  };
}

function formatReport(result) {
  const c = result.counts;
  const out = [`Rules read: ${c.configGates ? `${c.configGates} shipped gates, ` : ''}${c.gates} gates, ${c.claims} claim rules, ${c.prevention} learned rules, ${c.lessons} lessons (~${result.approxTokens.toLocaleString('en-US')} tokens).`];
  if (result.chunks > 1) out.push(`Sent as ${result.chunks} requests; rules in different requests are not compared with each other.`);
  out.push(`Provider: ${result.provider.name === 'none' ? 'not set' : `${result.provider.name} (${result.provider.model || 'no model'})`}`);
  if (!result.sent) {
    out.push(result.note);
    return out.join('\n');
  }
  if (result.parseError) out.push(`Warning: ${result.parseError}.`);
  if (!result.findings.length) out.push('No findings. Nothing was changed.');
  for (const f of result.findings) {
    out.push('', `[${f.category}] ${f.ids.join(', ')} (confidence ${f.confidence.toFixed(2)})`, `  ${f.explanation}`);
    if (f.suggestedFix) out.push(`  Fix: ${f.suggestedFix}`);
  }
  if (result.errors) out.push('', `${result.errors.length} request(s) failed: ${result.errors.join('; ')}`);
  if (result.dropped) out.push('', `${result.dropped} finding(s) dropped because they named rule ids that do not exist.`);
  out.push('', 'Report only: no rule was edited, disabled or promoted.');
  return out.join('\n');
}

module.exports = {
  SUBQ_BASE_URL,
  SUBQ_MODEL,
  NVIDIA_BASE_URL,
  NVIDIA_MODEL,
  SYSTEM_PROMPT,
  resolveProvider,
  DEFAULT_CHUNK_TOKENS,
  collectConfigGates,
  buildAuditInput,
  chunkAuditText,
  mergeFindings,
  parseFindings,
  keepGroundedFindings,
  readReply,
  runRuleAudit,
  formatReport,
};
