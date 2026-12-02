'use strict';

// `thumbgate rule-audit`: one long-context pass over every rule this project has learned (auto-promoted gates, claim
// rules, prevention rules and lessons), asking a model to find rules that conflict, can never fire, or duplicate each
// other. A rule set grows one thumbs-down at a time, so nobody ever reads it whole; a long-context model can.
//
// Report-only and opt-in:
// - Nothing leaves the machine unless --send is passed. The default is a dry run that shows what would be sent.
// - It never edits, disables or promotes a rule. It prints findings; a person decides.
// - Every line goes through the same secret and PII redaction as `thumbgate export-rules`.
// - Any OpenAI-compatible Chat Completions endpoint works. SubQ Savant (4M-token context) is used when SUBQ_API_KEY
//   is set; otherwise THUMBGATE_AUDIT_BASE_URL + THUMBGATE_AUDIT_API_KEY + THUMBGATE_AUDIT_MODEL pick the provider.

const SUBQ_BASE_URL = 'https://api.subq.ai/v1';
const SUBQ_MODEL = 'subq-savant-latest';
const DEFAULT_MAX_FINDINGS = 25;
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
  'Return only JSON: {"findings":[{"category":"conflict|dead|overlap|unclear","ids":["..."],"confidence":0.0,"explanation":"...","suggested_fix":"..."}]}',
].join('\n');

function resolveProvider(env = process.env, args = {}) {
  const subqKey = env.SUBQ_API_KEY || env.THUMBGATE_SUBQ_API_KEY || '';
  const baseUrl = args['base-url'] || env.THUMBGATE_AUDIT_BASE_URL || '';
  const model = args.model || env.THUMBGATE_AUDIT_MODEL || '';
  if (baseUrl) {
    return { name: 'custom', baseUrl: baseUrl.replace(/\/+$/, ''), model, apiKey: env.THUMBGATE_AUDIT_API_KEY || '' };
  }
  if (subqKey) return { name: 'subq', baseUrl: SUBQ_BASE_URL, model: model || SUBQ_MODEL, apiKey: subqKey };
  return { name: 'none', baseUrl: '', model, apiKey: '' };
}

/** Collect and redact the rules. Uses the same reader and redaction as `thumbgate export-rules`. */
function buildAuditInput({ feedbackDir, cwd = process.cwd(), includeLessons = true, now } = {}) {
  const { collectRules, clean } = require('./cloud-rules-export');
  const model = collectRules({ feedbackDir, cwd, includeLessons, now });
  const lines = [];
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
    gates: model.gates.length,
    claims: model.claims.length,
    prevention: model.prevention.length,
    lessons: model.lessons.length,
  };
  return { text, counts, approxTokens: Math.ceil(text.length / 4) };
}

function parseFindings(content, maxFindings = DEFAULT_MAX_FINDINGS) {
  const raw = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { findings: [], parseError: 'model reply was not JSON' };
    try { parsed = JSON.parse(m[0]); } catch { return { findings: [], parseError: 'model reply was not JSON' }; }
  }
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

async function runRuleAudit({ feedbackDir, cwd, send = false, env = process.env, args = {}, fetchImpl = globalThis.fetch, now } = {}) {
  const input = buildAuditInput({ feedbackDir, cwd, includeLessons: !args['no-lessons'], now });
  const provider = resolveProvider(env, args);
  const base = { counts: input.counts, approxTokens: input.approxTokens, provider: { name: provider.name, baseUrl: provider.baseUrl, model: provider.model } };
  const total = input.counts.gates + input.counts.claims + input.counts.prevention + input.counts.lessons;
  if (total === 0) return { ...base, sent: false, findings: [], note: 'No learned rules yet. Thumbs-down a few mistakes first.' };
  if (!send) return { ...base, sent: false, findings: [], note: 'Dry run: nothing was sent. Add --send to run the audit.' };
  if (provider.name === 'none') {
    throw new Error('No provider. Set SUBQ_API_KEY for SubQ Savant, or THUMBGATE_AUDIT_BASE_URL, THUMBGATE_AUDIT_API_KEY and THUMBGATE_AUDIT_MODEL for any OpenAI-compatible endpoint.');
  }
  if (!provider.model) throw new Error('No model. Pass --model=<id> or set THUMBGATE_AUDIT_MODEL.');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this Node version.');
  // No temperature: SubQ Savant rejects any value but 1, and the provider default is fine for an audit.
  const body = {
    model: provider.model,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `${input.text}\nReturn the JSON findings.` },
    ],
  };
  const timeoutMs = Number(args.timeout) > 0 ? Number(args.timeout) * 1000 : 600000;
  const res = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || `HTTP ${res.status}`;
    throw new Error(`Provider error: ${msg}`);
  }
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  const { findings, parseError } = parseFindings(content, Number(args['max-findings']) || DEFAULT_MAX_FINDINGS);
  const grounded = keepGroundedFindings(findings, input.text);
  return {
    ...base,
    sent: true,
    findings: grounded,
    dropped: findings.length - grounded.length,
    usage: json.usage || null,
    ...(parseError ? { parseError } : {}),
  };
}

function formatReport(result) {
  const c = result.counts;
  const out = [`Rules read: ${c.gates} gates, ${c.claims} claim rules, ${c.prevention} learned rules, ${c.lessons} lessons (~${result.approxTokens.toLocaleString('en-US')} tokens).`];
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
  if (result.dropped) out.push('', `${result.dropped} finding(s) dropped because they named rule ids that do not exist.`);
  out.push('', 'Report only: no rule was edited, disabled or promoted.');
  return out.join('\n');
}

module.exports = {
  SUBQ_BASE_URL,
  SUBQ_MODEL,
  SYSTEM_PROMPT,
  resolveProvider,
  buildAuditInput,
  parseFindings,
  keepGroundedFindings,
  runRuleAudit,
  formatReport,
};
