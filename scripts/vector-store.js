'use strict';

const { tenantDataScope } = require('./feedback-scope');

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { ensureDir } = require('./fs-utils');
const {
  resolveEmbeddingProfile,
  writeModelFitReport,
  resolveFeedbackDir,
} = require('./local-model-profile');
const {
  prepareEmbeddingText,
  normalizeEmbeddingKind,
  resolveGeminiEmbeddingConfig,
  resolveGeminiModelResource,
  resolveGeminiTaskType,
} = require('./gemini-embedding-policy');
const { runStep } = require('./durability/step');

const DEFAULT_FEEDBACK_DIR = resolveFeedbackDir();
const DEFAULT_LANCE_DIR = path.join(DEFAULT_FEEDBACK_DIR, 'lancedb');

// Module-level cache — prevents re-importing on every upsertFeedback() call
// First ESM import takes ~200ms; second is instant from cache.
let _lancedb = null;
let _lancedbLoader = null;
const _pipelineCache = new Map();
let _lastEmbeddingProfile = null;
let _pipelineLoader = null;
let _geminiEmbedderForTests = null;
const TABLE_NAME = 'thumbgate_memories';
const FEATURE_HASH_DIMENSIONS = 384;


/**
 * Matryoshka / MRL-style dimensionality reduction: keep leading dims and
 * re-L2-normalize so cosine similarity stays valid after truncation.
 * Safe no-op when target is missing, non-positive, or >= full vector length.
 */
function l2NormalizeVector(vector) {
  if (!Array.isArray(vector) || vector.length === 0) return vector;
  const numbers = vector.map(Number);
  const norm = Math.sqrt(numbers.reduce((sum, value) => sum + (value * value), 0));
  if (!Number.isFinite(norm) || norm === 0) {
    const zero = numbers.slice();
    zero[0] = 1;
    return zero;
  }
  return numbers.map((value) => value / norm);
}

function resolveOutputDimensionality(options = {}, env = process.env) {
  const provider = String(options.provider || options.embeddingProvider || '').toLowerCase();
  const geminiOnly = provider === 'gemini' || options.geminiManaged === true;
  const candidates = [
    options.outputDimensionality,
    options.dimensions,
    options.matryoshkaDim,
    env.THUMBGATE_MATRYOSHKA_DIM,
    env.THUMBGATE_EMBED_DIM,
  ];
  // Gemini-only dim must not reshape Ollama / transformers / feature-hash vectors.
  if (geminiOnly) {
    candidates.push(env.THUMBGATE_GEMINI_EMBED_DIM);
  }
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return null;
}

function applyMatryoshkaDimensionality(vector, targetDim) {
  if (!Array.isArray(vector) || vector.length === 0) return vector;
  const dim = Number(targetDim);
  if (!Number.isFinite(dim) || dim <= 0 || dim >= vector.length) {
    return vector.map(Number);
  }
  return l2NormalizeVector(vector.slice(0, Math.floor(dim)));
}

function embeddingFingerprintFor(profile, length) {
  const active = profile && profile.activeProfile;
  if (!profile || !active) return null;
  return [profile.source, active.id, embeddingSpaceModelKey(active), length || 0].filter(Boolean).join(':') || null;
}

/**
 * Every embedding carries the fingerprint of the provider that produced it as a
 * non-enumerable property, captured right when the vector is produced, so
 * identity checks never depend on global state another call may have changed.
 */
