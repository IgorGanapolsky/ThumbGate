'use strict';

// Fresh-model Goldfish (opt-in): a model with zero context reads each lesson cold and says whether a new session
// could act on it. The text check in lesson-goldfish.js stays the default; this is the "real Goldfish" from Google's
// Elephant-Goldfish Model (a stateless session that only sees the written artifact).
// - Report only: nothing is edited, demoted or blocked.
// - Dry run unless --send. Every lesson goes through the same secret and PII redaction as `thumbgate export-rules`.
// - Same provider setup as `thumbgate rule-audit`: SUBQ_API_KEY, or THUMBGATE_AUDIT_BASE_URL + _API_KEY + _MODEL
//   for any OpenAI-compatible Chat Completions endpoint. Lessons are sent in batches (default 40 per request).

const { lessonText, checkLesson } = require('./lesson-goldfish');

const DEFAULT_BATCH = 40;
const MAX_LESSON_CHARS = 600;

const SYSTEM_PROMPT = [
  'You are a fresh coding-agent session with zero context. You never saw the chats that wrote these lessons.',
  'Each lesson was saved after a thumbs-up or thumbs-down so a future session behaves better.',
  'For each lesson, decide: could you act on it next time, from this text alone?',
  'actionable=false when it relies on the original chat ("this", "the previous reply"), is too vague to change behavior,',
  'gives no fix for a mistake, or its fix only restates the mistake. A lesson does not need file names to be actionable.',
  'Judge only the text. Keep each reason under 20 words. Spend little effort on hidden reasoning.',
  'Return only JSON: {"ratings":[{"id":"L1","actionable":true,"reason":"..."}]} with one entry per lesson id.',
].join('\n');

function isActive(lesson) {
  return lesson && !lesson.pruned && lesson.demoted !== true;
}

/** Active lessons, one per id, redacted and cut to a size a short prompt can carry. */
function prepareLessons(rows) {
  const { clean } = require('./cloud-rules-export');
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!isActive(row)) continue;
    const id = String(row.id || '');
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const text = clean(lessonText(row), MAX_LESSON_CHARS);
    if (!text) continue;
    out.push({ id, signal: checkLesson(row).signal, text, textFlagged: checkLesson(row).problems.length > 0 });
  }
  return out;
}

