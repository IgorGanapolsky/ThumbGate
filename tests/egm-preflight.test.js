'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadPolicy } = require('../scripts/design-review-gate');
const {
  evaluateEgmPreflight,
  evaluateRoundCircuitBreaker,
  findDependentStackedPrs,
  findUnregisteredTests,
  parseUnifiedDiffPatches,
  runCli,
  scopeBoundaryHash,
} = require('../scripts/egm-preflight');

const POLICY = loadPolicy();

test('evaluateEgmPreflight catches missing Files heading, missing protected file, js/regex-injection, and unregistered tests before Goldfish Round 1', () => {
  const docMissingFiles = [
    '# Design',
    '## Problem',
    'Something broke.',
    '## Proposed Design',
    'Fix it.',
    '## Alternatives Considered',
    'Option A vs B.',
  ].join('\n');

  const numstat = [
    '50\t10\tscripts/gate-blame.js',
    '80\t0\ttests/new-unregistered.test.js',
  ].join('\n');

  const diffText = [
    'diff --git a/scripts/gate-blame.js b/scripts/gate-blame.js',
    '--- a/scripts/gate-blame.js',
    '+++ b/scripts/gate-blame.js',
    '@@ -1 +1 @@',
    '+const re = new RegExp(patternVar, "g");',
  ].join('\n');

  const res = evaluateEgmPreflight({
    docPath: 'docs/designs/2026-12-28-sample.md',
    docText: docMissingFiles,
    policy: POLICY,
    numstatText: numstat,
    diffText,
    packageJsonText: '{"scripts":{"test":"node --test tests/other.test.js"}}',
  });

  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('missing "files" heading')));
  assert.ok(res.errors.some((e) => e.includes('does not mention protected file "scripts/gate-blame.js"')));
  assert.ok(res.errors.some((e) => e.includes('[js/regex-injection]')));
  assert.ok(res.errors.some((e) => e.includes('tests/new-unregistered.test.js')));
});

