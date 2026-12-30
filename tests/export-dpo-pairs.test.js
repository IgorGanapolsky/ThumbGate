'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractDomainKeys,
  domainOverlap,
  findDistractors,
  buildDpoPairs,
} = require('../scripts/export-dpo-pairs');

describe('findDistractors', () => {
  const errors = [
    { id: 1, title: 'MISTAKE: Skipped tests', content: 'No tests', category: 'error', tags: ['testing', 'verification'] },
    { id: 2, title: 'MISTAKE: Wrong deploy target', content: 'Deployed to prod', category: 'error', tags: ['deployment', 'verification'] },
    { id: 3, title: 'MISTAKE: Bad merge strategy', content: 'Force merged', category: 'error', tags: ['git', 'merge'] },
  ];
  const errorKeys = errors.map((e) => ({ memory: e, keys: extractDomainKeys(e) }));

  it('finds same-domain errors as distractors', () => {
    const learning = { id: 10, title: 'SUCCESS: Always verify', content: 'Run tests', category: 'learning', tags: ['testing', 'verification'] };
    const distractors = findDistractors(learning, errorKeys, 1, 2);
    assert.ok(distractors.length > 0, 'should find at least one distractor');
    assert.ok(distractors.every((d) => d.id !== 1), 'should exclude the paired error');
    assert.ok(distractors.every((d) => d.overlap > 0), 'all distractors should have domain overlap');
  });

  it('excludes the already-paired error', () => {
    const learning = { id: 10, title: 'SUCCESS: Test first', content: 'Test', category: 'learning', tags: ['testing'] };
    const distractors = findDistractors(learning, errorKeys, 1, 5);
    assert.ok(!distractors.some((d) => d.id === 1), 'should not include used error');
  });

  it('respects maxDistractors limit', () => {
    const learning = { id: 10, title: 'SUCCESS: Verify everything', content: 'All', category: 'learning', tags: ['testing', 'verification', 'deployment'] };
    const distractors = findDistractors(learning, errorKeys, 1, 1);
    assert.ok(distractors.length <= 1, 'should respect maxDistractors');
  });

  it('returns empty array when no overlap', () => {
    const learning = { id: 10, title: 'SUCCESS: Unique domain', content: 'Unique', category: 'learning', tags: ['quantum', 'physics'] };
    const distractors = findDistractors(learning, errorKeys, 99, 5);
    assert.equal(distractors.length, 0, 'no overlap means no distractors');
  });

  it('sorts distractors by overlap descending', () => {
    const learning = { id: 10, title: 'SUCCESS: Deploy with tests', content: 'Deploy', category: 'learning', tags: ['testing', 'verification', 'deployment'] };
    const distractors = findDistractors(learning, errorKeys, 99, 5);
    for (let i = 1; i < distractors.length; i++) {
      assert.ok(distractors[i - 1].overlap >= distractors[i].overlap, 'should sort by overlap desc');
    }
  });
});

describe('buildDpoPairs with distractors', () => {
  const errors = [
    { id: 1, title: 'MISTAKE: Skipped tests', content: 'No tests', category: 'error', tags: ['testing', 'verification'] },
    { id: 2, title: 'MISTAKE: Wrong deploy', content: 'Bad deploy', category: 'error', tags: ['testing', 'deployment'] },
    { id: 3, title: 'MISTAKE: Unrelated', content: 'Other', category: 'error', tags: ['unrelated-unique-tag'] },
  ];
  const learnings = [
    { id: 10, title: 'SUCCESS: Always test', content: 'Run tests', category: 'learning', tags: ['testing', 'verification'] },
  ];

  it('includes distractors in paired output', () => {
    const result = buildDpoPairs(errors, learnings);
    assert.ok(result.pairs.length >= 1, 'should produce pairs');
    const pair = result.pairs[0];
    assert.ok(Array.isArray(pair.distractors) || pair.distractors === undefined, 'distractors should be array or undefined');
    if (pair.distractors) {
      assert.ok(pair.distractors.length > 0, 'should have distractor entries');
      assert.ok(pair.distractors[0].id, 'distractor should have id');
      assert.ok(pair.distractors[0].content, 'distractor should have content');
      assert.ok(pair.distractors[0].overlap > 0, 'distractor should have overlap score');
    }
  });

  it('reports distractorCount in metadata', () => {
    const result = buildDpoPairs(errors, learnings);
    const pair = result.pairs[0];
    assert.ok(pair.metadata.distractorCount >= 0, 'metadata should include distractorCount');
  });

  it('maxDistractors option limits distractor count', () => {
    const result = buildDpoPairs(errors, learnings, { maxDistractors: 1 });
    const pair = result.pairs[0];
    if (pair.distractors) {
      assert.ok(pair.distractors.length <= 1, 'should respect maxDistractors');
    }
  });

  it('distractor is not the same as the rejected error', () => {
    const result = buildDpoPairs(errors, learnings);
    const pair = result.pairs[0];
    if (pair.distractors) {
      const rejectedId = pair.metadata.errorId;
      assert.ok(!pair.distractors.some((d) => d.id === rejectedId), 'distractor should differ from rejected');
    }
  });

  it('pairs still work correctly without distractors available', () => {
    const singleError = [{ id: 1, title: 'MISTAKE: Skipped tests', content: 'No tests', category: 'error', tags: ['testing'] }];
    const result = buildDpoPairs(singleError, learnings);
    assert.ok(result.pairs.length >= 1, 'should still produce pairs');
    // With only one error, no distractors possible (it's the paired one)
  });
});

