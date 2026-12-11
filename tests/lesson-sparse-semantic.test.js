'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rankBySparseSemantic } = require('../scripts/lesson-sparse-semantic');
const { pragmaticHybridSearch } = require('../scripts/pragmatic-hybrid-search');
const { evaluateRankingGolden } = require('../scripts/retrieval-ranking-eval');
const path = require('node:path');

const corpus = [
  { id: 'rm', title: 'MISTAKE: rm -rf wiped the contents', content: 'never wipe without a backup snapshot', tags: ['negative'] },
  { id: 'git', title: 'force push clobbered history', content: 'use --force-with-lease', tags: ['negative'] },
  { id: 'net', title: 'curl endpoint timed out', content: 'set a request timeout', tags: ['positive'] },
];

test('sparse-semantic lane ranks a no-overlap paraphrase first', () => {
  const ranked = rankBySparseSemantic(corpus, 'permanently erase a directory tree');
  assert.equal(ranked[0].id, 'rm');
});

test('empty corpus and empty query are safe', () => {
  assert.deepEqual(rankBySparseSemantic([], 'x'), []);
  assert.deepEqual(rankBySparseSemantic(corpus, ''), []);
});

test('pragmaticHybridSearch uses the lane unless disabled', () => {
  const on = pragmaticHybridSearch({ corpus, query: 'permanently erase a directory tree' });
  assert.equal(on.results[0].id, 'rm');
  assert.equal(on.meta.sparseSemanticLane, true);
  const off = pragmaticHybridSearch({ corpus, query: 'permanently erase a directory tree', options: { sparseSemantic: false } });
  assert.equal(off.meta.sparseSemanticLane, false);
  assert.ok(!off.results.some((r) => r.id === 'rm'));
});

test('gate-lesson benchmarks stay above the measured floor (held-out MRR 0.343 before the lane)', () => {
  const dir = path.join(__dirname, '..', 'config', 'evals');
  const dev = evaluateRankingGolden({ goldenPath: path.join(dir, 'retrieval-ranking-golden-gates.json') });
  const holdout = evaluateRankingGolden({ goldenPath: path.join(dir, 'retrieval-ranking-holdout-gates.json') });
  assert.ok(dev.summary.mrr >= 0.6, `dev mrr ${dev.summary.mrr}`);
  assert.ok(holdout.summary.mrr >= 0.5, `holdout mrr ${holdout.summary.mrr}`);
  assert.ok(holdout.summary['recall@10'] >= 0.65, `holdout recall@10 ${holdout.summary['recall@10']}`);
});

test('repeated word forms never turn similarity negative', () => {
  const ranked = rankBySparseSemantic(
    [{ id: 'x', title: 'directories directories', content: '' }, { id: 'y', title: 'unrelated network timeout', content: '' }],
    'directory',
    { minScore: -1 },
  );
  assert.ok(ranked.every((row) => row.score >= 0));
  assert.equal(ranked[0].id, 'x');
});
