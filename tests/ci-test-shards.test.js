'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readChain, stepName, plan, check } = require('../scripts/ci-test-shards');

const chainOf = (...names) => names.map((n) => `npm run ${n}`);

test('the real npm test chain splits into 3 shards that are an exact partition', () => {
  const chain = readChain();
  assert.ok(chain.length > 500, 'the chain should have its 500+ steps');
  const shards = plan(chain, require('../.github/ci-test-weights.json').weights, 3);
  assert.deepEqual(check(chain, shards), []);
  assert.equal(shards.reduce((n, s) => n + s.steps.length, 0), chain.length);
});

test('every step is in exactly one shard for any shard count, with or without weights', () => {
  const chain = chainOf('a', 'b', 'c', 'd', 'e', 'f', 'g');
  for (const count of [1, 2, 3, 5, 9]) {
    for (const weights of [{}, { a: 100, b: 1, c: 1 }]) {
      assert.deepEqual(check(chain, plan(chain, weights, count)), [], `count ${count}`);
    }
  }
});

test('the check catches a dropped step, a duplicated step and an invented step', () => {
  const chain = chainOf('a', 'b', 'c');
  const good = plan(chain, {}, 2);
  const dropped = good.map((s) => ({ ...s, steps: s.steps.filter((x) => x !== 'npm run b') }));
  assert.match(check(chain, dropped).join('\n'), /npm run b/);
  const duplicated = [good[0], { ...good[1], steps: [...good[1].steps, 'npm run a'] }];
  assert.ok(check(chain, duplicated).length > 0);
  const invented = [good[0], { ...good[1], steps: [...good[1].steps, 'npm run zzz'] }];
  assert.match(check(chain, invented).join('\n'), /zzz/);
});

test('a chain with a repeated step still keeps every copy', () => {
  const chain = chainOf('a', 'a', 'b');
  assert.deepEqual(check(chain, plan(chain, {}, 2)), []);
});

test('the plan is deterministic and keeps the original order inside a shard', () => {
  const chain = chainOf('a', 'b', 'c', 'd', 'e', 'f');
  const weights = { a: 5, b: 1, c: 4, d: 2, e: 3, f: 1 };
  assert.deepEqual(plan(chain, weights, 3), plan(chain, weights, 3));
  for (const shard of plan(chain, weights, 3)) {
    const idx = shard.steps.map((s) => chain.indexOf(s));
    assert.deepEqual(idx, [...idx].sort((x, y) => x - y));
  }
});

test('balance: no shard carries more than the heaviest step above an even split', () => {
  const chain = readChain();
  const weights = require('../.github/ci-test-weights.json').weights;
  const shards = plan(chain, weights, 3);
  const total = shards.reduce((n, s) => n + s.load, 0);
  const heaviest = Math.max(...chain.map((s) => weights[stepName(s)] || 0));
  for (const shard of shards) assert.ok(shard.load <= total / 3 + heaviest);
});

test('the runner refuses a shard number outside 1..of', () => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'scripts', 'ci-test-shards.js'), 'run', '--shard', '4', '--of', '3'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});