describe('export-dpo-pairs CLI path arguments', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const script = path.join(__dirname, '..', 'scripts', 'export-dpo-pairs.js');
  const { DPO_SELF_TEST_FIXTURE } = require('../scripts/export-dpo-pairs');

  // A fixture that yields exactly one known pair, so the tests check the exported content and not just exit codes.
  function makeDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-dpo-cli-'));
    const fb = path.join(dir, 'feedback');
    fs.mkdirSync(fb);
    fs.writeFileSync(path.join(fb, 'feedback-log.jsonl'), DPO_SELF_TEST_FIXTURE.feedback.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'mem.json'), JSON.stringify(DPO_SELF_TEST_FIXTURE.memories));
    return { dir, fb };
  }

  function run(args, dir, fb) {
    return spawnSync(process.execPath, [script, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, THUMBGATE_FEEDBACK_DIR: fb },
    });
  }

  function assertKnownPair(jsonl, label) {
    const rows = jsonl.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(rows.length, DPO_SELF_TEST_FIXTURE.expected.pairs, label + ': pair count');
    assert.equal(rows[0].rejected, DPO_SELF_TEST_FIXTURE.expected.rejected, label + ': rejected');
    assert.equal(rows[0].chosen, DPO_SELF_TEST_FIXTURE.expected.chosen, label + ': chosen');
  }

  it('accepts --input=<path>, --input <path>, and a bare path and exports the selected input', () => {
    const { dir, fb } = makeDir();
    try {
      const eq = run(['--input=mem.json'], dir, fb);
      const spaced = run(['--input', 'mem.json'], dir, fb);
      const bare = run(['mem.json'], dir, fb);
      for (const [label, result] of [['equals', eq], ['spaced', spaced], ['bare', bare]]) {
        assert.equal(result.status, 0, label + ': ' + result.stderr);
        assert.doesNotMatch(result.stderr, /ERR_INVALID_ARG_TYPE|Provide --input/);
        assertKnownPair(result.stdout, label);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts --output <path> and writes the exported pairs there', () => {
    const { dir, fb } = makeDir();
    try {
      const result = run(['--input', 'mem.json', '--output', 'pairs.jsonl'], dir, fb);
      assert.equal(result.status, 0, result.stderr);
      assertKnownPair(fs.readFileSync(path.join(dir, 'pairs.jsonl'), 'utf8'), 'output file');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts single-hyphen filenames for bare, --input, and --output while rejecting missing operands before --options', () => {
    const { dir, fb } = makeDir();
    try {
      fs.writeFileSync(path.join(dir, '-mem.json'), JSON.stringify(DPO_SELF_TEST_FIXTURE.memories));
      const bare = run(['-mem.json'], dir, fb);
      assert.equal(bare.status, 0, bare.stderr);
      assertKnownPair(bare.stdout, 'bare leading-hyphen input');

      const spaced = run(['--input', '-mem.json', '--output', '-pairs.jsonl'], dir, fb);
      assert.equal(spaced.status, 0, spaced.stderr);
      assertKnownPair(fs.readFileSync(path.join(dir, '-pairs.jsonl'), 'utf8'), 'leading-hyphen output');

      const missingBeforeOpt = run(['--input', '--output', 'pairs.jsonl'], dir, fb);
      assert.equal(missingBeforeOpt.status, 1);
      assert.match(missingBeforeOpt.stderr, /--input needs a file path/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

    it('fails with a clear message, not a stack trace, when --input has no path', () => {
    const result = run(['--input'], process.cwd(), process.cwd());
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--input needs a file path/);
    assert.doesNotMatch(result.stderr, /ERR_INVALID_ARG_TYPE/);
  });

  it('preserves spaced paths when forwarded through bin/cli.js export-dpo', () => {
    const { dir, fb } = makeDir();
    const cli = path.join(__dirname, '..', 'bin', 'cli.js');
    try {
      fs.writeFileSync(path.join(dir, 'notes'), 'keep me');
      const result = spawnSync(
        process.execPath,
        [cli, 'export-dpo', '--input=mem.json', '--output', 'notes backup.jsonl'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            THUMBGATE_FEEDBACK_DIR: fb,
            THUMBGATE_API_KEY: 'tg_pro_test_fixture',
          },
        }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(path.join(dir, 'notes'), 'utf8'), 'keep me', 'existing file must not be overwritten');
      assertKnownPair(fs.readFileSync(path.join(dir, 'notes backup.jsonl'), 'utf8'), 'spaced cli output');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