test('evaluateEgmPreflight passes cleanly when headings, protected files, size, static regexes, and test parity all hold', () => {
  const validDoc = [
    '# Design',
    '## Problem',
    'Fix scripts/gate-blame.js.',
    '## Proposed Design',
    'Use static regex literals.',
    '## Alternatives Considered',
    'Dynamic regexes rejected.',
    '## Files',
    '- scripts/gate-blame.js',
    '- tests/registered.test.js',
  ].join('\n');

  const res = evaluateEgmPreflight({
    docPath: 'docs/designs/2026-12-28-sample.md',
    docText: validDoc,
    policy: POLICY,
    numstatText: '40\t5\tscripts/gate-blame.js\n60\t0\ttests/registered.test.js\n',
    diffText: 'diff --git a/scripts/gate-blame.js b/scripts/gate-blame.js\n@@ -1 +1 @@\n+const RE = /abc/g;\n',
    packageJsonText: '{"scripts":{"test:gates":"node --test tests/registered.test.js"}}',
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.protectedFiles, ['scripts/gate-blame.js']);
  assert.equal(findUnregisteredTests(['tests/registered.test.js'], '{"a":"tests/registered.test.js"}').length, 0);
  assert.equal(parseUnifiedDiffPatches('diff --git a/a.js b/a.js\n+const x = 1;').length, 1);

  // Aggregate threshold across multiple protected files (<20 lines each, >=20 total) + deleted test exclusion
  const aggRes = evaluateEgmPreflight({
    docPath: 'docs/designs/2026-12-28-sample.md',
    docText: validDoc,
    policy: POLICY,
    numstatText: [
      '10\t0\tscripts/gate-blame.js',
      '10\t0\tscripts/gates-engine.js',
      '0\t45\ttests/deleted-obsolete.test.js',
    ].join('\n'),
    diffText: [
      'diff --git a/tests/deleted-obsolete.test.js b/tests/deleted-obsolete.test.js',
      'deleted file mode 100644',
      '--- a/tests/deleted-obsolete.test.js',
      '+++ /dev/null',
    ].join('\n'),
    packageJsonText: '{"scripts":{"test:gates":"node --test tests/registered.test.js"}}',
  });
  assert.equal(aggRes.ok, false);
  assert.deepEqual(aggRes.protectedFiles, ['scripts/gate-blame.js', 'scripts/gates-engine.js']);
  assert.ok(aggRes.errors.some((e) => e.includes('scripts/gates-engine.js')));
  assert.deepEqual(aggRes.unregisteredTests, []);

  // Glob registration in reachable package.json test scripts is honored, AND byte-identical protected renames
  // reported via --no-renames (protectedNumstatText) are still caught even though pr-size excludes moves.
  const globAndRenameRes = evaluateEgmPreflight({
    docPath: 'docs/designs/2026-12-28-sample.md',
    docText: validDoc,
    policy: POLICY,
    numstatText: [
      '0\t0\tscripts/{gate-old.js => gate-new.js}',
      '12\t0\ttests/external-customer-audit.test.js',
    ].join('\n'),
    protectedNumstatText: [
      '0\t25\tscripts/gate-old.js',
      '25\t0\tscripts/gate-new.js',
    ].join('\n'),
    diffText: '',
    packageJsonText: JSON.stringify({
      scripts: {
        test: 'npm run test:audit',
        'test:audit': 'node --test tests/external-customer-audit*.test.js',
      },
    }),
  });
  assert.deepEqual(globAndRenameRes.unregisteredTests, []);
  assert.deepEqual(globAndRenameRes.protectedFiles, ['scripts/gate-old.js', 'scripts/gate-new.js']);
  assert.equal(globAndRenameRes.ok, false);
  assert.ok(globAndRenameRes.errors.some((e) => e.includes('scripts/gate-old.js')));
  assert.ok(globAndRenameRes.errors.some((e) => e.includes('scripts/gate-new.js')));

  // Exact-renamed test file must be checked at its destination path via protectedNumstatText (--no-renames)
  const renamedTestRes = evaluateEgmPreflight({
    policy: POLICY,
    numstatText: '0\t0\ttests/{old-name.test.js => new-unreg.test.js}\n',
    protectedNumstatText: '0\t10\ttests/old-name.test.js\n10\t0\ttests/new-unreg.test.js\n',
    deletedPaths: ['tests/old-name.test.js'],
    diffText: 'diff --git "a/scripts/foo.js" "b/scripts/foo.js"\n+const x = 1;\n',
    packageJsonText: '{"scripts":{"test":"node --test tests/old-name.test.js"}}',
  });
  assert.deepEqual(renamedTestRes.unregisteredTests, ['tests/new-unreg.test.js']);
  assert.equal(parseUnifiedDiffPatches('diff --git "a/scripts/foo.js" "b/scripts/foo.js"\n+const x = 1;')[0].filename, 'scripts/foo.js');
});

test('evaluateRoundCircuitBreaker enforces Step 6: blocks Round 4 and requires real Non-Goals/Accepted Trade-offs narrowing to unlock', () => {
  const docV1 = '# Spec\n## Goals & Non-Goals\n* Non-Goals: disk I/O\n## Accepted Trade-offs\n* Keep simple.\n';
  const docV2 = '# Spec\n## Goals & Non-Goals\n* Non-Goals: disk I/O, custom ANSI regexes\n## Accepted Trade-offs\n* Delegate to secret-redaction.js.\n';
  const hash1 = scopeBoundaryHash(docV1);
  const hash2 = scopeBoundaryHash(docV2);
  assert.notEqual(hash1, hash2);

  const state = {
    stages: {
      adversarial: [
        { verdict: 'NO-GO', blockers: 2, scopeHash: hash1 },
        { verdict: 'NO-GO', blockers: 1, scopeHash: hash1 },
      ],
    },
  };

  // Round 3 allowed
  const r3 = evaluateRoundCircuitBreaker(state, { stage: 'adversarial', currentScopeHash: hash1 });
  assert.equal(r3.allowed, true);
  assert.equal(r3.nextRound, 3);

  // After 3rd NO-GO, Round 4 is blocked
  state.stages.adversarial.push({ verdict: 'NO-GO', blockers: 1, scopeHash: hash1 });
  const r4Blocked = evaluateRoundCircuitBreaker(state, { stage: 'adversarial', currentScopeHash: hash1 });
  assert.equal(r4Blocked.allowed, false);
  assert.match(r4Blocked.reason, /Step-6 circuit-breaker tripped/);

  // Rubber-stamping --narrowed-scope without editing Non-Goals/Accepted Trade-offs stays blocked
  const fakeNarrow = evaluateRoundCircuitBreaker(state, {
    stage: 'adversarial',
    currentScopeHash: hash1,
    narrowedReason: 'claimed narrowed without doc edit',
  });
  assert.equal(fakeNarrow.allowed, false);
  assert.match(fakeNarrow.reason, /unchanged since Round 3/);

  // Genuine narrowing of Non-Goals/Accepted Trade-offs unlocks fresh 1/3 budget
  const realNarrow = evaluateRoundCircuitBreaker(state, {
    stage: 'adversarial',
    currentScopeHash: hash2,
    narrowedReason: 'removed custom ANSI/JSON regex stack per Step 6',
  });
  assert.equal(realNarrow.allowed, true);
  assert.equal(realNarrow.unlockedByNarrowing, true);
  assert.equal(realNarrow.nextRound, 1);

  // Rounds recorded without --doc (null scopeHash baseline) must NOT unlock on --narrowed-scope
  const noBaseline = evaluateRoundCircuitBreaker({
    stages: {
      adversarial: [
        { verdict: 'NO-GO', blockers: 1, scopeHash: null },
        { verdict: 'NO-GO', blockers: 1, scopeHash: null },
        { verdict: 'NO-GO', blockers: 1, scopeHash: null },
      ],
    },
  }, {
    stage: 'adversarial',
    currentScopeHash: hash1,
    narrowedReason: 'trying to unlock without recorded baseline',
  });
  assert.equal(noBaseline.allowed, false);
  assert.match(noBaseline.reason, /no prior scope baseline hash/);
});

test('findDependentStackedPrs refuses --delete-branch when open child PRs target that branch', () => {
  const openPrs = [
    { number: 7111, title: 'Part 2 tests', headRefName: 'test/part2', baseRefName: 'docs/part1', isDraft: true },
    { number: 7112, title: 'Unrelated', headRefName: 'feat/other', baseRefName: 'main', isDraft: false },
  ];

  const blocked = findDependentStackedPrs(openPrs, 'docs/part1');
  assert.equal(blocked.safeToDelete, false);
  assert.equal(blocked.dependents.length, 1);
  assert.equal(blocked.dependents[0].number, 7111);
  assert.match(blocked.reason, /#7111\(test\/part2\)/);

  const safe = findDependentStackedPrs(openPrs, 'feat/other');
  assert.equal(safe.safeToDelete, true);
  assert.deepEqual(safe.dependents, []);

  // CLI smoke for --check-delete-branch passes --base <branch> before --limit
  let capturedGhArgs = null;
  const mockExec = (bin, args) => {
    capturedGhArgs = args;
    return JSON.stringify(openPrs.filter((p) => p.baseRefName === 'docs/part1'));
  };
  assert.equal(runCli(['--check-delete-branch', 'docs/part1', '--json'], { execFn: mockExec }), 2);
  assert.ok(Array.isArray(capturedGhArgs) && capturedGhArgs.includes('--base') && capturedGhArgs[capturedGhArgs.indexOf('--base') + 1] === 'docs/part1');
  assert.equal(runCli(['--check-delete-branch', 'docs/part1', '--json'], { openPrs }), 2);
  assert.equal(runCli(['--check-delete-branch', 'feat/other', '--json'], { openPrs }), 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-egm-round-'));
  const docFile = path.join(tmp, 'spec.md');
  fs.writeFileSync(docFile, '# Spec\n## Non-Goals\n- A\n');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(runCli(['--record-round', '--doc', docFile, '--stage', 'adversarial', '--verdict', 'NO-GO', '--blockers', '1', '--state-dir', tmp]), 0);
  }
  assert.equal(runCli(['--check-round', '--doc', docFile, '--stage', 'adversarial', '--state-dir', tmp]), 2);
  fs.writeFileSync(docFile, '# Spec\n## Non-Goals\n- A\n- B (cut custom regexes)\n');
  assert.equal(runCli(['--check-round', '--doc', docFile, '--stage', 'adversarial', '--narrowed-scope', 'cut custom regexes', '--state-dir', tmp]), 0);

  // Changing unrelated ## Risks or Goals under ## Goals & Non-Goals must NOT change scopeBoundaryHash,
  // while multiline nested Non-Goals bullets and nested ### under ## Non-Goals MUST change it
  const baseDoc = '# Spec\n## Goals & Non-Goals\n- **Goals:**\n  - G1\n- **Non-Goals:**\n  - NG1\n## Non-Goals\n### Deferred\n- X\n## Risks\n- R1\n';
  assert.equal(scopeBoundaryHash(baseDoc), scopeBoundaryHash('# Spec\n## Goals & Non-Goals\n- **Goals:**\n  - G2\n- **Non-Goals:**\n  - NG1\n## Non-Goals\n### Deferred\n- X\n## Risks\n- R2\n'));
  assert.notEqual(scopeBoundaryHash(baseDoc), scopeBoundaryHash('# Spec\n## Goals & Non-Goals\n- **Goals:**\n  - G1\n- **Non-Goals:**\n  - NG1\n  - Remote telemetry\n## Non-Goals\n### Deferred\n- X\n## Risks\n- R1\n'));
  assert.notEqual(scopeBoundaryHash(baseDoc), scopeBoundaryHash('# Spec\n## Goals & Non-Goals\n- **Goals:**\n  - G1\n- **Non-Goals:**\n  - NG1\n## Non-Goals\n### Deferred\n- X\n- Y\n## Risks\n- R1\n'));

  // Missing branch on --check-delete-branch and unknown --stage on --record-round must exit 2
  assert.equal(runCli(['--check-delete-branch', '', '--json'], { openPrs }), 2);
  assert.equal(runCli(['--record-round', '--slug', 'x', '--stage', 'bogus', '--verdict', 'NO-GO']), 2);

  // Corrupted/truncated round-state file must fail closed (exit 2) instead of resetting the circuit-breaker
  fs.writeFileSync(path.join(tmp, 'spec.json'), '{"stages":{"adversarial":[');
  assert.equal(runCli(['--check-round', '--doc', docFile, '--stage', 'adversarial', '--state-dir', tmp]), 2);
  assert.equal(runCli(['--record-round', '--doc', docFile, '--stage', 'adversarial', '--verdict', 'NO-GO', '--state-dir', tmp]), 2);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('parseUnifiedDiffPatches avoids ReDoS backtracking on malicious quoted diff headers (#727/#728)', () => {
  const t0 = Date.now();
  const pathological = `diff --git "!" "${'\\!'.repeat(20000)}`;
  assert.deepEqual(parseUnifiedDiffPatches(pathological), []);
  assert.ok(Date.now() - t0 < 500, 'pathological header must parse in linear time');

  const escaped = parseUnifiedDiffPatches('diff --git "a/dir\\\\\\"file\\".js" "b/dir\\\\\\"file\\".js"\n+ok');
  assert.equal(escaped.length, 1);
  assert.equal(escaped[0].filename, 'dir\\"file".js');
});
