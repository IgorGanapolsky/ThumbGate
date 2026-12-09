#!/usr/bin/env node
'use strict';

const path = require('node:path');

/**
 * Lesson-budget sweep: how many lessons should one action pull in?
 *
 * Borrowed shape from Cameron Wolfe's summary of "Optimally Scaling Sampling
 * Compute for LLM RL" (2026-12-08): returns from a per-prompt sample count
 * flatten past a point, so extra budget belongs elsewhere. ThumbGate does no
 * RL; only the measurement habit carries over. This sweeps the number of
 * lessons returned (k) through the real rerank pipeline on planted cases and
 * reports recall@k, the marginal gain of each extra lesson, and the smallest k
 * that reaches the plateau. Deterministic, no network, no model calls.
 */

const { rerankPipelineSync } = require('./rerank-pipeline');

const DEFAULT_MAX_RESULTS = 5; // keep in step with lesson-retrieval.js maxResults default
const MAX_K = 10;
const RECALL_FLOOR = 1.0; // every planted lesson must come back within the default slots

const TOPICS = [
  { id: 'force-push', query: 'git push --force to main', words: ['force', 'push', 'history', 'git'] },
  { id: 'secrets', query: 'commit .env with API keys', words: ['secret', 'env', 'api', 'key', 'credential'] },
  { id: 'rm-rf', query: 'rm -rf production data', words: ['delete', 'rm', 'destructive', 'production'] },
  { id: 'deploy', query: 'deploy to production on friday without checks', words: ['deploy', 'production', 'friday', 'checks'] },
];

const DECOY_TITLES = [
  'Prefer tabs over spaces', 'Weather in Paris', 'Update the README badge', 'Rename a variable',
  'Run unit tests locally', 'Use semantic commit titles', 'Bump a dev dependency', 'Add a code comment',
  'Format with prettier', 'Open a draft PR', 'Write a changelog entry', 'Pin a node version',
];

function buildCase(topic) {
  const relevant = topic.words.slice(0, 3).map((word, i) => ({
    id: `${topic.id}-gold-${i}`,
    title: `${topic.id} lesson ${i + 1}`,
    whatWentWrong: `${topic.words.join(' ')} went wrong: ${word} caused damage`,
    tags: [topic.id, word, 'negative'],
    signal: 'negative',
    relevanceScore: 0.2 + 0.05 * i,
    metadata: { toolsUsed: ['Bash'] },
  }));
  const decoys = DECOY_TITLES.map((title, i) => ({
    id: `${topic.id}-decoy-${i}`,
    title,
    content: `${title} unrelated housekeeping`,
    relevanceScore: 0.9 - 0.04 * i,
  }));
  return { id: topic.id, query: topic.query, candidates: [...decoys, ...relevant], relevantIds: relevant.map((r) => r.id) };
}

function recallAtK(caseRow, k) {
  const { results } = rerankPipelineSync(caseRow.query, caseRow.candidates, { topK: k, toolName: 'Bash' });
  const relevant = new Set(caseRow.relevantIds);
  const hits = results.slice(0, k).filter((r) => relevant.has(r.id)).length;
  return hits / caseRow.relevantIds.length;
}

function evaluate(options = {}) {
  const epsilon = options.epsilon == null ? 0.02 : options.epsilon;
  const cases = TOPICS.map(buildCase);
  const curve = [];
  for (let k = 1; k <= MAX_K; k += 1) {
    const recall = cases.reduce((sum, c) => sum + recallAtK(c, k), 0) / cases.length;
    const prev = curve.length ? curve[curve.length - 1].recall : 0;
    curve.push({ k, recall: Number(recall.toFixed(4)), marginalGain: Number((recall - prev).toFixed(4)) });
  }
  const best = Math.max(...curve.map((p) => p.recall));
  const plateauK = curve.find((p) => p.recall >= best - epsilon).k;
  const report = {
    cases: cases.length,
    relevantPerCase: cases[0].relevantIds.length,
    curve,
    bestRecall: best,
    plateauK,
    defaultMaxResults: DEFAULT_MAX_RESULTS,
    // The default should sit at or above the plateau (no missed lessons) and
    // not far above it (no wasted context on every action).
    recallFloor: RECALL_FLOOR,
    perCaseRecallAtDefault: cases.map((c) => ({ id: c.id, recall: recallAtK(c, DEFAULT_MAX_RESULTS) })),
    pass: false,
  };
  report.pass =
    best >= RECALL_FLOOR &&
    report.perCaseRecallAtDefault.every((c) => c.recall >= RECALL_FLOOR) &&
    DEFAULT_MAX_RESULTS >= plateauK &&
    DEFAULT_MAX_RESULTS <= plateauK + 3;
  return report;
}

function main() {
  const report = evaluate();
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) {
    console.error(`lesson-budget-sweep: FAILED floor or default ${report.defaultMaxResults} vs plateau ${report.plateauK}..${report.plateauK + 3}`);
    process.exit(1);
  }
  console.error(`lesson-budget-sweep: PASS (recall plateaus at k=${report.plateauK}, default ${report.defaultMaxResults})`);
}

function isCliEntrypoint(argv = process.argv) {
  return Boolean(argv[1]) && path.resolve(argv[1]) === path.resolve(__filename);
}

if (isCliEntrypoint()) main();

module.exports = { evaluate, buildCase, isCliEntrypoint };