function finalizeEmbedding(vector, options = {}) {
  const out = applyMatryoshkaDimensionality(vector, resolveOutputDimensionality(options));
  if (Array.isArray(out)) {
    try {
      Object.defineProperty(out, 'embeddingFingerprint', {
        value: embeddingFingerprintFor(_lastEmbeddingProfile, out.length),
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      /* frozen arrays keep the global fallback */
    }
  }
  return out;
}


let _explicitVectorStoreEngine = null;

function resolveVectorBackend(env = process.env) {
  if (tenantDataScope()) return 'lancedb';
  if (_explicitVectorStoreEngine) return _explicitVectorStoreEngine;
  const explicit = String(env.THUMBGATE_VECTOR_BACKEND || '').trim().toLowerCase();
  if (explicit === 'hotdata') return 'hotdata';
  if (explicit === 'lancedb') return 'lancedb';
  if (env.HOTDATA_API_KEY && env.HOTDATA_WORKSPACE_ID && env.HOTDATA_DATABASE_ID) return 'hotdata';
  return 'lancedb';
}

function getVectorStoreEngine() {
  return tenantDataScope() ? 'lancedb' : (_explicitVectorStoreEngine || resolveVectorBackend());
}

function setVectorStoreEngine(engine) {
  _explicitVectorStoreEngine = engine;
  if (engine) {
    process.env.THUMBGATE_VECTOR_BACKEND = engine;
  } else {
    delete process.env.THUMBGATE_VECTOR_BACKEND;
  }
}

async function getLanceDB() {
  if (_lancedbLoader) {
    if (!_lancedb) _lancedb = await _lancedbLoader();
    return _lancedb;
  }
  if (resolveVectorBackend() === 'hotdata') {
    const hotdataModPath = path.join(__dirname, '..', 'adapters', 'hotdata', 'hotdata-vector-store');
    const { createHotdataLanceAdapter } = require(hotdataModPath);
    return createHotdataLanceAdapter();
  }
  if (!_lancedb) {
    _lancedb = await import('@lancedb/lancedb');
  }
  return _lancedb;
}

function getFeedbackDir() {
  return resolveFeedbackDir();
}

function getLanceDir() {
  const subdir = resolveVectorBackend() === 'hotdata' ? 'hotdata' : 'lancedb';
  return path.join(getFeedbackDir(), subdir);
}


function truncateForEmbedding(text, maxChars) {
  const raw = String(text || '');
  if (!maxChars || raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars);
}

async function loadPipelineForProfile(profile) {
  const dtype = profile.dtype || 'fp32';
  const cacheKey = `${profile.model}::${dtype}`;
  if (_pipelineCache.has(cacheKey)) {
    return _pipelineCache.get(cacheKey);
  }

  if (process.env.THUMBGATE_VECTOR_FORCE_PRIMARY_FAILURE === 'true' && profile.id !== 'fallback') {
    throw new Error('Forced primary embedding profile failure');
  }

  const pipeline = _pipelineLoader || (await import('@huggingface/transformers')).pipeline;
  // transformers.js v3+ picks weights by dtype; the old quantized flag is ignored.
  const pipe = await pipeline('feature-extraction', profile.model, { dtype });
  _pipelineCache.set(cacheKey, pipe);
  return pipe;
}

function hasLocalTransformerProvider() {
  if (_pipelineLoader) return true;
  try {
    require.resolve('@huggingface/transformers');
    return true;
  } catch {
    return false;
  }
}

function getOllamaEmbeddingConfig() {
  const model = String(process.env.THUMBGATE_OLLAMA_EMBED_MODEL || '').trim();
  let endpoint = String(
    process.env.THUMBGATE_OLLAMA_ENDPOINT
    || process.env.OLLAMA_HOST
    || 'http://127.0.0.1:11434',
  ).trim();
  if (endpoint && !/^https?:\/\//i.test(endpoint)) endpoint = `http://${endpoint}`;
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  return {
    enabled: Boolean(model),
    model,
    endpoint,
    timeoutMs: Math.max(
      250,
      Math.min(30_000, Number(process.env.THUMBGATE_OLLAMA_TIMEOUT_MS) || 10_000),
    ),
  };
}

/**
 * Synchronous capability check used by hot-path routing. This reports only
 * semantic providers, never the deterministic feature-hash degradation.
 */
function getOpenAICompatibleEmbeddingConfig(env = process.env) {
  const providerHint = String(env.THUMBGATE_EMBED_PROVIDER || '').trim().toLowerCase();
  const baseUrlRaw = String(
    env.THUMBGATE_OPENAI_EMBED_BASE_URL
    || env.DASHSCOPE_BASE_URL
    || '',
  ).trim();
  const isDashscopeHint = ['dashscope', 'qwen', 'model-studio', 'openai-compatible'].includes(providerHint)
    || /dashscope/i.test(baseUrlRaw);
  const apiKey = String(
    env.THUMBGATE_OPENAI_EMBED_API_KEY
    || env.DASHSCOPE_API_KEY
    || env.QWEN_API_KEY
    || '',
  ).trim();
  let baseUrl = baseUrlRaw
    || (isDashscopeHint ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' : '');
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = `https://${baseUrl}`;
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);

  const model = String(
    env.THUMBGATE_OPENAI_EMBED_MODEL
    || env.THUMBGATE_QWEN_EMBED_MODEL
    || (isDashscopeHint ? 'text-embedding-v4' : ''),
  ).trim();
  const dimRaw = Number(env.THUMBGATE_OPENAI_EMBED_DIM || env.THUMBGATE_QWEN_EMBED_DIM || 0);
  const dimensions = Number.isFinite(dimRaw) && dimRaw > 0 ? Math.floor(dimRaw) : null;

  return {
    enabled: Boolean(apiKey && baseUrl && model && (isDashscopeHint || providerHint === 'openai-compatible' || baseUrlRaw)),
    provider: /dashscope/i.test(baseUrl) || isDashscopeHint ? 'dashscope' : 'openai-compatible',
    apiKey,
    baseUrl,
    model,
    dimensions,
    endpoint: baseUrl ? `${baseUrl}/embeddings` : null,
    timeoutMs: Math.max(
      250,
      Math.min(30_000, Number(env.THUMBGATE_OPENAI_EMBED_TIMEOUT_MS) || 15_000),
    ),
  };
}

let _openaiEmbedderForTests = null;

/**
 * OpenAI-compatible embeddings (DashScope text-embedding-v4 / Model Studio).
 * Supports Matryoshka dims when the provider accepts `dimensions`.
 */
async function embedWithOpenAICompatible(text, options = {}) {
  const config = options.config || getOpenAICompatibleEmbeddingConfig(options.env || process.env);
  if (!config.enabled && !_openaiEmbedderForTests) {
    throw new Error('OpenAI-compatible embeddings requested but base URL, model, or API key is missing');
  }

  if (_openaiEmbedderForTests) {
    return _openaiEmbedderForTests(text, config, options);
  }

  if (typeof fetch !== 'function') {
    throw new TypeError('OpenAI-compatible embeddings require global fetch (Node 18.18+).');
  }

  const body = {
    model: config.model,
    input: String(text || ''),
  };
  const dim = resolveOutputDimensionality({
    ...options,
    provider: config.provider,
    dimensions: options.dimensions || config.dimensions,
  }) || config.dimensions;
  if (dim) body.dimensions = dim;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let response;
  try {
    response = await fetch(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    throw new Error(`OpenAI-compatible embedding service unavailable: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(
      `OpenAI-compatible embedding request failed: ${response.status} ${response.statusText}`
      + `${errBody ? ` — ${errBody.slice(0, 240)}` : ''}`,
    );
  }

  const payload = await response.json();
  const values = payload
    && Array.isArray(payload.data)
    && payload.data[0]
    && Array.isArray(payload.data[0].embedding)
    ? payload.data[0].embedding
    : null;

  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('OpenAI-compatible embedding response did not include vector values');
  }

  return values.map(Number);
}

function hasSemanticEmbeddingProvider() {
  if (process.env.THUMBGATE_VECTOR_STUB_EMBED === 'true') return true;
  if (getOpenAICompatibleEmbeddingConfig().enabled) return true;
  if (getOllamaEmbeddingConfig().enabled) return true;
  if (hasLocalTransformerProvider()) return true;
  try {
    const config = resolveGeminiEmbeddingConfig();
    return config.provider === 'coreai' || Boolean(config.apiKey);
  } catch {
    return false;
  }
}

function fnv1a32(value) {
  let hash = 0x811c9dc5;
  const bytes = Buffer.from(String(value), 'utf8');
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function addHashedFeature(vector, feature, weight) {
  const hash = fnv1a32(feature);
  const index = hash % vector.length;
  const sign = (hash & 0x80000000) === 0 ? 1 : -1;
  vector[index] += sign * weight;
}

function embedWithFeatureHash(text) {
  const vector = new Array(FEATURE_HASH_DIMENSIONS).fill(0);
  const tokens = String(text || '').toLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    addHashedFeature(vector, `token:${token}`, 1);
    if (index > 0) {
      addHashedFeature(vector, `bigram:${tokens[index - 1]}:${token}`, 0.6);
    }

    const bounded = `^${token.slice(0, 64)}$`;
    for (let offset = 0; offset <= bounded.length - 3; offset += 1) {
      addHashedFeature(vector, `trigram:${bounded.slice(offset, offset + 3)}`, 0.3);
    }
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + (value * value), 0));
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((value) => value / norm);
}

async function getEmbeddingPipeline() {
  const resolved = resolveEmbeddingProfile();
  const report = writeModelFitReport(getFeedbackDir(), { resolved }).report;

  try {
    const pipe = await loadPipelineForProfile(resolved.selectedProfile);
    _lastEmbeddingProfile = {
      ...report,
      activeProfile: resolved.selectedProfile,
      fallbackUsed: false,
    };
    return { pipe, profile: _lastEmbeddingProfile };
  } catch (primaryError) {
    const fallback = resolved.fallbackProfile;
    if (fallback.model !== resolved.selectedProfile.model) {
      console.warn(
        `[vector-store] Embedding model ${resolved.selectedProfile.model} failed to load (${primaryError.message}); falling back to ${fallback.model}.`,
      );
    }
    const pipe = await loadPipelineForProfile(fallback);
    _lastEmbeddingProfile = {
      ...report,
      activeProfile: fallback,
      fallbackUsed: true,
      fallbackReason: primaryError.message,
    };
    writeModelFitReport(getFeedbackDir(), {
      resolved: {
        ...resolved,
        selectedProfile: fallback,
      },
    });
    return { pipe, profile: _lastEmbeddingProfile };
  }
}

// Stub embed support for unit tests — avoids HuggingFace ONNX model download.
// Set THUMBGATE_VECTOR_STUB_EMBED=true to get a deterministic 384-dim unit vector.
// The real embed() is used in production and integration tests
// (gated by absence of this env var).
async function embedWithGemini(text, options = {}) {
  const config = resolveGeminiEmbeddingConfig();
  if (!config.apiKey && !_geminiEmbedderForTests) {
    throw new Error('Gemini embeddings requested but no GEMINI_API_KEY, GOOGLE_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY is configured');
  }

  const preparedText = prepareEmbeddingText({
    content: text,
    kind: options.kind,
    task: options.task || config.defaultTask,
    title: options.title,
  });

  if (_geminiEmbedderForTests) {
    return _geminiEmbedderForTests(preparedText, config, options);
  }

  if (typeof fetch !== 'function') {
    throw new TypeError('Gemini embeddings require global fetch. Use Node 18.18+ or the local embedding provider.');
  }

  const modelResource = resolveGeminiModelResource(config.model);
  const requestBody = {
    model: modelResource,
    content: {
      parts: [{ text: preparedText }],
    },
    outputDimensionality: resolveOutputDimensionality(options) || config.outputDimensionality,
  };
  const taskType = resolveGeminiTaskType({
    kind: options.kind,
    task: options.task || config.defaultTask,
  });
  if (taskType) {
    requestBody.taskType = taskType;
  }
  if (taskType === 'RETRIEVAL_DOCUMENT' && options.title) {
    requestBody.title = String(options.title);
  }

  const endpoint = `${config.apiBaseUrl}/${modelResource}:embedContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Gemini embedding request failed: ${response.status} ${response.statusText}${body ? ` — ${body.slice(0, 240)}` : ''}`);
  }

  const payload = await response.json();
  const values = payload && (
    (payload.embedding && payload.embedding.values)
    || (Array.isArray(payload.embeddings) && payload.embeddings[0] && payload.embeddings[0].values)
  );

  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('Gemini embedding response did not include vector values');
  }

  return values.map(Number);
}

async function embedWithCoreAI(text, options = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Core AI is only supported on macOS');
  }
  const endpoint = process.env.THUMBGATE_COREAI_ENDPOINT || 'http://localhost:8088';
  try {
    const res = await fetch(`${endpoint}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, options }),
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const payload = await res.json();
      if (Array.isArray(payload.embedding)) {
        return payload.embedding.map(Number);
      }
    }
  } catch (err) {
    throw new Error(`Core AI local service unavailable: ${err.message}`);
  }
  throw new Error('Core AI local service did not return a valid embedding');
}

async function embedWithOllama(text, options = {}) {
  const config = getOllamaEmbeddingConfig();
  if (!config.enabled) {
    throw new Error('Ollama embeddings require THUMBGATE_OLLAMA_EMBED_MODEL');
  }
  if (typeof fetch !== 'function') {
    throw new TypeError('Ollama embeddings require global fetch. Use Node 18.18+.');
  }

  // Apply Nomic-style asymmetric prefixes. nomic-embed-text was trained
  // with "search_query:" / "search_document:" role prefixes, which improve
  // query-document matching fidelity on the dense retrieval path.
  const kind = normalizeEmbeddingKind(options.kind);
  let inputText = String(text || '');
  if (kind === 'query') {
    inputText = `search_query: ${inputText}`;
  } else if (kind === 'document') {
    inputText = `search_document: ${inputText}`;
  }

  let response;
  try {
    response = await fetch(`${config.endpoint}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        input: inputText,
        truncate: true,
        dimensions: resolveOutputDimensionality(options) || undefined,
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    throw new Error(`Ollama embedding service unavailable: ${error.message}`);
  }

  if (!response.ok) {
    throw new Error(`Ollama embedding request failed: ${response.status} ${response.statusText}`);
  }
  const payload = await response.json();
  const vector = Array.isArray(payload.embeddings) ? payload.embeddings[0] : null;
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error('Ollama embedding response did not include vector values');
  }
  return vector.map(Number);
}

async function tryGeminiManagedEmbedding(text, options, geminiConfig) {
  if (!geminiConfig.apiKey && !_geminiEmbedderForTests) {
    return null;
  }
  try {
    const vector = await embedWithGemini(text, options);
    _lastEmbeddingProfile = {
      generatedAt: new Date().toISOString(),
      source: 'managed',
      activeProfile: {
        id: 'gemini',
        model: geminiConfig.model,
        outputDimensionality: geminiConfig.outputDimensionality,
        task: options.task || geminiConfig.defaultTask,
        rationale: geminiConfig.enabled
          ? 'Managed Gemini Embedding 2 path with task-specific query/document prefixes.'
          : 'Managed Gemini Embedding 2 fallback after local providers exhausted.',
      },
      fallbackUsed: !geminiConfig.enabled,
      ...(!geminiConfig.enabled ? { fallbackReason: 'local_providers_exhausted' } : {}),
    };
    return vector;
  } catch (geminiError) {
    if (!geminiConfig.fallbackToLocal) {
      throw geminiError;
    }
    // Do not log raw provider/user-controlled error text (Sonar jssecurity:S5145).
    const code = geminiError && (geminiError.code || geminiError.name || 'Error');
    console.warn(`Gemini embedding fallback: ${code}`);
    return null;
  }
}

async function embed(text, options = {}) {
  if (process.env.THUMBGATE_VECTOR_STUB_EMBED === 'true') {
    // Deterministic 384-dim unit vector: first element = 1.0, rest = 0.0
    const stub = Array(384).fill(0);
    stub[0] = 1.0;
    return finalizeEmbedding(stub, options);
  }
  const geminiConfig = resolveGeminiEmbeddingConfig();
  if (geminiConfig.provider === 'coreai') {
    try {
      const vector = await embedWithCoreAI(text, options);
      _lastEmbeddingProfile = {
        generatedAt: new Date().toISOString(),
        source: 'local-coreai',
        activeProfile: {
          id: 'coreai',
          model: 'Core AI local model',
          outputDimensionality: vector.length,
          task: options.task || 'code retrieval',
          rationale: 'Local Core AI Apple Silicon accelerated path.',
        },
        fallbackUsed: false,
      };
      return finalizeEmbedding(vector, options);
    } catch (coreaiError) {
      console.warn(`Core AI embedding failed, falling back to local: ${coreaiError.message}`);
    }
  }
  const openaiEmbedConfig = getOpenAICompatibleEmbeddingConfig();
  if (openaiEmbedConfig.enabled) {
    try {
      const vector = await embedWithOpenAICompatible(text, {
        ...options,
        config: openaiEmbedConfig,
      });
      _lastEmbeddingProfile = {
        generatedAt: new Date().toISOString(),
        source: openaiEmbedConfig.provider === 'dashscope' ? 'dashscope' : 'openai-compatible',
        activeProfile: {
          id: openaiEmbedConfig.provider,
          model: openaiEmbedConfig.model,
          outputDimensionality: vector.length,
          task: options.task || 'code retrieval',
          rationale: 'OpenAI-compatible embedding (DashScope text-embedding-v4 / Model Studio).',
          qualityTier: 'production',
        },
        fallbackUsed: false,
      };
      return finalizeEmbedding(vector, {
        ...options,
        provider: openaiEmbedConfig.provider,
        dimensions: openaiEmbedConfig.dimensions,
      });
    } catch (openaiEmbedError) {
      const code = openaiEmbedError && (openaiEmbedError.code || openaiEmbedError.name || 'Error');
      console.warn(`OpenAI-compatible embedding fallback: ${code}`);
    }
  }
  const ollamaConfig = getOllamaEmbeddingConfig();
  if (ollamaConfig.enabled) {
    try {
      const vector = await embedWithOllama(text, options);
      _lastEmbeddingProfile = {
        generatedAt: new Date().toISOString(),
        source: 'local-ollama',
        activeProfile: {
          id: 'ollama',
          model: ollamaConfig.model,
          outputDimensionality: vector.length,
          task: options.task || 'code retrieval',
          rationale: 'Explicit local Ollama semantic embedding provider.',
          qualityTier: 'production',
        },
        fallbackUsed: false,
      };
      return finalizeEmbedding(vector, options);
    } catch (ollamaError) {
      console.warn(`Ollama embedding failed, falling back: ${ollamaError.message}`);
    }
  }
  if (geminiConfig.enabled) {
    const vector = await tryGeminiManagedEmbedding(text, options, geminiConfig);
    if (vector) return finalizeEmbedding(vector, { ...options, provider: 'gemini', geminiManaged: true });
  }
  if (hasLocalTransformerProvider()) {
    try {
      const { pipe, profile } = await getEmbeddingPipeline();
      const output = await pipe(truncateForEmbedding(text, profile.activeProfile.maxChars), {
        pooling: profile.activeProfile.pooling || 'mean',
        normalize: true,
      });
      // Another call may have replaced the global profile while this one awaited.
      _lastEmbeddingProfile = profile;
      return finalizeEmbedding(Array.from(output.data), options); // Float32Array -> plain number[] for LanceDB Arrow serialization
    } catch (transformerError) {
      console.warn(`Transformers.js embedding fallback: ${transformerError.message}`);
    }
  }

  // Gemini managed fallback — only when API key present but Gemini is not the
  // explicitly selected provider. Honors fallbackToLocal in the catch block
  // so that THUMBGATE_GEMINI_EMBED_FALLBACK_LOCAL=false makes Gemini mandatory.
  if (geminiConfig.apiKey && !geminiConfig.enabled) {
    const vector = await tryGeminiManagedEmbedding(text, options, geminiConfig);
    if (vector) return finalizeEmbedding(vector, { ...options, provider: 'gemini', geminiManaged: true });
  }

  const vector = embedWithFeatureHash(text);
  // Feature-hash is a last-resort degrade, not production semantic quality.
  // Callers (prove/eval/chat health) must treat quality_tier=degraded.
  _lastEmbeddingProfile = {
    generatedAt: new Date().toISOString(),
    source: 'built-in',
    activeProfile: {
      id: 'feature-hash-v1',
      model: 'ThumbGate feature hashing',
      outputDimensionality: FEATURE_HASH_DIMENSIONS,
      task: options.task || 'code retrieval',
      rationale: 'DEGRADED: deterministic zero-dependency hash embedding — not semantic. Configure Gemini or local transformers for production retrieval quality.',
      qualityTier: 'degraded',
    },
    fallbackUsed: true,
    fallbackReason: 'no_managed_or_transformer_embedder',
  };
  return finalizeEmbedding(vector, options);
}


const IDENTITY_FILE = 'embedding-identity.json';
const REEMBED_BACKUP_FILE = 'embedding-reembed-backup.json';
const STORE_LOCK_FILE = 'embedding-store.lock';
const STORE_LOCK_WAIT_MS = 30000;
const STORE_LOCK_HEARTBEAT_MS = 10 * 1000;
const STORE_LOCK_STALE_MS = 60 * 1000;
const _storeLocks = new Map();

function readStoreLockOwner(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function storeLockOwnerAlive(owner) {
  if (!owner || !Number(owner.pid)) return false;
  // A lock from another host can only be judged by its heartbeat.
  if (owner.host && owner.host !== os.hostname()) return false;
  try {
    process.kill(Number(owner.pid), 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Take the store lock file. The owner refreshes its mtime every
 * STORE_LOCK_HEARTBEAT_MS; a lock is reclaimed only when its heartbeat is older
 * than STORE_LOCK_STALE_MS and its owner process is gone (or on another host).
 * Returns the owner token, or null when the lock stays busy past the wait.
 */
async function acquireStoreFileLock(lockPath, waitMs = STORE_LOCK_WAIT_MS) {
  const deadline = Date.now() + waitMs;
  const token = crypto.randomUUID();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    if (!fs.existsSync(lockPath + '.reclaim')) {
      try {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600 });
        return token;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
      }
    }
    // Only one waiter at a time may judge and remove a stale lock. The guard is a
    // directory created atomically; while it is held, nobody else reclaims or
    // creates the lock, so a live replacement can never be moved aside.
    const guard = lockPath + '.reclaim';
    let guarding = false;
    try {
      try {
        fs.mkdirSync(guard);
        guarding = true;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
        try {
          const guardAge = Date.now() - fs.statSync(guard).mtimeMs;
          if (guardAge > STORE_LOCK_STALE_MS) fs.rmSync(guard, { recursive: true, force: true });
        } catch {
          /* guard changed */
        }
      }
      if (guarding) {
        let exists = true;
        let owner = null;
        let age = 0;
        try {
          owner = readStoreLockOwner(lockPath);
          age = Date.now() - fs.statSync(lockPath).mtimeMs;
        } catch {
          exists = false;
        }
        if (!exists) {
          // Nobody holds the lock: create it ourselves while the guard is held.
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600 });
          return token;
        }
        if (age > STORE_LOCK_STALE_MS && !storeLockOwnerAlive(owner)) {
          fs.rmSync(lockPath, { force: true });
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600 });
          return token;
        }
      }
    } catch {
      /* lock changed under us; retry */
    } finally {
      if (guarding) fs.rmSync(guard, { recursive: true, force: true });
    }
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Serialize work on one vector store: re-embed migrations, feedback writes and
 * searches. An in-process queue orders callers in this process, and an exclusive
 * lock file orders processes, so a migration snapshot can never overwrite a
 * write that landed after it was taken.
 */
async function withStoreLock(lanceDir, fn) {
  const previous = _storeLocks.get(lanceDir) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  _storeLocks.set(lanceDir, chained);
  await previous;
  const lockPath = path.join(lanceDir, STORE_LOCK_FILE);
  let held = null;
  let heartbeat = null;
  try {
    held = await acquireStoreFileLock(lockPath);
    if (held) {
      const token = held;
      heartbeat = setInterval(() => {
        try {
          const owner = readStoreLockOwner(lockPath);
          if (owner && owner.token === token) {
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          }
        } catch {
          /* next beat retries */
        }
      }, STORE_LOCK_HEARTBEAT_MS);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
    }
    if (!held) {
      const err = new Error('vector store ' + lanceDir + ' is locked by another process');
      err.code = 'VECTOR_STORE_LOCKED';
      throw err;
    }
    return await fn();
  } finally {
    try {
      if (heartbeat) clearInterval(heartbeat);
      if (held) {
        const owner = readStoreLockOwner(lockPath);
        if (owner && owner.token === held) fs.rmSync(lockPath, { force: true });
      }
    } catch (err) {
      console.warn('[vector-store] Could not remove the store lock file (' + (err && err.message ? err.message : err) + '); it is reclaimed once its owner exits.');
    } finally {
      release();
      if (_storeLocks.get(lanceDir) === chained) _storeLocks.delete(lanceDir);
    }
  }
}

/**
 * Model segment of an embedding identity. For local transformers.js profiles the
 * pooling and dtype change the vector space too, so they are part of the key
 * (for example "Xenova/bge-small-en-v1.5#cls@fp32").
 */
function embeddingSpaceModelKey(active) {
  if (!active || !active.model) return null;
  if (!active.pooling) return active.model;
  return active.model + '#' + active.pooling + '@' + (active.dtype || 'fp32');
}

/**
 * Identity of the embedding space that produced `vector`, in the same format the
 * lesson embedding cache uses: source:profile:model:dimension. Null when unknown
 * or degraded (feature hashing), so callers never pin a degraded space.
 */
function currentEmbeddingIdentity(vector) {
  const id = vector && typeof vector.embeddingFingerprint === 'string'
    ? vector.embeddingFingerprint
    : embeddingFingerprintFor(_lastEmbeddingProfile, Array.isArray(vector) ? vector.length : 0);
  if (!id || /(?:built-in|feature-hash)/i.test(id)) return null;
  return id;
}

// 'missing' only when the sidecar does not exist (a legacy table). Any other
// read or parse failure is 'unreadable', which must never enable legacy adoption.
function readStoredIdentityState(lanceDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(lanceDir, IDENTITY_FILE), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', identity: null };
    return { status: 'unreadable', identity: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.identity === 'string') return { status: 'ok', identity: parsed.identity };
  } catch {
    /* fall through */
  }
  return { status: 'unreadable', identity: null };
}

function readStoredIdentity(lanceDir) {
  return readStoredIdentityState(lanceDir).identity;
}

function writeStoredIdentity(lanceDir, identity) {
  try {
    const target = path.join(lanceDir, IDENTITY_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    const parts = String(identity).split(':');
    const dimension = Number(parts[parts.length - 1]) || null;
    const space = parts.length >= 2 ? parts[parts.length - 2] : '';
    const match = /^(.*?)(?:#([^@]+)@(.+))?$/.exec(space) || [];
    const record = {
      identity,
      model: match[1] || null,
      dimension,
      pooling: match[2] || null,
      dtype: match[3] || null,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(lanceDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    console.warn('[vector-store] Could not record the embedding identity (' + (err && err.message ? err.message : err) + ').');
    return false;
  }
}

function removeStoredIdentity(lanceDir) {
  try {
    fs.rmSync(path.join(lanceDir, IDENTITY_FILE), { force: true });
  } catch {
    /* best-effort */
  }
}

function toJsonSafeRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_')) continue;
    if (key === 'vector') {
      out.vector = toPlainVector(value);
    } else if (typeof value === 'bigint') {
      out[key] = Number(value);
    } else if (value && typeof value === 'object' && typeof value.toJSON === 'function') {
      out[key] = value.toJSON();
    } else {
      out[key] = value;
    }
  }
  return out;
}

async function readAllRows(table) {
  let count = null;
  if (typeof table.countRows === 'function') {
    count = Number(await table.countRows());
    if (count === 0) return [];
  }
  let query = table.query();
  // Some backends (Hotdata) cap an unbounded query at 10 rows; ask for all of them.
  if (count && typeof query.limit === 'function') query = query.limit(count);
  const rows = await query.toArray();
  if (count != null && rows.length < count) {
    throw new Error('read ' + rows.length + ' of ' + count + ' stored rows');
  }
  return rows;
}

function writeReembedBackup(lanceDir, rows, previousIdentity, targetIdentity) {
  fs.mkdirSync(lanceDir, { recursive: true });
  const target = path.join(lanceDir, REEMBED_BACKUP_FILE);
  const tmp = target + '.' + process.pid + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({
      previousIdentity: previousIdentity || null,
      targetIdentity: targetIdentity || null,
      rows: rows.map(toJsonSafeRow),
    }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

/**
 * Finish or roll back a re-embed that was interrupted. The migration counts as
 * committed only when the new identity was recorded and the rebuilt table holds
 * every row; anything else restores the original rows and identity from the
 * backup, so the stored identity always describes the stored vectors.
 */
async function recoverInterruptedReembed(db, lanceDir) {
  const backupPath = path.join(lanceDir, REEMBED_BACKUP_FILE);
  if (!fs.existsSync(backupPath)) return;
  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const rows = Array.isArray(backup.rows) ? backup.rows : [];
  const names = await db.tableNames();
  let current = 0;
  if (names.includes(TABLE_NAME)) {
    const table = await db.openTable(TABLE_NAME);
    current = typeof table.countRows === 'function' ? Number(await table.countRows()) : rows.length;
  }
  const committed = Boolean(backup.targetIdentity)
    && readStoredIdentity(lanceDir) === backup.targetIdentity
    && current >= rows.length;
  if (!committed) {
    if (names.includes(TABLE_NAME)) {
      if (typeof db.dropTable !== 'function') throw new Error('cannot roll back an interrupted re-embed without dropTable');
      await db.dropTable(TABLE_NAME);
    }
    if (rows.length) await db.createTable(TABLE_NAME, rows);
    if (backup.previousIdentity) writeStoredIdentity(lanceDir, backup.previousIdentity);
    else removeStoredIdentity(lanceDir);
    console.warn('[vector-store] Restored ' + rows.length + ' feedback rows from an interrupted re-embed.');
  }
  fs.rmSync(backupPath, { force: true });
}

function toPlainVector(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (value && typeof value.toArray === 'function') return Array.from(value.toArray(), Number);
  if (value && typeof value[Symbol.iterator] === 'function') return Array.from(value, Number);
  return null;
}

/**
 * Re-embed every stored row's text with the active embedder when the stored
 * vector space belongs to a different model (same dimension included). Rows are
 * only replaced when every row re-embeds into the active identity, so a table is
 * never left half in one space and half in another.
 */
async function reembedTableForIdentity(db, table, identity, dim, lanceDir) {
  if (!identity || typeof table.query !== 'function' || typeof db.dropTable !== 'function') return false;
  const rows = await readAllRows(table);
  const rebuilt = [];
  for (const row of rows) {
    const text = String(row.text || row.context || '');
    const vector = await embed(text, {
      kind: 'document',
      task: 'code retrieval',
      title: row.id || 'thumbgate feedback',
    });
    const rowIdentity = currentEmbeddingIdentity(vector);
    if (!Array.isArray(vector) || vector.length !== dim || rowIdentity !== identity) {
      console.warn(
        `[vector-store] Re-embed for identity change stopped: row ${row.id} came back as ${rowIdentity || 'unknown'} (expected ${identity}); keeping the stored table and skipping semantic ranking.`,
      );
      return false;
    }
    const clean = {};
    for (const [key, value] of Object.entries(row)) {
      if (key.startsWith('_')) continue;
      clean[key] = key === 'vector' ? vector : value;
    }
    clean.vector = vector;
    rebuilt.push(clean);
  }
  // Keep the original rows on disk until the rebuilt table and new identity are
  // written; recoverInterruptedReembed restores them after a crash.
  const previousIdentity = readStoredIdentity(lanceDir);
  writeReembedBackup(lanceDir, rows, previousIdentity, identity);
  await db.dropTable(TABLE_NAME);
  try {
    if (rebuilt.length > 0) {
      await db.createTable(TABLE_NAME, rebuilt);
    }
  } catch (err) {
    console.warn('[vector-store] Re-embed could not write the rebuilt table (' + (err && err.message ? err.message : err) + '); restoring the original rows.');
    await recoverInterruptedReembed(db, lanceDir);
    return false;
  }
  if (!writeStoredIdentity(lanceDir, identity)) {
    // The rebuilt vectors cannot be labeled; roll back to the original rows and identity.
    await recoverInterruptedReembed(db, lanceDir);
    return false;
  }
  fs.rmSync(path.join(lanceDir, REEMBED_BACKUP_FILE), { force: true });
  console.warn(`[vector-store] Re-embedded ${rebuilt.length} stored feedback rows into ${identity}.`);
  return true;
}

async function reembedOrFailClosed(db, table, identity, dim, lanceDir) {
  try {
    return await reembedTableForIdentity(db, table, identity, dim, lanceDir);
  } catch (err) {
    console.warn('[vector-store] Re-embed for identity change failed (' + (err && err.message ? err.message : err) + '); keeping the stored table and skipping semantic ranking and writes.');
    try {
      await recoverInterruptedReembed(db, lanceDir);
    } catch {
      /* recovery is retried on the next call */
    }
    return false;
  }
}

async function ensureTableCompatibleWithVector(db, vector) {
  const dim = Array.isArray(vector) ? vector.length : 0;
  if (!dim) return;
  try {
    await recoverInterruptedReembed(db, getLanceDir());
  } catch (err) {
    console.warn('[vector-store] Could not recover an interrupted re-embed (' + (err && err.message ? err.message : err) + '); skipping semantic ranking.');
    return { compatible: false };
  }
  const tableNames = await db.tableNames();
  if (!tableNames.includes(TABLE_NAME)) return;
  try {
    const table = await db.openTable(TABLE_NAME);
    // Probe one row for stored vector length when available.
    let storedDim = null;
    if (typeof table.countRows === 'function') {
      const count = await table.countRows();
      if (count === 0) return;
    }
    if (typeof table.query === 'function') {
      try {
        const rows = await table.query().limit(1).toArray();
        const probe = rows && rows[0] ? toPlainVector(rows[0].vector) : null;
        if (probe && probe.length) {
          storedDim = probe.length;
        }
      } catch {
        /* fall through to schema path */
      }
    }
    if (storedDim == null && table.schema) {
      try {
        const schema = typeof table.schema === 'function' ? await table.schema() : table.schema;
        const vectorField = schema && (schema.fields || schema).find
          ? (schema.fields || schema).find((f) => f.name === 'vector' || f.name === 'embedding')
          : null;
        if (vectorField && vectorField.type && Number(vectorField.type.listSize || vectorField.type.length)) {
          storedDim = Number(vectorField.type.listSize || vectorField.type.length);
        }
      } catch {
        /* ignore */
      }
    }
    const lanceDir = getLanceDir();
    const identity = currentEmbeddingIdentity(vector);
    const storedState = readStoredIdentityState(lanceDir);
    if (storedState.status === 'unreadable') {
      console.warn('[vector-store] The stored embedding identity could not be read; skipping semantic ranking and writes.');
      return { compatible: false };
    }
    const stored = storedState.identity;
    if (!identity) {
      // Degraded (feature hash) or unknown provider: never rank against or append
      // to a table whose vectors came from a recorded model.
      if (stored && storedDim != null) {
        console.warn('[vector-store] Active embedding is degraded or unidentified; stored vectors are ' + stored + '. Skipping semantic ranking and writes.');
        return { compatible: false };
      }
      if (storedDim != null && storedDim !== dim) {
        console.warn('[vector-store] Embedding dimension changed (' + storedDim + ' -> ' + dim + ') for an unrecorded table; dropping ' + TABLE_NAME + '.');
        if (typeof db.dropTable === 'function') await db.dropTable(TABLE_NAME);
        else if (typeof table.delete === 'function') await table.delete('true');
      }
      return;
    }
    if (storedDim == null) {
      // Rows exist but their dimension could not be read: only a matching recorded
      // identity proves compatibility. Never relabel vectors we could not inspect.
      if (stored === identity) return undefined;
      console.warn('[vector-store] Could not read the stored vector dimension; keeping ' + (stored || 'the unrecorded table') + ' and skipping semantic ranking and writes.');
      return { compatible: false };
    }
    if (storedDim !== dim) {
      console.warn('[vector-store] Embedding dimension changed (' + storedDim + ' -> ' + dim + '); re-embedding stored rows into ' + identity + '.');
      return { compatible: await reembedOrFailClosed(db, table, identity, dim, lanceDir) };
    }
    // Same dimension, different model: never cosine across vector spaces.
    if (stored && stored !== identity) {
      console.warn('[vector-store] Embedding identity changed (' + stored + ' -> ' + identity + '); re-embedding stored rows.');
      return { compatible: await reembedOrFailClosed(db, table, identity, dim, lanceDir) };
    }
    if (!stored) {
      // Legacy table written before identities were recorded. Until 2026-12-16
      // the transformers default was MiniLM fp32, so adopt only that space;
      // any other active model (including the BGE default) re-embeds the rows.
      const legacyDefault = /Xenova\/all-MiniLM-L6-v2#mean@fp32:384$/;
      if (legacyDefault.test(identity)) {
        if (!writeStoredIdentity(lanceDir, identity)) return { compatible: false };
      } else {
        console.warn('[vector-store] Stored vectors have no recorded embedding identity and the active model is ' + identity + '; re-embedding stored rows.');
        return { compatible: await reembedOrFailClosed(db, table, identity, dim, lanceDir) };
      }
    }
  } catch (err) {
    console.warn(`[vector-store] dimension compatibility check failed: ${err && err.message ? err.message : err}`);
    // Compatibility could not be established: skip ranking and writes.
    return { compatible: false };
  }
}

async function upsertFeedback(feedbackEvent) {
  const lanceDir = getLanceDir();
  ensureDir(lanceDir);

  const { connect } = await getLanceDB();
  const db = await connect(lanceDir);

  const textForEmbedding = [
    feedbackEvent.context || '',
    (feedbackEvent.tags || []).join(' '),
    feedbackEvent.whatWentWrong || '',
    feedbackEvent.whatWorked || '',
  ].filter(Boolean).join('. ');

  // Embed is pure CPU/model work (managed, optional Transformers.js, built-in,
  // or stub) and deterministic for local providers.
  // for a given input, so no retry is needed here. Retry wraps the table
  // write below, which is the actual I/O failure surface.
  const vector = await embed(textForEmbedding, {
    kind: 'document',
    task: 'code retrieval',
    title: feedbackEvent.id || 'thumbgate feedback',
  });

  const record = {
    id: feedbackEvent.id,
    text: textForEmbedding,
    vector,
    signal: feedbackEvent.signal,
    tags: (feedbackEvent.tags || []).join(','),
    timestamp: feedbackEvent.timestamp,
    context: feedbackEvent.context || '',
  };

  // Wrap the actual LanceDB write with retry. LanceDB is local-disk in our
  // deployment but can fail on transient fs contention (EBUSY on Windows,
  // lock timeouts on WSL, disk-full edge cases). `feedbackEvent.id` already
  // acts as a stable row identity — re-running this step with the same
  // event produces the same row, so retries are safe.
  let identityMismatch = false;
  await runStep('vector-store.upsertFeedback', {
    retries: 2,
    logger: (msg) => console.warn(msg),
  }, async () => withStoreLock(lanceDir, async () => {
    const compat = await ensureTableCompatibleWithVector(db, vector);
    if (compat && compat.compatible === false) {
      // Stored rows are in a different vector space and could not be re-embedded.
      // Skip this write rather than append a vector from another model.
      identityMismatch = true;
      return;
    }
    const tableNames = await db.tableNames();
    const exists = tableNames.includes(TABLE_NAME);
    const table = exists ? await db.openTable(TABLE_NAME) : null;
    const empty = !exists || (typeof table.countRows === 'function' && Number(await table.countRows()) === 0);
    const writtenIdentity = currentEmbeddingIdentity(vector);
    // Record the identity before the first vector lands, so a table never holds
    // vectors whose model is unknown or mislabeled.
    const storedState = readStoredIdentityState(lanceDir);
    if (!empty && storedState.status === 'unreadable') {
      identityMismatch = true;
      return;
    }
    if (writtenIdentity && (empty || storedState.status === 'missing')) {
      if (!writeStoredIdentity(lanceDir, writtenIdentity)) {
        identityMismatch = true;
        return;
      }
    } else if (!writtenIdentity && empty) {
      removeStoredIdentity(lanceDir);
    }
    if (exists) {
      await table.add([record]);
    } else {
      await db.createTable(TABLE_NAME, [record]);
    }
  }));

  if (identityMismatch) {
    return { ok: false, store: resolveVectorBackend(), id: feedbackEvent.id, skipped: 'embedding_identity_mismatch' };
  }
  return { ok: true, store: resolveVectorBackend(), id: feedbackEvent.id };
}

async function searchSimilar(queryText, limit = 5) {
  const lanceDir = getLanceDir();
  ensureDir(lanceDir);

  const { connect } = await getLanceDB();
  const db = await connect(lanceDir);

  const hasTable = async () => (await db.tableNames()).includes(TABLE_NAME);
  const hasBackup = () => fs.existsSync(path.join(lanceDir, REEMBED_BACKUP_FILE));
  if (!(await hasTable()) && !hasBackup()) return [];

  const vector = await embed(queryText, {
    kind: 'query',
    task: 'code retrieval',
  });
  try {
    return await withStoreLock(lanceDir, async () => {
      // ensureTableCompatibleWithVector first finishes or rolls back an interrupted re-embed.
      const compat = await ensureTableCompatibleWithVector(db, vector);
      if (compat && compat.compatible === false) return [];
      if (!(await hasTable())) return [];
      const table = await db.openTable(TABLE_NAME);
      return table.search(vector).limit(limit).toArray();
    });
  } catch (err) {
    if (err && err.code === 'VECTOR_STORE_LOCKED') {
      console.warn('[vector-store] ' + err.message + '; skipping semantic ranking.');
      return [];
    }
    throw err;
  }
}

function getEmbeddingConfig() {
  return {
    ...resolveEmbeddingProfile(),
    managed: resolveGeminiEmbeddingConfig(),
  };
}

function getLastEmbeddingProfile() {
  return _lastEmbeddingProfile;
}

function setPipelineLoaderForTests(loader) {
  _pipelineLoader = loader;
  _pipelineCache.clear();
  _lastEmbeddingProfile = null;
}

function setLanceLoaderForTests(loader) {
  _lancedbLoader = loader;
  _lancedb = null;
}

function setGeminiEmbedderForTests(loader) {
  _geminiEmbedderForTests = loader;
  _lastEmbeddingProfile = null;
}

function setOpenAICompatibleEmbedderForTests(loader) {
  _openaiEmbedderForTests = loader;
  _lastEmbeddingProfile = null;
}

module.exports = {
  embeddingSpaceModelKey,
  __storeLockForTests: { acquire: acquireStoreFileLock },
  upsertFeedback,
  searchSimilar,
  embed,
  TABLE_NAME,
  getEmbeddingConfig,
  getLastEmbeddingProfile,
  getActiveEmbeddingProfile: getLastEmbeddingProfile,
  setPipelineLoaderForTests,
  setLanceLoaderForTests,
  setGeminiEmbedderForTests,
  setOpenAICompatibleEmbedderForTests,
  truncateForEmbedding,
  embedWithFeatureHash,
  embedWithOllama,
  embedWithOpenAICompatible,
  getOllamaEmbeddingConfig,
  getOpenAICompatibleEmbeddingConfig,
  hasSemanticEmbeddingProvider,
  l2NormalizeVector,
  resolveOutputDimensionality,
  applyMatryoshkaDimensionality,
  resolveVectorBackend,
  getVectorStoreEngine,
  setVectorStoreEngine,
  finalizeEmbedding,
  currentEmbeddingIdentity,
};
