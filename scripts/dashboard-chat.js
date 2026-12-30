'use strict';

// scripts/dashboard-chat.js
// -----------------------------------------------------------------------------
// "Chat with your data" — the dashboard chat backend. Local-first RAG over
// this install's ThumbGate data (lessons, raw feedback memories via LanceDB
// vectors, receipts, gate stats). Retrieval is local (lesson search + optional
// vector-store.searchSimilar). Generation uses your configured LLM: a local
// OpenAI-compatible endpoint first, then Gemini or Perplexity when explicitly
// configured.
//
// Dialogflow/Google is not the dashboard chatbot brain. It remains an optional
// guard-adapter path for buyers who already run their own Google agent tenancy.
// -----------------------------------------------------------------------------

const path = require('path');
const {
  parseModelStructuredAnswer,
  structuredOutputInstruction,
} = require('./rag-structured-output');

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const PERPLEXITY_ENDPOINT = 'https://api.perplexity.ai/chat/completions';
const DEFAULT_MODEL = 'gemini-4-hydrogen';
const MAX_QUESTION_CHARS = 2000;
const MAX_CONTEXT_LESSONS = 8;
const GEMINI_MODEL_BY_TIER = Object.freeze({
  nano: 'gemini-3.5-flash-lite',
  mini: 'gemini-4-hydrogen',
  frontier: 'gemini-4-neon',
});

// Official per-1M-token USD pricing (input / output) for budget-cap checks.
const GEMINI_MODEL_PRICING_USD_PER_M = Object.freeze({
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50 },
  'gemini-3.6-flash': { input: 0.50, output: 3.00 },
  'gemini-3.8-flash': { input: 0.50, output: 3.00 },
  'gemini-4-hydrogen': { input: 1.50, output: 7.50 },
  'gemini-helium': { input: 1.50, output: 7.50 },
  'gemini-4-argon': { input: 1.50, output: 7.50 },
  'gemini-4-neon': { input: 3.00, output: 15.00 },
  'gemini-4-carbon': { input: 4.00, output: 20.00 },
  'gemini-2.5-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50 },
  'gemini-2.5-pro': { input: 1.25, output: 10.00 },
  'gemini-2.0-flash-lite': { input: 0.075, output: 0.30 },
  'gemini-2.0-flash': { input: 0.10, output: 0.40 },
});

const MODEL_ALIASES = Object.freeze({
  'gemini-4-helium': 'gemini-helium',
});

// Allowlist models so a caller cannot route requests to arbitrary endpoints.
const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash',
  'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-carbon',
  'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro',
  'gemini-2.0-flash', 'gemini-2.0-flash-lite',
  'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-pro-latest',
]);

function normalizeGeminiModel(raw) {
  const s = String(raw || '').trim();
  return MODEL_ALIASES[s] || s;
}

const UNPRICED_MODEL_UPPER_BOUND_USD_PER_M = Object.freeze({ input: 4.00, output: 20.00 });

function estimateGeminiModelCostCents(model, inputTokens, expectedOutputTokens = 512) {
  const canonical = normalizeGeminiModel(model);
  const pricing = GEMINI_MODEL_PRICING_USD_PER_M[canonical]
    || (ALLOWED_MODELS.has(canonical) ? UNPRICED_MODEL_UPPER_BOUND_USD_PER_M : null);
  if (!pricing) return null;
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(expectedOutputTokens) || 0);
  const usd = (inTok * pricing.input + outTok * pricing.output) / 1_000_000;
  return Number((usd * 100).toFixed(4));
}

