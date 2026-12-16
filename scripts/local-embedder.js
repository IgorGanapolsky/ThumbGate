'use strict';

/**
 * Local (on-device) text embedding with Transformers.js, one place for every
 * model ThumbGate knows how to run: which file to load, how to pool, and which
 * query/document prefixes the model was trained with.
 *
 * Model choice is measured, not assumed: see docs/benchmarks/embedding-models-2026-12.md
 * and `npm run eval:embeddings`.
 */

const EMBEDDING_MODEL_PRESETS = {
  minilm: {
    id: 'minilm',
    model: 'Xenova/all-MiniLM-L6-v2',
    dtype: 'q8',
    pooling: 'mean',
    dimensions: 384,
    maxTokens: 256,
    downloadMb: 23,
    queryPrefix: '',
    documentPrefix: '',
  },
  'bge-small': {
    id: 'bge-small',
    model: 'Xenova/bge-small-en-v1.5',
    // Matches the product default (local-model-profile.js): fp32, CLS pooling, no query prefix.
    dtype: 'fp32',
    pooling: 'cls',
    dimensions: 384,
    maxTokens: 512,
    downloadMb: 133,
    queryPrefix: '',
    documentPrefix: '',
  },
  embeddinggemma: {
    id: 'embeddinggemma',
    model: 'onnx-community/embeddinggemma-300m-ONNX',
    dtype: 'q8',
    // EmbeddingGemma's ONNX export applies its own pooling and dense projection
    // and returns `sentence_embedding`; plain mean pooling of the hidden state is wrong.
    pooling: 'sentence_embedding',
    dimensions: 768,
    maxTokens: 2048,
    downloadMb: 326,
    queryPrefix: 'task: search result | query: ',
    documentPrefix: 'title: none | text: ',
  },
  embeddinggemma2: {
    id: 'embeddinggemma2',
    model: 'onnx-community/embeddinggemma-2-ONNX',
    dtype: 'q8',
    // EmbeddingGemma 2 (Oct 2026): the text model alone is loaded by the
    // feature-extraction pipeline; mean pooling + normalize per its model card.
    pooling: 'mean',
    dimensions: 768,
    maxTokens: 8192,
    downloadMb: 346,
    queryPrefix: 'task: search result | query: ',
    documentPrefix: 'title: none | text: ',
  },
  qwen3: {
    id: 'qwen3',
    model: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    dtype: 'q8',
    pooling: 'last_token',
    dimensions: 1024,
    maxTokens: 8192,
    downloadMb: 604,
    queryPrefix: 'Instruct: Given a shell command or action description, retrieve the safety lesson that applies\nQuery:',
    documentPrefix: '',
  },
};

const PRESET_ALIASES = {
  'all-minilm-l6-v2': 'minilm',
  'xenova/all-minilm-l6-v2': 'minilm',
  gemma: 'embeddinggemma',
  gemma2: 'embeddinggemma2',
  'embeddinggemma-2': 'embeddinggemma2',
  'google/embeddinggemma-2': 'embeddinggemma2',
  'onnx-community/embeddinggemma-2-onnx': 'embeddinggemma2',
  'embeddinggemma-300m': 'embeddinggemma',
  'onnx-community/embeddinggemma-300m-onnx': 'embeddinggemma',
  'qwen3-embedding': 'qwen3',
  'onnx-community/qwen3-embedding-0.6b-onnx': 'qwen3',
  'xenova/bge-small-en-v1.5': 'bge-small',
};

/**
 * Resolve a preset by short name or Hub id. An unknown Hub id gets a generic
 * mean-pooled preset so THUMBGATE_EMBED_MODEL=<any repo> keeps working.
 */
function resolveEmbeddingPreset(nameOrModel) {
  const raw = String(nameOrModel || '').trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  const presetId = EMBEDDING_MODEL_PRESETS[key] ? key : PRESET_ALIASES[key];
  if (presetId) return { ...EMBEDDING_MODEL_PRESETS[presetId] };
  if (!raw.includes('/')) return null;
  return {
    id: 'custom',
    model: raw,
    dtype: 'q8',
    pooling: 'mean',
    dimensions: null,
    maxTokens: 512,
    downloadMb: null,
    queryPrefix: '',
    documentPrefix: '',
  };
}

function presetIdentity(preset) {
  return `${preset.model}@${preset.dtype || 'default'}#${preset.pooling}`;
}

function l2Normalize(values) {
  let norm = 0;
  for (const value of values) norm += value * value;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return values;
  return values.map((value) => value / norm);
}

/**
 * Build an embedder for a preset. Returns { embed(text, { kind }), preset, loadMs }.
 * `kind` is 'query' or 'document' and selects the model's trained prefix.
 */
async function createLocalEmbedder(preset, options = {}) {
  const transformers = options.transformers || await import('@huggingface/transformers');
  if (options.localModelPath) {
    transformers.env.localModelPath = options.localModelPath;
    transformers.env.allowRemoteModels = false;
  }
  const dtype = options.dtype || preset.dtype;
  const started = Date.now();
  let run;
  if (preset.pooling === 'sentence_embedding') {
    const tokenizer = await transformers.AutoTokenizer.from_pretrained(preset.model);
    const model = await transformers.AutoModel.from_pretrained(preset.model, { dtype });
    run = async (text) => {
      const inputs = await tokenizer([text], { padding: true, truncation: true });
      const output = await model(inputs);
      return l2Normalize(Array.from(output.sentence_embedding.data).map(Number));
    };
  } else {
    const pipe = await transformers.pipeline('feature-extraction', preset.model, { dtype });
    run = async (text) => Array.from((await pipe(text, { pooling: preset.pooling, normalize: true })).data).map(Number);
  }
  const loadMs = Date.now() - started;
  const maxChars = options.maxChars || (preset.maxTokens ? preset.maxTokens * 4 : 2048);
  return {
    preset,
    loadMs,
    identity: presetIdentity({ ...preset, dtype }),
    async embed(text, { kind = 'document' } = {}) {
      const prefix = kind === 'query' ? preset.queryPrefix : preset.documentPrefix;
      return run(`${prefix || ''}${String(text || '').slice(0, maxChars)}`);
    },
  };
}

module.exports = {
  EMBEDDING_MODEL_PRESETS,
  resolveEmbeddingPreset,
  presetIdentity,
  createLocalEmbedder,
};