function batches(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function buildUserMessage(batch, offset) {
  const lines = batch.map((l, i) => `L${offset + i + 1} | ${l.signal === 'down' ? 'thumbs-down' : l.signal === 'up' ? 'thumbs-up' : 'unknown'} | ${l.text}`);
  return `Lessons (id | signal | text):\n${lines.join('\n')}\nReturn the JSON ratings.`;
}

/** Parse {"ratings":[...]} and keep only ids that were in this batch. */
function parseRatings(content, validIds) {
  let json;
  try {
    const s = String(content || '');
    json = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
  } catch {
    return { ratings: [], parseError: true };
  }
  const list = Array.isArray(json && json.ratings) ? json.ratings : [];
  const ratings = [];
  for (const r of list) {
    const id = String(r && r.id || '').trim();
    if (!validIds.has(id) || typeof r.actionable !== 'boolean') continue;
    ratings.push({ id, actionable: r.actionable, reason: String(r.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) });
  }
  return { ratings, parseError: false };
}

async function runFreshModel({ rows, send = false, env = process.env, args = {}, fetchImpl = globalThis.fetch } = {}) {
  const { resolveProvider, readReply } = require('./long-context-rule-audit');
  const provider = resolveProvider(env, args);
  const lessons = prepareLessons(rows);
  const size = Number(args['batch-size']) > 0 ? Math.min(Number(args['batch-size']), 200) : DEFAULT_BATCH;
  const groups = batches(lessons, size);
  const base = { lessons: lessons.length, requests: groups.length, provider: { name: provider.name, baseUrl: provider.baseUrl, model: provider.model } };
  if (!lessons.length) return { ...base, sent: false, ratings: [], note: 'No lessons to read.' };
  if (!send) return { ...base, sent: false, ratings: [], note: `Dry run: nothing was sent. Add --send to have a fresh model read ${lessons.length} lessons (${groups.length} request${groups.length === 1 ? '' : 's'}).` };
  if (provider.name === 'none') {
    throw new Error('No provider. Set SUBQ_API_KEY for SubQ, or THUMBGATE_AUDIT_BASE_URL, THUMBGATE_AUDIT_API_KEY and THUMBGATE_AUDIT_MODEL for any OpenAI-compatible endpoint.');
  }
  if (!provider.model) throw new Error('No model. Pass --model=<id> or set THUMBGATE_AUDIT_MODEL.');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this Node version.');
  const timeoutMs = Number(args.timeout) > 0 ? Number(args.timeout) * 1000 : 300000;
  const ratings = [];
  const errors = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  let parseErrors = 0;
  let offset = 0;
  for (const group of groups) {
    const ids = new Map(group.map((l, i) => [`L${offset + i + 1}`, l]));
    const body = {
      model: provider.model,
      max_tokens: Math.max(1000, group.length * 60),
      response_format: { type: 'json_object' },
      ...(provider.name === 'subq' ? { reasoning_effort: 'low', stream: true, stream_options: { include_usage: true } } : {}),
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserMessage(group, offset) },
      ],
    };
    try {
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
      const parsed = parseRatings(content, new Set(ids.keys()));
      if (parsed.parseError) parseErrors += 1;
      for (const r of parsed.ratings) {
        const l = ids.get(r.id);
        ratings.push({ id: l.id, signal: l.signal, actionable: r.actionable, reason: r.reason, textFlagged: l.textFlagged, text: l.text.slice(0, 100) });
      }
    } catch (err) {
      errors.push(`request ${Math.floor(offset / size) + 1}/${groups.length}: ${String(err && err.message ? err.message : err).slice(0, 200)}`);
    }
    offset += group.length;
  }
  if (errors.length === groups.length) throw new Error(`Provider error on every request: ${errors[0]}`);
  const rated = ratings.length;
  const notActionable = ratings.filter((r) => !r.actionable);
  return {
    ...base,
    sent: true,
    rated,
    actionable: rated - notActionable.length,
    notActionable: notActionable.length,
    // Where the model and the text check disagree is where the text check needs work.
    modelOnly: notActionable.filter((r) => !r.textFlagged).length,
    textOnly: ratings.filter((r) => r.actionable && r.textFlagged).length,
    flagged: notActionable,
    usage,
    ...(errors.length ? { errors } : {}),
    ...(parseErrors ? { parseError: `${parseErrors} of ${groups.length} replies were not JSON` } : {}),
  };
}

function formatFreshModel(result, { all = false } = {}) {
  const p = result.provider;
  const out = [`Fresh-model Goldfish: ${result.lessons} lessons, provider ${p.name === 'none' ? 'not set' : `${p.name} (${p.model || 'no model'})`}.`];
  if (!result.sent) {
    out.push(result.note);
    return out.join('\n');
  }
  const pctOf = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  out.push(`  ${result.rated} rated; ${result.actionable} actionable (${pctOf(result.actionable, result.rated)}%), ${result.notActionable} not.`);
  out.push(`  ${result.modelOnly} not actionable that the text check passed; ${result.textOnly} the text check flagged but the model could act on.`);
  if (result.parseError) out.push(`  Warning: ${result.parseError}.`);
  const shown = all ? result.flagged : result.flagged.slice(0, 20);
  for (const f of shown) out.push(`  ${f.id.slice(0, 12).padEnd(12)}  ${f.signal === 'down' ? '👎' : f.signal === 'up' ? '👍' : '? '}  ${f.text}`, `      ${f.reason}`);
  if (!all && result.flagged.length > shown.length) out.push(`  ... and ${result.flagged.length - shown.length} more (--all lists every one)`);
  if (result.errors) out.push(`  ${result.errors.length} request(s) failed: ${result.errors.join('; ')}`);
  out.push('Report only: nothing was changed.');
  return out.join('\n');
}

module.exports = { SYSTEM_PROMPT, DEFAULT_BATCH, prepareLessons, buildUserMessage, parseRatings, runFreshModel, formatFreshModel };