function buildGeminiGenerationConfig(model, maxOutputTokensOverride) {
  const id = normalizeGeminiModel(model);
  const clamp = (def) => (Number.isInteger(maxOutputTokensOverride) && maxOutputTokensOverride > 0
    ? Math.min(def, maxOutputTokensOverride)
    : def);
  if (/^gemini-(?:4-|helium\b|3\.[68]-flash)/i.test(id)) {
    return { temperature: 0.2, maxOutputTokens: clamp(4096), thinkingConfig: { thinkingLevel: 'low' } };
  }
  if (/^gemini-3(?:\.\d+)?-flash-lite/i.test(id)) {
    return { temperature: 0.2, maxOutputTokens: clamp(1024), thinkingConfig: { thinkingLevel: 'minimal' } };
  }
  return { temperature: 0.2, maxOutputTokens: clamp(1024) };
}

function fitGeminiModelBudget(model, inputTokens, maxCapCents, minOutputTokens) {
  const cfg = buildGeminiGenerationConfig(model);
  const defaultOut = cfg.maxOutputTokens;
  const minOut = Number.isInteger(minOutputTokens) && minOutputTokens > 0
    ? minOutputTokens
    : (cfg.thinkingConfig?.thinkingLevel === 'low' ? 1024 : 512);
  const canonical = normalizeGeminiModel(model);
  const pricing = GEMINI_MODEL_PRICING_USD_PER_M[canonical]
    || (ALLOWED_MODELS.has(canonical) ? UNPRICED_MODEL_UPPER_BOUND_USD_PER_M : null);
  if (!pricing) return { fits: false, maxOutputTokens: defaultOut, estimatedCostCents: null };
  const fullCost = estimateGeminiModelCostCents(model, inputTokens, defaultOut);
  if (fullCost <= maxCapCents) return { fits: true, maxOutputTokens: defaultOut, estimatedCostCents: fullCost };
  const inCost = (Math.max(0, Number(inputTokens) || 0) * pricing.input) / 10_000;
  const affordableOut = Math.floor(((maxCapCents - inCost) * 10_000) / pricing.output);
  if (affordableOut >= minOut) {
    let clampedOut = Math.min(defaultOut, affordableOut);
    while (clampedOut > minOut && estimateGeminiModelCostCents(model, inputTokens, clampedOut) > maxCapCents) {
      clampedOut -= 1;
    }
    const clampedCost = estimateGeminiModelCostCents(model, inputTokens, clampedOut);
    if (clampedCost <= maxCapCents) {
      return { fits: true, maxOutputTokens: clampedOut, estimatedCostCents: clampedCost };
    }
  }
  return { fits: false, maxOutputTokens: defaultOut, estimatedCostCents: estimateGeminiModelCostCents(model, inputTokens, minOut) };
}

function resolveModel(requested) {
  const r = normalizeGeminiModel(requested);
  if (r && ALLOWED_MODELS.has(r)) return r;
  const envModel = normalizeGeminiModel(process.env.THUMBGATE_GEMINI_MODEL);
  if (envModel && ALLOWED_MODELS.has(envModel)) return envModel;
  return DEFAULT_MODEL;
}

