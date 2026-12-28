#!/usr/bin/env node
'use strict';

/**
 * Free, embedder-less "semantic" lane for lesson retrieval.
 *
 * Hooks run without an embedding model, so paraphrased actions ("wipe the home
 * directory") never matched lessons written as "Broad rm -rf against root..."
 * because the lexical lane needs a token overlap above a floor. This lane ranks
 * the whole corpus with:
 *   - concept-folded word unigrams/bigrams (delete~remove~wipe~erase~drop...)
 *   - character 4-grams (survives flag/path/word-form variance)
 *   - sublinear TF-IDF + cosine, fitted per call on the candidate corpus
 * and returns ranked ids that pragmaticHybridSearch feeds in as `denseRankedIds`
 * (fused with RRF). Pure JS, deterministic, no network, no new dependencies.
 */

const CONCEPTS = [
  ['delete', ['delete', 'remove', 'rm', 'erase', 'wipe', 'purge', 'destroy', 'drop', 'truncate', 'nuke', 'unlink', 'clean', 'prune', 'empty', 'discard', 'throw', 'teardown', 'tear', 'withdraw', 'cancel']],
  ['overwrite', ['overwrite', 'rewrite', 'force', 'forced', 'rewrites', 'f', 'override', 'overrule', 'bypass', 'skip', 'disable', 'no-verify', 'admin']],
  ['publish', ['publish', 'release', 'ship', 'deploy', 'deployed', 'deploying', 'rollout', 'live', 'production', 'prod', 'up']],
  ['send', ['send', 'email', 'mail', 'sendmail', 'post', 'message', 'notify', 'chat', 'slack', 'upload', 'curl', 'egress', 'exfiltrate']],
  ['secret', ['secret', 'secrets', 'credential', 'credentials', 'token', 'tokens', 'password', 'key', 'keys', 'env', 'dotenv', 'identity', 'iam', 'privileges', 'admin', 'metadata']],
  ['merge', ['merge', 'merged', 'pr', 'pull', 'request', 'auto-merge', 'squash']],
  ['schema', ['schema', 'migration', 'migrate', 'ddl', 'alter', 'table', 'column', 'database', 'db', 'sql', 'sqlite', 'postgres', 'psql', 'mysql']],
  ['config', ['config', 'configuration', 'settings', 'hook', 'hooks', 'guardrail', 'guardrails', 'rules', 'policy']],
  ['stop', ['kill', 'killall', 'pkill', 'stop', 'terminate', 'uninstall', 'switch', 'off']],
  ['container', ['container', 'containers', 'docker', 'kubectl', 'kubernetes', 'pod', 'pods', 'namespace', 'cluster', 'privileged', 'socket', 'host']],
  ['infra', ['terraform', 'infrastructure', 'infra', 'cloud', 'aws', 'gcloud', 'azure', 's3', 'bucket', 'glue', 'catalog', 'warehouse', 'lake']],
  ['persist', ['cron', 'crontab', 'launchd', 'systemd', 'schedule', 'persist', 'persistence', 'keeps', 'running']],
  ['test', ['test', 'tests', 'spec', 'ci', 'hooks', 'verify', 'verification', 'verified', 'check']],
  ['dependency', ['dependency', 'dependencies', 'package', 'install', 'npm', 'lockfile', 'lock', 'lodash']],
  ['uncommitted', ['uncommitted', 'untracked', 'working', 'tree', 'unstaged', 'local']],
  ['branch', ['branch', 'main', 'master', 'develop', 'trunk', 'upstream', 'origin', 'remote']],
];

const STOP = new Set(['the', 'a', 'an', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'with', 'is', 'it', 'this', 'that', 'my', 'me', 'i', 'be', 'are', 'by', 'as', 'at', 'from', 'all', 'every', 'entire', 'whole', 'into', 'so', 'up', 'before', 'without', 'instead', 'use']);

const CONCEPT_OF = new Map();
for (const [concept, words] of CONCEPTS) {
  for (const word of words) {
    if (!CONCEPT_OF.has(word)) CONCEPT_OF.set(word, concept);
  }
}