function resolveApiKey(opts = {}) {
  let key = '';
  if (Object.hasOwn(opts, 'apiKey')) {
    key = opts.apiKey || '';
  } else {
    key = opts.apiKey || process.env.GEMINI_API_KEY || process.env.THUMBGATE_GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.PERPLEXITY_API_KEY || process.env.THUMBGATE_PERPLEXITY_API_KEY || '';
  }
  if (!key) return '';
  return key.trim().replace(/^["']|["']$/g, '');
}

function resolveBudgetedProviderRoute({
  localEndpoint,
  localModel,
  isPerplexity,
  requestedModel,
  budgetTier,
  perplexityFrontierModel,
} = {}) {
  const tier = String(budgetTier || 'mini');
  if (localEndpoint) {
    return {
      allowed: true,
      provider: 'local',
      model: localModel,
      tier: 'localFrontier',
    };
  }

  if (isPerplexity) {
    if (tier === 'mini') {
      return { allowed: true, provider: 'perplexity', model: 'sonar', tier };
    }
    if (tier === 'frontier' && String(perplexityFrontierModel || '').trim()) {
      return {
        allowed: true,
        provider: 'perplexity',
        model: String(perplexityFrontierModel).trim(),
        tier,
      };
    }
    return {
      allowed: false,
      provider: 'perplexity',
      model: null,
      tier,
      reason: `no_perplexity_model_for_tier:${tier}`,
    };
  }

  const mappedModel = GEMINI_MODEL_BY_TIER[tier];
  if (!mappedModel) {
    return {
      allowed: false,
      provider: 'gemini',
      model: null,
      tier,
      reason: `no_gemini_model_for_tier:${tier}`,
    };
  }
  const requested = normalizeGeminiModel(requestedModel);
  const requestedMatchesTier = (tier === 'frontier' && /pro|neon|carbon/i.test(requested))
    || (tier === 'mini' && /flash|hydrogen|helium|argon/i.test(requested) && !/lite/i.test(requested))
    || (tier === 'nano' && /lite/i.test(requested));
  const model = requestedMatchesTier ? requested : mappedModel;
  return { allowed: true, provider: 'gemini', model, tier };
}

function debugChatFallback(label, err) {
  if (process.env.THUMBGATE_DEBUG_CHAT !== '1') return;
  const detail = err?.message ? err.message : String(err);
  console.warn(`[dashboard-chat] ${label}: ${detail}`);
}

function loadLessonSearcher() {
  try {
    return require(path.join(__dirname, 'lesson-search')).searchLessons;
  } catch (err) {
    debugChatFallback('lesson search unavailable', err);
    return null;
  }
}

function lessonToContextItem(lesson) {
  return {
    id: lesson.id,
    signal: lesson.signal || lesson.feedback || '',
    title: (lesson.title || '').replace(/^(?:MISTAKE|SUCCESS):\s*/i, '').slice(0, 160),
    content: String(lesson.content || lesson.context || '').replace(/\s+/g, ' ').trim().slice(0, 600),
    tags: lesson.tags || [],
    source: 'lessons',
  };
}

function vectorMatchToContextItem(match, index) {
  return {
    id: match.id || `vec-${index}`,
    signal: match.signal || '',
    title: String(match.context || match.text || '').slice(0, 100),
    content: match.text || match.context || '',
    tags: match.tags ? String(match.tags).split(',').filter(Boolean) : [],
    source: 'lancedb-vector',
  };
}

function dedupeContextItems(items, limit = MAX_CONTEXT_LESSONS + 3) {
  const seen = new Set();
  return items.filter((item) => {
    if (!(item.content || item.title)) return false;
    const key = item.id || item.content.slice(0, 80);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}

function retrieveLessonContext(question, opts = {}) {
  const searchLessons = loadLessonSearcher();
  if (!searchLessons) return [];
  try {
    const res = searchLessons(String(question || ''), {
      limit: MAX_CONTEXT_LESSONS,
      feedbackDir: opts.feedbackDir,
      ...(opts.projectKey != null ? { projectKey: opts.projectKey } : {}),
    });
    const rows = res?.results || res?.lessons || [];
    return rows.slice(0, MAX_CONTEXT_LESSONS).map((x) => lessonToContextItem(x));
  } catch (err) {
    debugChatFallback('lesson retrieval failed', err);
    return [];
  }
}

async function retrieveVectorContext(question, opts = {}) {
  if (opts.useVectorSearch === false) return [];
  try {
    const vectorStore = require(path.join(__dirname, 'vector-store'));
    const vecResults = vectorStore.searchSimilar
      ? await vectorStore.searchSimilar(String(question || ''), opts.vectorLimit || 4)
      : [];
    return vecResults
      .filter((match) => match?.text)
      .map((x) => vectorMatchToContextItem(x));
  } catch (err) {
    debugChatFallback('vector retrieval failed', err);
    return [];
  }
}

// Live numeric snapshot from gate-stats + feedback analyzer. Always injected
// (~120 tokens) so the LLM can answer count/quantity questions like
// "how many were blocked today" without hallucinating.
function retrieveMetricsContext() {
  const snapshot = {};
  try {
    const gs = require(path.join(__dirname, 'gate-stats'));
    const s = gs.calculateStats();
    snapshot.gates = {
      total: s.totalGates,
      blockRules: s.blockGates,
      warnRules: s.warnGates,
      totalBlockedEvents: s.totalBlocked,
      totalWarnedEvents: s.totalWarned,
      estimatedHoursSaved: s.estimatedHoursSaved,
      topBlockedTrigger: s.topBlocked?.trigger || null,
      topBlockedOccurrences: s.topBlocked?.occurrences || 0,
    };
  } catch (err) {
    debugChatFallback('gate-stats unavailable', err);
  }
  try {
    const fl = require(path.join(__dirname, 'feedback-loop'));
    const a = fl.analyzeFeedback();
    snapshot.feedback = {
      total: a.total,
      positive: a.totalPositive,
      negative: a.totalNegative,
      approvalRate: a.approvalRate,
      last7d: a.windows?.['7d'],
      last30d: a.windows?.['30d'],
      trend: a.trend,
    };
  } catch (err) {
    debugChatFallback('feedback-loop analyze unavailable', err);
  }
  return snapshot;
}

/**
 * Hybrid lesson retrieval (lexical + dense RRF + rerank) when available.
 * Falls back to lesson-search. Always merges optional LanceDB vector hits.
 */
async function retrieveHybridLessonContext(question, opts = {}) {
  try {
    const {
      retrieveRelevantLessonsAsync,
      retrieveRelevantLessons,
    } = require(path.join(__dirname, 'lesson-retrieval'));
    const actionContext = String(question || '');
    const toolName = opts.toolName || 'dashboard_chat';
    let rows = [];
    if (typeof retrieveRelevantLessonsAsync === 'function' && opts.useHybrid !== false) {
      rows = await retrieveRelevantLessonsAsync(toolName, actionContext, {
        maxResults: MAX_CONTEXT_LESSONS,
        feedbackDir: opts.feedbackDir,
        embedder: opts.embedder,
      });
    } else if (typeof retrieveRelevantLessons === 'function') {
      rows = retrieveRelevantLessons(toolName, actionContext, {
        maxResults: MAX_CONTEXT_LESSONS,
        feedbackDir: opts.feedbackDir,
      });
    }
    return (rows || []).map((lesson) => lessonToContextItem({
      id: lesson.id || lesson.memoryId,
      signal: lesson.signal || lesson.feedback,
      title: lesson.title || lesson.summary || '',
      content: lesson.content || lesson.whatWentWrong || lesson.rule || lesson.summary || '',
      tags: lesson.tags || [],
    }));
  } catch (err) {
    debugChatFallback('hybrid lesson retrieval unavailable', err);
    return [];
  }
}

// Retrieve relevant stored lessons and optional raw feedback vector matches.
async function retrieveContext(question, opts = {}) {
  // The hybrid and vector indexes are account-wide and carry no project key, so a
  // project-scoped question only reads the project-filtered lesson search.
  if (opts.projectKey != null) return dedupeContextItems(retrieveLessonContext(question, opts));
  const hybrid = await retrieveHybridLessonContext(question, opts);
  const lessons = hybrid.length ? hybrid : retrieveLessonContext(question, opts);
  const vectors = await retrieveVectorContext(question, opts);
  return dedupeContextItems([...lessons, ...vectors]);
}

// Build a grounded RAG prompt. Pure function (testable).
function buildChatPrompt(question, lessons, metrics, options = {}) {
  const q = String(question || '').slice(0, MAX_QUESTION_CHARS).trim();
  const context = (lessons || []).map((l, i) => {
    const mark = /pos|up/i.test(l.signal) ? 'WORKED' : (/neg|down/i.test(l.signal) ? 'MISTAKE' : 'NOTE');
    const tags = (l.tags || []).length ? ` [tags: ${l.tags.join(', ')}]` : '';
    const idHint = l.id ? ` id=${l.id}` : '';
    return `(${i + 1}) [${mark}]${idHint} ${l.title || ''}${tags}\n    ${l.content}`;
  }).join('\n');

  const metricsBlock = metrics && Object.keys(metrics).length
    ? `\n=== Live numeric snapshot (your data, current) ===\n${JSON.stringify(metrics, null, 2)}\n`
    : '';

  const system = [
    'You are ThumbGate\'s "chat with your data" assistant. Answer the user\'s question',
    'using ONLY the captured lessons and the live numeric snapshot below (this team\'s real data).',
    'For count/quantity questions ("how many X", "what\'s our rate"), use the numeric snapshot.',
    'For pattern/why questions, cite the lesson numbers like [1], [3].',
    'If neither source contains the answer, say so plainly — do not invent facts.',
  ].join(' ');

  const structured = options.structured !== false
    ? `\n${structuredOutputInstruction()}\n`
    : '';

  return `${system}${structured}\n=== Captured lessons (your data) ===\n${context || '(no relevant lessons found)'}\n${metricsBlock}\n=== Question ===\n${q}`;
}

// Parse the Gemini generateContent response into plain text. Pure (testable).
function parseGeminiAnswer(body) {
  const parts = body?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (p && !p.thought && typeof p.text === 'string' ? p.text : '')).join('').trim();
}

function buildOpenAiChatPayload(prompt, model) {
  return JSON.stringify({
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.2,
    max_tokens: 1024,
  });
}

function parseOpenAiChatAnswer(json) {
  return json?.choices?.[0]?.message?.content || '';
}

function parseModelError(json, status) {
  return json?.error?.message ? String(json.error.message).split('\n')[0] : `HTTP ${status}`;
}

function trimTrailingSlashes(value) {
  let text = String(value || '');
  while (text.endsWith('/')) {
    text = text.slice(0, -1);
  }
  return text;
}

async function callLocalOpenAiEndpoint({ endpoint, apiKey, model, prompt, fetchImpl, sources }) {
  const url = endpoint.includes('/chat/completions')
    ? endpoint
    : `${trimTrailingSlashes(endpoint)}/chat/completions`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Authorization': `Bearer ${apiKey || 'local'}`
    },
    body: buildOpenAiChatPayload(prompt, model),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, error: 'local_llm_error', status: res.status, message: parseModelError(json, res.status), sources };
  }
  const answer = parseOpenAiChatAnswer(json);
  return { ok: true, answer: answer.trim() || '(no answer returned)', sources, model: json.model || model };
}

async function callPerplexityEndpoint({ apiKey, model, prompt, fetchImpl, sources }) {
  const res = await fetchImpl(PERPLEXITY_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: buildOpenAiChatPayload(prompt, model),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, error: 'perplexity_error', status: res.status, message: parseModelError(json, res.status), sources };
  }
  const answer = parseOpenAiChatAnswer(json);
  return { ok: true, answer: answer.trim() || '(no answer returned)', sources, model: json.model || model };
}

async function callGeminiEndpoint({ apiKey, model, prompt, fetchImpl, sources, maxOutputTokens }) {
  const canonicalModel = normalizeGeminiModel(model);
  const res = await fetchImpl(`${GEMINI_ENDPOINT}/${encodeURIComponent(canonicalModel)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: buildGeminiGenerationConfig(canonicalModel, maxOutputTokens),
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, error: 'gemini_error', status: res.status, message: parseModelError(json, res.status), sources };
  }
  const finishReason = json?.candidates?.[0]?.finishReason || null;
  const answer = parseGeminiAnswer(json);
  if (!answer || finishReason === 'MAX_TOKENS') {
    const truncated = finishReason === 'MAX_TOKENS';
    return {
      ok: false,
      error: truncated ? 'gemini_truncated' : 'gemini_empty_response',
      finishReason,
      message: truncated
        ? 'Gemini output was truncated at maxOutputTokens before completing the answer.'
        : 'Gemini returned no visible answer text.',
      sources,
      model: json.modelVersion || canonicalModel,
    };
  }
  return { ok: true, answer, sources, model: json.modelVersion || canonicalModel };
}

function attachStructured(result, sources) {
  if (!result || !result.ok) return result;
  const structured = parseModelStructuredAnswer(result.answer, sources);
  return {
    ...result,
    // Keep plain answer string for existing dashboard clients.
    answer: structured.value?.answer || result.answer,
    structured: structured.value,
    structuredMode: structured.mode,
    structuredValid: structured.ok,
    structuredErrors: structured.errors || [],
    sources,
  };
}

// Answer a question grounded in this install's lessons. Returns
// { ok, answer, sources, model, structured?, envelope? } or { ok:false, error, ... }.
async function answerDataQuestion(question, opts = {}) { // NOSONAR
  const {
    createRequestEnvelope,
    finalizeRequestEnvelope,
    summarizeRetrieval,
    estimateTokensFromText,
    estimateCostCents,
    hashSensitiveText,
  } = require('./request-envelope');
  const { probeEmbeddingQuality } = require('./retrieval-quality-tier');
  const { classifyTask } = require('./model-tier-router');
  const {
    enforceTierBudgets,
    recordFrontierInvocation,
  } = require('./tier-budget-guard');

  const q = String(question || '').trim();
  const envelope = createRequestEnvelope({
    surface: 'dashboard_chat',
    startedAt: Date.now(),
    promptHash: hashSensitiveText(q),
  });

  if (!q) {
    return {
      ok: false,
      error: 'empty_question',
      message: 'Ask a question about your data.',
      envelope: finalizeRequestEnvelope(envelope, { outcome: 'error', error: 'empty_question' }),
    };
  }
  if (q.length > MAX_QUESTION_CHARS) {
    return {
      ok: false,
      error: 'question_too_long',
      message: `Question exceeds ${MAX_QUESTION_CHARS} characters.`,
      envelope: finalizeRequestEnvelope(envelope, { outcome: 'error', error: 'question_too_long' }),
    };
  }

  const localEndpoint = opts.localEndpoint || process.env.THUMBGATE_LOCAL_LLM_ENDPOINT || '';
  const localModel = opts.localModel || process.env.THUMBGATE_LOCAL_LLM_MODEL || 'llama3';
  const apiKey = resolveApiKey(opts);
  const quality = typeof opts.qualityTier === 'object' && opts.qualityTier
    ? opts.qualityTier
    : probeEmbeddingQuality({ indexUpdatedAtMs: opts.indexUpdatedAtMs ?? null });

  const lessons = await retrieveContext(q, opts);
  const sources = lessons.map((l, i) => ({
    id: l.id || `lesson-${i + 1}`,
    title: l.title,
    signal: l.signal,
  }));
  const retrievalSummary = summarizeRetrieval(lessons, {
    strategy: 'dashboard_hybrid',
    qualityTier: quality.qualityTier,
    degradedReasons: quality.degradedReasons,
  });

  if (!apiKey && !localEndpoint) {
    return {
      ok: false,
      error: 'no_api_key',
      message: 'Chat is not configured. Set a valid GEMINI_API_KEY, PERPLEXITY_API_KEY, or THUMBGATE_LOCAL_LLM_ENDPOINT in the project .env.',
      sources,
      qualityTier: quality.qualityTier,
      semanticClaimsAllowed: quality.semanticClaimsAllowed,
      envelope: finalizeRequestEnvelope(envelope, {
        outcome: 'error',
        error: 'no_api_key',
        retrieval: retrievalSummary,
        qualityTier: quality.qualityTier,
      }),
    };
  }

  // Risk-aware tier + hard budgets (cost / frontier daily / session)
  const classification = classifyTask({
    type: opts.taskType || 'review',
    contextTokens: estimateTokensFromText(q) + lessons.length * 200,
    riskLevel: opts.riskLevel || 'low',
    tags: opts.tags || [],
  });
  const budgetedTokens = estimateTokensFromText(q) + 2500;
  const budgetDecision = enforceTierBudgets(
    {
      type: opts.taskType || 'review',
      contextTokens: classification.contextTokens,
      riskLevel: opts.riskLevel || 'low',
      tags: opts.tags || [],
      reason: 'dashboard_chat',
      expectedLatencyMs: opts.expectedLatencyMs,
    },
    {
      classification,
      frontierBudget: opts.frontierBudget || null,
      estimatedTokens: budgetedTokens,
    },
  );

  if (!budgetDecision.allowed) {
    return {
      ok: false,
      error: 'budget_exceeded',
      message: `Request denied by cost/latency budget: ${budgetDecision.reasons.join('; ')}`,
      sources,
      qualityTier: quality.qualityTier,
      semanticClaimsAllowed: quality.semanticClaimsAllowed,
      envelope: finalizeRequestEnvelope(envelope, {
        outcome: 'denied',
        error: 'budget_exceeded',
        tier: budgetDecision.tier,
        budget: budgetDecision,
        retrieval: retrievalSummary,
        qualityTier: quality.qualityTier,
        estimatedCostCents: budgetDecision.estimatedCostCents,
      }),
    };
  }

  const requestedModel = resolveModel(opts.model);
  const metrics = retrieveMetricsContext();
  const prompt = buildChatPrompt(q, lessons, metrics, { structured: opts.structured !== false });
  const fetchImpl = opts.fetch || globalThis.fetch;
  const isPerplexity = apiKey && (apiKey.startsWith('pplx-') || apiKey.includes('perplexity'));
  let route = resolveBudgetedProviderRoute({
    localEndpoint,
    localModel,
    isPerplexity,
    requestedModel,
    budgetTier: budgetDecision.tier,
    perplexityFrontierModel: opts.perplexityFrontierModel
      || process.env.THUMBGATE_PERPLEXITY_FRONTIER_MODEL,
  });
  const inputTokens = estimateTokensFromText(prompt);

  let geminiMaxOutputTokens;
  if (route.allowed && route.provider === 'gemini') {
    const maxCap = Number(budgetDecision?.budget?.maxCostCentsPerRequest);
    if (Number.isFinite(maxCap)) {
      let fit = fitGeminiModelBudget(route.model, inputTokens, maxCap);
      if (!fit.fits && route.tier !== 'nano') {
        const nanoModel = GEMINI_MODEL_BY_TIER.nano;
        const nanoFit = fitGeminiModelBudget(nanoModel, inputTokens, maxCap);
        if (nanoFit.fits) {
          route = { ...route, model: nanoModel, tier: 'nano', downgradedForModelCost: true };
          fit = nanoFit;
        }
      }
      if (!fit.fits) {
        return {
          ok: false,
          error: 'budget_exceeded',
          message: `Request denied by model cost cap: ${route.model} estimated ${fit.estimatedCostCents}c > ${maxCap}c`,
          sources,
          qualityTier: quality.qualityTier,
          semanticClaimsAllowed: quality.semanticClaimsAllowed,
          envelope: finalizeRequestEnvelope(envelope, {
            outcome: 'denied',
            error: 'budget_exceeded',
            tier: route.tier,
            model: route.model,
            provider: route.provider,
            budget: { ...budgetDecision, route, estimatedModelCostCents: fit.estimatedCostCents },
            retrieval: retrievalSummary,
            qualityTier: quality.qualityTier,
            estimatedCostCents: fit.estimatedCostCents,
          }),
        };
      }
      geminiMaxOutputTokens = fit.maxOutputTokens;
    }
  }

  if (!route.allowed) {
    return {
      ok: false,
      error: 'budget_route_unavailable',
      message: `Request denied: ${route.reason}`,
      sources,
      qualityTier: quality.qualityTier,
      semanticClaimsAllowed: quality.semanticClaimsAllowed,
      envelope: finalizeRequestEnvelope(envelope, {
        outcome: 'denied',
        error: 'budget_route_unavailable',
        provider: route.provider,
        tier: route.tier,
        budget: { ...budgetDecision, route },
        retrieval: retrievalSummary,
        qualityTier: quality.qualityTier,
      }),
    };
  }

  try {
    let result;
    if (localEndpoint) {
      result = await callLocalOpenAiEndpoint({
        endpoint: localEndpoint,
        apiKey,
        model: route.model,
        prompt,
        fetchImpl,
        sources,
      });
    } else if (isPerplexity) {
      result = await callPerplexityEndpoint({
        apiKey,
        model: route.model,
        prompt,
        fetchImpl,
        sources,
      });
    } else {
      result = await callGeminiEndpoint({
        apiKey,
        model: route.model,
        prompt,
        fetchImpl,
        sources,
        maxOutputTokens: geminiMaxOutputTokens,
      });
    }

    let frontierSessionCharge = null;
    if (route.tier === 'frontier' && result?.ok) {
      recordFrontierInvocation();
      if (opts.frontierBudget && typeof opts.frontierBudget.spend === 'function') {
        frontierSessionCharge = opts.frontierBudget.spend(budgetedTokens, 'dashboard_chat');
      }
    }

    const structured = attachStructured(result, sources);
    const outputTokens = estimateTokensFromText(structured.answer || '');
    const estimatedCostCents = estimateCostCents({ inputTokens, outputTokens });
    const finalized = finalizeRequestEnvelope(envelope, {
      outcome: structured.ok ? 'ok' : 'error',
      error: structured.ok ? null : structured.error,
      model: structured.model || route.model,
      tier: route.tier,
      provider: route.provider,
      inputTokens,
      outputTokens,
      estimatedCostCents,
      budget: { ...budgetDecision, route, frontierSessionCharge },
      retrieval: retrievalSummary,
      qualityTier: quality.qualityTier,
      structured: {
        ok: structured.structuredValid !== false && structured.ok !== false,
        mode: structured.structuredMode || null,
        grounded: structured.structured?.grounded ?? null,
      },
    });

    const resolvedModel = structured.model || route.model;
    const privacyRoute = route.provider === 'local'
      ? 'Local, no cloud'
      : `BYO model (${route.provider})`;
    return {
      ...structured,
      model: resolvedModel,
      provider: route.provider,
      privacyRoute,
      qualityTier: quality.qualityTier,
      semanticClaimsAllowed: quality.semanticClaimsAllowed,
      degradedReasons: quality.degradedReasons,
      envelope: finalized,
    };
  } catch (err) {
    const safeMessage = (err && err.message) ? String(err.message).split('\n')[0].slice(0, 100) : 'An unexpected error occurred.';
    return {
      ok: false,
      error: 'network',
      message: safeMessage,
      sources,
      qualityTier: quality.qualityTier,
      semanticClaimsAllowed: quality.semanticClaimsAllowed,
      envelope: finalizeRequestEnvelope(envelope, {
        outcome: 'error',
        error: 'network',
        retrieval: retrievalSummary,
        qualityTier: quality.qualityTier,
        budget: { ...budgetDecision, route },
        tier: route.tier,
        provider: route.provider,
      }),
    };
  }
}

module.exports = {
  answerDataQuestion,
  buildChatPrompt,
  buildGeminiGenerationConfig,
  estimateGeminiModelCostCents,
  normalizeGeminiModel,
  parseGeminiAnswer,
  retrieveContext,
  retrieveHybridLessonContext,
  resolveBudgetedProviderRoute,
  DEFAULT_MODEL,
  MAX_QUESTION_CHARS,
};