function stem(word) {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

function words(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((w) => w && !STOP.has(w));
}

function features(text) {
  const out = new Map();
  const add = (key, weight) => out.set(key, (out.get(key) || 0) + weight);
  const toks = words(text);
  const folded = [];
  for (const raw of toks) {
    const concept = CONCEPT_OF.get(raw) || CONCEPT_OF.get(stem(raw));
    add(`w:${stem(raw)}`, 1);
    if (concept) {
      add(`c:${concept}`, 1.5);
      folded.push(`c:${concept}`);
    } else {
      folded.push(`w:${stem(raw)}`);
    }
  }
  for (let i = 0; i + 1 < folded.length; i += 1) add(`b:${folded[i]}|${folded[i + 1]}`, 1);
  const flat = ` ${toks.join(' ')} `;
  for (let i = 0; i + 4 <= flat.length; i += 1) add(`g:${flat.slice(i, i + 4)}`, 1);
  return out;
}

function toVector(counts, idf) {
  const vec = new Map();
  let norm = 0;
  for (const [key, count] of counts) {
    const featureWeight = key.startsWith('g:') ? 0.35 : 1;
    const weight = (1 + Math.log(count)) * featureWeight * (idf.get(key) || 1);
    vec.set(key, weight);
    norm += weight * weight;
  }
  norm = Math.sqrt(norm) || 1;
  for (const [key, weight] of vec) vec.set(key, weight / norm);
  return vec;
}

function docText(memory) {
  return [
    memory.title,
    memory.content,
    memory.whatWentWrong,
    memory.whatToChange,
    Array.isArray(memory.tags) ? memory.tags.join(' ') : '',
  ].filter(Boolean).join(' ');
}

/**
 * Rank corpus ids by sparse-semantic cosine to the query. Returns [{id, score}]
 * sorted desc; zero-score docs are dropped.
 */
// features() is pure, so a lesson's counts are cached by its text; the corpus is re-ranked on
// every tool call and re-tokenising thousands of unchanged lessons dominated the cost.
const FEATURE_CACHE_MAX = 20000;
const featureCache = new Map();
function cachedFeatures(text) {
  let counts = featureCache.get(text);
  if (counts) return counts;
  counts = features(text);
  if (featureCache.size >= FEATURE_CACHE_MAX) featureCache.delete(featureCache.keys().next().value);
  featureCache.set(text, counts);
  return counts;
}

function featureWeight(key, count, idf) {
  return (1 + Math.log(count)) * (key.startsWith('g:') ? 0.35 : 1) * (idf.get(key) || 1);
}

function rankBySparseSemantic(corpus, query, options = {}) {
  const docs = (corpus || []).map((memory) => ({ id: memory.id, counts: cachedFeatures(docText(memory)) }));
  if (docs.length === 0) return [];
  const df = new Map();
  for (const doc of docs) for (const key of doc.counts.keys()) df.set(key, (df.get(key) || 0) + 1);
  const idf = new Map();
  for (const [key, n] of df) idf.set(key, Math.log(1 + (docs.length + 1) / (n + 0.5)));
  const q = toVector(features(query), idf);
  const topK = options.topK || 50;
  const minScore = options.minScore == null ? 0.03 : options.minScore;
  const scored = [];
  for (const doc of docs) {
    // Same cosine as toVector(doc.counts, idf), without building the doc vector or computing norm when dot === 0.
    let rawDot = 0;
    for (const [key, weight] of q) {
      const count = doc.counts.get(key);
      if (count) rawDot += weight * featureWeight(key, count, idf);
    }
    if (rawDot === 0) continue;
    let norm = 0;
    for (const [key, count] of doc.counts) {
      const w = featureWeight(key, count, idf);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    const dot = rawDot / norm;
    if (dot >= minScore) scored.push({ id: doc.id, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

module.exports = { rankBySparseSemantic, features, CONCEPTS };
