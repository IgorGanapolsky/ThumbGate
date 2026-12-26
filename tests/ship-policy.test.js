'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  REVIEW_MARKER,
  addedLines,
  evaluatePr,
  globToRegExp,
  loadPolicy,
  matchesAny,
  renderReview,
  selectTests,
  summarizeChecks,
} = require('../scripts/ship-policy');

const policy = loadPolicy();
const routinePr = { author: 'IgorGanapolsky', headRef: 'claude/fix-thing', base: 'main', isDraft: false, labels: [] };
const file = (filename, extra = {}) => ({ filename, additions: 5, deletions: 1, status: 'modified', patch: '@@ -1,1 +1,2 @@\n line\n+added', ...extra });

test('globs: ** spans directories, * stays inside one', () => {
  assert.ok(globToRegExp('.github/workflows/**').test('.github/workflows/ci.yml'));
  assert.ok(globToRegExp('src/**/*stripe*').test('src/api/stripe-webhook.js'));
  assert.ok(globToRegExp('src/**/*stripe*').test('src/stripe.js'));
  assert.ok(!globToRegExp('scripts/*stripe*').test('scripts/sub/stripe.js'));
  assert.ok(matchesAny('README.md', ['**/*.md']));
});

test('routine agent PR with code and tests is auto', () => {
  const r = evaluatePr(routinePr, [file('scripts/foo.js'), file('tests/foo.test.js')], policy);
  assert.equal(r.verdict, 'auto', r.reasons.join('; '));
  assert.deepEqual(r.warnings, []);
});

test('sensitive paths, size, unknown author, fork and odd branch each need Igor', () => {
  const cases = [
    [routinePr, [file('.github/workflows/ci.yml')], /Igor reviews/],
    [routinePr, [file('scripts/stripe-sync.js')], /Igor reviews/],
    [routinePr, [file('config/ship-policy.json')], /Igor reviews/],
    [routinePr, [file('scripts/a.js', { additions: 1100 })], /changed lines/],
    [{ ...routinePr, author: 'someone' }, [file('docs/a.md')], /not on the auto-merge list/],
    [{ ...routinePr, isCrossRepository: true }, [file('docs/a.md')], /fork/],
    [{ ...routinePr, headRef: 'random-branch' }, [file('docs/a.md')], /routine prefix/],
    [{ ...routinePr, base: 'release' }, [file('docs/a.md')], /Targets/],
    [routinePr, [file('tests/old.test.js', { status: 'removed' })], /Deletes tests/],
  ];
  for (const [pr, files, re] of cases) {
    const r = evaluatePr(pr, files, policy);
    assert.equal(r.verdict, 'human', `${files[0].filename} should need Igor`);
    assert.match(r.reasons.join(' '), re);
  }
});

test('routine size limit is exactly 1,000 changed lines, matching the CLAUDE.md split rule', () => {
  assert.equal(policy.autoMerge.maxChangedLines, 1000);
  // file() adds 1 deletion, so 999 additions is exactly 1,000 changed lines.
  const atLimit = evaluatePr(routinePr, [file('scripts/a.js', { additions: 999 })], policy);
  assert.equal(atLimit.verdict, 'auto', atLimit.reasons.join('; '));
  const overLimit = evaluatePr(routinePr, [file('scripts/a.js', { additions: 1000 })], policy);
  assert.equal(overLimit.verdict, 'human');
  assert.match(overLimit.reasons.join(' '), /1001 changed lines \(routine limit 1000\)/);
});

test('copy-only PRs over the routine size merge on their own; code, legal pages and huge sweeps still need Igor', () => {
  const pages = Array.from({ length: 77 }, (_, i) => file(`public/guides/page-${i}.html`, { additions: 6, deletions: 4 }));
  const copy = evaluatePr(routinePr, [...pages, file('tests/pages.test.js'), file('.changeset/pages.md')], policy);
  assert.equal(copy.verdict, 'auto', copy.reasons.join('; '));
  assert.match(copy.warnings.join(' '), /copy-only size limits/);

  const withCode = evaluatePr(routinePr, [...pages, file('scripts/a.js'), file('tests/a.test.js')], policy);
  assert.equal(withCode.verdict, 'human');
  assert.match(withCode.reasons.join(' '), /files \(routine limit/);

  const legal = evaluatePr(routinePr, [...pages, file('public/terms.html')], policy);
  assert.equal(legal.verdict, 'human');

  const huge = evaluatePr(routinePr, [file('docs/a.md', { additions: 5000 })], policy);
  assert.equal(huge.verdict, 'human');
  assert.match(huge.reasons.join(' '), /copy-only limit/);

  const sensitiveCopy = evaluatePr(routinePr, [...pages, file('tests/old.test.js', { status: 'removed' })], policy);
  assert.equal(sensitiveCopy.verdict, 'human', 'deleting a test still needs Igor');

  const small = evaluatePr(routinePr, [file('docs/a.md')], policy);
  assert.deepEqual(small.warnings, []);
});

test('automerge label lets an unprefixed branch through', () => {
  const r = evaluatePr({ ...routinePr, headRef: 'random', labels: [{ name: 'automerge' }] }, [file('docs/a.md')], policy);
  assert.equal(r.verdict, 'auto');
});

test("Igor's igor-review label always needs Igor; the gate's own needs-igor label is recomputed", () => {
  const r = evaluatePr({ ...routinePr, labels: ['igor-review'] }, [file('docs/a.md')], policy);
  assert.equal(r.verdict, 'human');
  assert.match(r.reasons.join(' '), /igor-review/);
  assert.equal(evaluatePr({ ...routinePr, labels: ['needs-igor'] }, [file('docs/a.md')], policy).verdict, 'auto');
});

test('AI, chat, npm and JWT secrets in added lines block like an AWS key', () => {
  const body = 'A'.repeat(40);
  const lines = [
    'sk-' + 'ant-' + body,
    'sk-' + 'proj-' + body,
    'xox' + 'b-' + '1234567890-' + 'abcdefghij',
    'npm' + '_' + body.slice(0, 36),
    'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJ' + 'zdWIiOiIxMjM0.abcdefghijkl',
    'AIza' + 'Sy' + 'A'.repeat(33),
    'sk-' + 'B'.repeat(48),
  ];
  for (const line of lines) {
    const f = file('scripts/x.js', { patch: '@@ -1,0 +1,1 @@\n+const k = "' + line + '";' });
    const r = evaluatePr(routinePr, [f, file('tests/x.test.js')], policy);
    assert.equal(r.verdict, 'human', line.slice(0, 8));
    assert.match(r.reasons.join(' '), /API key|JWT/);
  }
  const prose = file('scripts/x.js', { patch: '@@ -1,0 +1,1 @@\n+// task-sk-learning, sk-short and disk-image are fine' });
  assert.equal(evaluatePr(routinePr, [prose, file('tests/x.test.js')], policy).verdict, 'auto');
});

test('drafts and do-not-merge are held', () => {
  assert.equal(evaluatePr({ ...routinePr, isDraft: true }, [file('docs/a.md')], policy).verdict, 'hold');
  assert.equal(evaluatePr({ ...routinePr, labels: ['do-not-merge'] }, [file('docs/a.md')], policy).verdict, 'hold');
});

test('secrets and --no-verify in added lines block; owner approval cannot override a secret', () => {
  const secret = file('scripts/x.js', { patch: '@@ -1,0 +10,1 @@\n+const k = "AKIA' + 'ABCDEFGHIJKLMNOP";' });
  const r = evaluatePr({ ...routinePr, ownerApprovedHead: true }, [secret, file('tests/x.test.js')], policy);
  assert.equal(r.verdict, 'human');
  assert.match(r.reasons.join(' '), /AWS access key\. \(`scripts\/x\.js:10`\)/);

  const hook = file('scripts/y.js', { patch: '@@ -1,0 +1,1 @@\n+git commit --no' + '-verify' });
  assert.equal(evaluatePr(routinePr, [hook, file('tests/y.test.js')], policy).verdict, 'human');

  // Removed lines and markdown are not scanned.
  const removed = file('scripts/z.js', { patch: '@@ -1,1 +1,0 @@\n-git commit --no' + '-verify' });
  const doc = file('docs/z.md', { patch: '@@ -1,0 +1,1 @@\n+never use --no' + '-verify' });
  assert.equal(evaluatePr(routinePr, [removed, doc, file('tests/z.test.js')], policy).verdict, 'auto');
});

test('owner approval of the head commit turns a path-only "human" into auto', () => {
  const r = evaluatePr({ ...routinePr, ownerApprovedHead: true }, [file('.github/workflows/ci.yml')], policy);
  assert.equal(r.verdict, 'auto');
  assert.match(r.warnings[0], /Igor approved/);
});

test('warnings: code without tests, skipped test', () => {
  const r = evaluatePr(routinePr, [file('src/api/a.js')], policy);
  assert.equal(r.verdict, 'auto');
  assert.match(r.warnings.join(' '), /no test changed/);
  const skip = file('tests/q.test.js', { patch: '@@ -1,0 +1,1 @@\n+test.skip("x", () => {})' });
  assert.match(evaluatePr(routinePr, [skip], policy).warnings.join(' '), /skipped/);
});

test('dependabot: manifests are routine, anything else needs Igor', () => {
  const bot = { ...routinePr, author: 'dependabot[bot]', headRef: 'dependabot/npm/x' };
  assert.equal(evaluatePr(bot, [file('package.json'), file('package-lock.json')], policy).verdict, 'auto');
  assert.equal(evaluatePr(bot, [file('scripts/evil.js')], policy).verdict, 'human');
});

test('addedLines tracks new-file line numbers across hunks', () => {
  const lines = addedLines('@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n@@ -10,1 +20,1 @@\n+z');
  assert.deepEqual(lines, [{ line: 2, text: 'c' }, { line: 3, text: 'd' }, { line: 20, text: 'z' }]);
});

test('selectTests: fast guards plus tests matching changed files, capped', () => {
  const names = ['pr-manager.test.js', 'ship-policy.test.js', 'foo.test.js', 'foo-extra.test.js', 'food.test.js'];
  const out = selectTests(['scripts/foo.js', 'tests/pr-manager.test.js', 'README.md'], { ...policy, fastTests: ['tests/ship-policy.test.js'] }, {
    exists: () => true,
    listTests: () => names,
  });
  assert.deepEqual(out.sort(), ['tests/foo-extra.test.js', 'tests/foo.test.js', 'tests/pr-manager.test.js', 'tests/ship-policy.test.js']);
  // Tests that require or read the changed file are selected even when their name differs.
  const bodies = {
    'uses-foo.test.js': "const foo = require('../scripts/foo');",
    'reads-cfg.test.js': "path.join(__dirname, '..', 'config', 'ship-policy.json')",
    'unrelated.test.js': "require('../scripts/bar')",
  };
  const refs = selectTests(['scripts/foo.js', 'config/ship-policy.json'], { ...policy, fastTests: [] }, {
    exists: () => true,
    listTests: () => Object.keys(bodies),
    readTest: (n) => bodies[n],
  });
  assert.deepEqual(refs.sort(), ['tests/reads-cfg.test.js', 'tests/uses-foo.test.js']);
  // A test the PR adds is selected even though main does not have it yet.
  const added = selectTests(['tests/brand-new.test.js'], { ...policy, fastTests: [] }, { exists: () => false, listTests: () => [] });
  assert.deepEqual(added, ['tests/brand-new.test.js']);
  const capped = selectTests(['scripts/foo.js'], { ...policy, fastTests: [], maxSelectedTests: 1 }, { exists: () => true, listTests: () => names });
  assert.equal(capped.length, 1);
});

test('summarizeChecks ignores optional and self checks', () => {
  const dr = { name: 'design-review', workflowName: 'Design review', status: 'COMPLETED', conclusion: 'SUCCESS' };
  assert.equal(summarizeChecks([dr, { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'Entire Gates', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'merge', status: 'IN_PROGRESS' }], policy).state, 'green');
  assert.equal(summarizeChecks([{ name: 'pr-size', status: 'IN_PROGRESS' }], policy).state, 'pending');
  assert.deepEqual(summarizeChecks([{ name: 'GitGuardian Security Checks', status: 'COMPLETED', conclusion: 'FAILURE' }], policy).failing, ['GitGuardian Security Checks']);
  assert.equal(summarizeChecks([{ context: 'ext', state: 'PENDING' }], policy).state, 'pending');
  // A run cancelled by a newer run of the same check does not count against the PR.
  assert.equal(summarizeChecks([
    dr,
    { name: 'test', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: '2026-11-24T18:36:12Z' },
    { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-24T18:36:30Z' },
  ], policy).state, 'green');
});

test('summarizeChecks treats an expected check that never reported as pending', () => {
  assert.ok((policy.expectedChecks || []).includes('design-review'));
  const r = summarizeChecks([{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }], policy);
  assert.equal(r.state, 'pending');
  assert.deepEqual(r.pending, ['design-review']);
  // A commit status posted under the expected name does not stand in for the check run.
  const forged = summarizeChecks([{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'design-review', state: 'SUCCESS' }], policy);
  assert.equal(forged.state, 'red');
  assert.deepEqual(forged.failing, ['design-review']);
  const ok = { name: 'design-review', workflowName: 'Design review', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-01T20:00:00Z' };
  assert.equal(summarizeChecks([ok], policy).state, 'green');
  // A same-named job in another workflow does not stand in for it.
  const other = summarizeChecks([{ ...ok, workflowName: 'Something else', startedAt: '2026-12-01T21:00:00Z' }], policy);
  assert.equal(other.state, 'red');
  // A check run with no workflow name (Checks API from any App) does not stand in either.
  assert.equal(summarizeChecks([{ ...ok, workflowName: '', startedAt: '2026-12-01T21:00:00Z' }], policy).state, 'red');
  // Skipped is not a pass for an expected check.
  assert.equal(summarizeChecks([{ ...ok, conclusion: 'SKIPPED' }], policy).state, 'red');
  // A red run followed by a green re-run of the same workflow is green (newest wins).
  assert.equal(summarizeChecks([{ ...ok, conclusion: 'FAILURE', startedAt: '2026-12-01T19:00:00Z' }, ok], policy).state, 'green');
});

test('renderReview starts with the sticky marker and says what happens', () => {
  const r = evaluatePr(routinePr, [file('src/api/a.js')], policy);
  const body = renderReview(r, ['tests/a.test.js']);
  assert.ok(body.startsWith(REVIEW_MARKER));
  assert.match(body, /merge on its own/);
  assert.match(body, /tests\/a\.test\.js/);
});

test('ship-gate workflow reads policy from main and merges only the tested commit', () => {
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ship-gate.yml'), 'utf8');
  assert.match(wf, /ref: main/);
  assert.match(wf, /--match-head-commit "\$HEAD_SHA"/);
  assert.doesNotMatch(wf, /pull_request_target/);
  assert.doesNotMatch(wf, /--admin/);
  assert.doesNotMatch(wf, /APPROVE/, 'the gate must never approve a PR');
  assert.match(wf, /converted_to_draft/, 'converting a PR to draft must trigger policy and cancel in-flight runs');
  assert.match(wf, /github\.event\.action != 'converted_to_draft'/, 'converting a fork PR to draft must cancel in-flight steward runs');
  assert.match(wf, /owner_approval_required:/, 'policy must expose owner_approval_required for merge');
  assert.match(wf, /scripts\/ship-policy\.js pre-merge-check/, 'merge must delegate live pre-merge checks to ship-policy.js');
  assert.doesNotMatch(wf, /PM_JSON=/, 'pre-merge JSON must be passed via stdin rather than an env var');
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ship-policy.js'), 'utf8');
  assert.match(scriptSrc, /reviewThreads\(first:100,after:\$threadCursor\)/, 'ship-policy.js must paginate reviewThreads');
  assert.match(scriptSrc, /latestOpinionatedReviews/, 'ship-policy.js must query latestOpinionatedReviews');
  assert.match(wf, /pull_request_review:/, 'an approval must re-run the gate');
  assert.match(wf, /format\('-label-\{0\}', github\.run_id\)/, 'gate label churn must not cancel a run');
  assert.match(wf, /fromJSON\('\["do-not-merge","automerge","igor-review"\]'\)/, 'Igor control labels must not get the label-churn group');
  assert.match(wf, /GH_TOKEN="\$MERGE_TOKEN" gh pr merge/, 'only the merge uses the PAT');
  assert.doesNotMatch(wf, /GH_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT/, 'labels and reads must not use the PAT');
  const sweeper = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'pr-stale-sweeper.yml'), 'utf8');
  assert.match(wf, /needs\.test\.result == 'failure'/, 'red tests must label needs-fix right away');
  assert.match(sweeper, /prs="\$\(gh pr list [^\n]*--limit 1000/, 'steward re-dispatch must list every routine PR and fail loudly');
});

test('steward dispatches the write-token gate for trusted fork PRs (pull_request_target is blocked since 2026-12-02)', () => {
  const sweeper = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'pr-stale-sweeper.yml'), 'utf8');
  assert.match(sweeper, /trustedForkAuthors\.authors/, 'steward must read trusted fork authors from the policy');
  assert.match(sweeper, /isCrossRepository and \(\.isDraft \| not\)/, 'only open, non-draft fork PRs');
  assert.match(sweeper, /gh workflow run ship-gate\.yml -f pr_number="\$n" \|\| echo "::warning::could not dispatch ship-gate for fork/);
});

test('trusted outside contributor fork PRs auto-merge under every other rule; other forks still need Igor', () => {
  const joey = { author: 'jnrahme', headRef: 'docs/fix-links', base: 'main', isDraft: false, labels: [], isCrossRepository: true };
  const ok = evaluatePr(joey, [file('docs/a.md')], policy);
  assert.equal(ok.verdict, 'auto', ok.reasons.join('; '));

  const sensitive = evaluatePr(joey, [file('.github/workflows/ci.yml')], policy);
  assert.equal(sensitive.verdict, 'human');
  assert.match(sensitive.reasons.join(' '), /Igor reviews/);

  const secret = evaluatePr(joey, [file('scripts/x.js', { patch: '@@ -1,0 +10,1 @@\n+const k = "AKIA' + 'ABCDEFGHIJKLMNOP";' }), file('tests/x.test.js')], policy);
  assert.notEqual(secret.verdict, 'auto');

  const stranger = evaluatePr({ ...joey, author: 'someone' }, [file('docs/a.md')], policy);
  assert.equal(stranger.verdict, 'human');
  assert.match(stranger.reasons.join(' '), /fork/);
});


// ---- evidence depth (docs/designs/2026-12-07-ship-gate-evidence-depth.md) ----
const { evidenceFor, buildEvaluation, normalizeEvidencePolicy, fileList } = require('../scripts/ship-policy');

const evPolicy = (mode = 'observe') => ({ ...loadPolicy(), fastTests: ['tests/base.test.js'], evidence: { mode, contractPaths: ['openapi/**', 'adapters/**/*.js'] } });
const here = () => true;

test('evidence depth is none, unit or integration from the chosen tests, by basename, not counting the baseline', () => {
  const p = evPolicy();
  assert.equal(evidenceFor(['a.js'], [], p, { exists: here }).depth, 'none');
  assert.equal(evidenceFor(['a.js'], ['tests/base.test.js'], p, { exists: here }).depth, 'none');
  assert.equal(evidenceFor(['a.js'], ['tests/a.test.js'], p, { exists: here }).depth, 'unit');
  const e = evidenceFor(['a.js'], ['tests/a.test.js', 'tests/e2e-x.test.js', 'tests/base.test.js'], p, { exists: here });
  assert.equal(e.depth, 'integration');
  assert.deepEqual(e.baseline, ['tests/base.test.js']);
  assert.equal(e.chosen.length, 2);
  assert.equal(evidenceFor(['a.js'], ['tests/e2e/plain.test.js'], p, { exists: here }).depth, 'unit', 'a directory named e2e does not count');
});

test('a test file that does not exist on the base is not counted, so a PR cannot add an empty one to raise its depth', () => {
  const e = evidenceFor(['openapi/o.yaml'], ['tests/a.test.js', 'tests/new-smoke.test.js'], evPolicy(), { exists: (t) => t === 'tests/a.test.js' });
  assert.equal(e.depth, 'unit');
});

test('deleted and renamed contract files are seen, and wouldHold needs a contract file with less than integration', () => {
  const p = evPolicy();
  assert.deepEqual(evidenceFor(['openapi/old.yaml'], ['tests/a.test.js'], p, { exists: here }).contract, ['openapi/old.yaml']);
  assert.equal(evidenceFor(['openapi/o.yaml'], ['tests/a.test.js'], p, { exists: here }).wouldHold, true);
  assert.equal(evidenceFor(['openapi/o.yaml'], ['tests/e2e-x.test.js'], p, { exists: here }).wouldHold, false);
  assert.equal(evidenceFor(['docs/a.md'], ['tests/a.test.js'], p, { exists: here }).wouldHold, false);
  assert.equal(evidenceFor(['adapters/x/README.md'], [], p, { exists: here }).contract.length, 0, 'adapter docs are not contract surface');
});

test('a malformed evidence block behaves as observe and never throws; only the exact string enforce enforces', () => {
  for (const bad of [null, undefined, 'x', { mode: 'Enforce', contractPaths: 'x' }, { mode: 'enforce', contractPaths: [1, null, 'a/**'] }]) {
    const n = normalizeEvidencePolicy({ evidence: bad });
    assert.ok(Array.isArray(n.contractPaths));
  }
  assert.equal(normalizeEvidencePolicy({ evidence: { mode: 'Enforce' } }).mode, 'observe');
  assert.equal(normalizeEvidencePolicy({ evidence: { mode: 'enforce' } }).mode, 'enforce');
  assert.equal(normalizeEvidencePolicy(null).mode, 'observe');
  assert.doesNotThrow(() => evidenceFor(['a.js'], ['tests/a.test.js'], { evidence: null }, { exists: here }));
});

test('a failing computation is null in observe and fails closed in enforce', () => {
  const boom = () => { throw new Error('boom'); };
  assert.equal(evidenceFor(['a.js'], ['tests/a.test.js'], evPolicy('observe'), { exists: boom }), null);
  const e = evidenceFor(['a.js'], ['tests/a.test.js'], evPolicy('enforce'), { exists: boom });
  assert.equal(e.error, true);
  assert.equal(e.wouldHold, true);
  assert.equal(e.depth, 'unknown');
});

const prOk = { author: 'IgorGanapolsky', headRef: 'claude/x', base: 'main', labels: [], headSha: 'abc' };
const apiFile = { filename: 'openapi/o.yaml', status: 'modified', additions: 1, deletions: 0, patch: '' };

test('observe never changes a verdict; enforce sends a thin-evidence contract change to a person, but not an owner-approved one, a hold, or integration evidence', () => {
  const policy = evPolicy('observe');
  const unit = { depth: 'unit', contract: ['openapi/o.yaml'], chosen: ['tests/a.test.js'], baseline: [], unit: [], integration: [], wouldHold: true, mode: 'observe' };
  assert.equal(evaluatePr(prOk, [apiFile], policy, { evidence: unit }).verdict, 'auto');
  assert.equal(evaluatePr(prOk, [apiFile], policy).verdict, 'auto', 'three-argument callers are unchanged');
  const enforce = { ...unit, mode: 'enforce' };
  const held = evaluatePr(prOk, [apiFile], evPolicy('enforce'), { evidence: enforce });
  assert.equal(held.verdict, 'human');
  assert.match(held.reasons.join('\n'), /Contract surface touched with only unit evidence: `openapi\/o.yaml`\./);
  assert.equal(evaluatePr({ ...prOk, ownerApprovedHead: true }, [apiFile], evPolicy('enforce'), { evidence: enforce }).verdict, 'auto');
  assert.equal(evaluatePr({ ...prOk, isDraft: true }, [apiFile], evPolicy('enforce'), { evidence: enforce }).verdict, 'hold');
  assert.equal(evaluatePr(prOk, [apiFile], evPolicy('enforce'), { evidence: { ...enforce, depth: 'integration', wouldHold: false } }).verdict, 'auto');
  const err = evaluatePr(prOk, [apiFile], evPolicy('enforce'), { evidence: { error: true, wouldHold: true, mode: 'enforce', depth: 'unknown', contract: [] } });
  assert.match(err.reasons.join('\n'), /Evidence depth could not be computed\./);
});

test('the review comment shows the evidence line, the observe would-hold marker, the error text, and nothing without evidence', () => {
  const result = { verdict: 'auto', reasons: [], warnings: [], files: ['a'], changedLines: 1 };
  const ev = { depth: 'unit', contract: ['openapi/o.yaml'], chosen: ['t1', 't2'], baseline: ['b'], wouldHold: true, mode: 'observe' };
  const text = renderReview(result, ['tests/a.test.js'], ev);
  assert.match(text, /Evidence depth: unit \(by test file name\): 2 chosen tests, 1 baseline\. Contract surface: `openapi\/o.yaml`\. Would be sent to a person in enforce mode\./);
  assert.ok(text.indexOf('Tests run by the gate') < text.indexOf('Evidence depth') && text.indexOf('Evidence depth') < text.indexOf('_Policy:'));
  assert.match(renderReview(result, [], { ...ev, wouldHold: false, contract: [] }), /Contract surface: none\.$/m);
  assert.match(renderReview(result, [], { error: true }), /Evidence depth: could not be computed\./);
  assert.doesNotMatch(renderReview(result, []), /Evidence depth/);
});

test('buildEvaluation uses the untruncated test list for depth, adds the truncation warning last, and writes empty outputs for null evidence', () => {
  const policy = { ...evPolicy('observe'), maxSelectedTests: 60 };
  const many = Array.from({ length: 70 }, (_, i) => (i === 65 ? 'tests/e2e-late.test.js' : `tests/t${i}.test.js`));
  const out = buildEvaluation(prOk, [apiFile, { filename: 'old/path.js', previous_filename: 'openapi/gone.yaml', status: 'renamed', additions: 0, deletions: 0 }], policy, { selectTests: () => many, exists: here });
  assert.equal(out.tests.length, 60);
  assert.equal(out.evidence.depth, 'integration');
  assert.deepEqual(out.evidence.contract, ['openapi/o.yaml', 'openapi/gone.yaml']);
  assert.match(out.result.warnings[out.result.warnings.length - 1], /70 tests match this change; the gate ran the first 60/);
  assert.equal(out.outputs.evidence_depth, 'integration');
  assert.equal(out.outputs.evidence_would_hold, 'false');
  const boom = buildEvaluation(prOk, [apiFile], policy, { selectTests: () => ['tests/a.test.js'], exists: () => { throw new Error('x'); } });
  assert.equal(boom.evidence, null);
  assert.equal(boom.outputs.evidence_depth, '');
  assert.equal(boom.outputs.evidence_would_hold, '');
});

test('fileList backticks, joins with commas, caps at five and says none when empty', () => {
  assert.equal(fileList([]), 'none');
  assert.equal(fileList(['a', 'b']), '`a`, `b`');
  assert.equal(fileList(['a', 'b', 'c', 'd', 'e', 'f', 'g']), '`a`, `b`, `c`, `d`, `e` and 2 more');
});

// ---- pre-merge draft/hold guard (docs/designs/2026-12-26-ship-gate-draft-guard.md) ----
const { spawnSync } = require('node:child_process');
const { evaluatePreMerge, fetchPreMergeState, sanitizeReason } = require('../scripts/ship-policy');

function makePreMergePr(overrides = {}) {
  return {
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefOid: '5e30ae23d8cd16e9f1a101527949b1f81780e25e',
    labels: { nodes: [{ name: 'routine' }], pageInfo: { hasNextPage: false } },
    latestOpinionatedReviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
    reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: null } },
    ...overrides,
  };
}

test('buildEvaluation emits owner_approval_required true only when ownerApprovedHead overrides reasons', () => {
  const routineOut = buildEvaluation(prOk, [file('docs/a.md')], policy, { selectTests: () => [], exists: here });
  assert.equal(routineOut.result.verdict, 'auto');
  assert.equal(routineOut.outputs.owner_approval_required, 'false');

  const sensitiveApproved = buildEvaluation(
    { ...prOk, ownerApprovedHead: true },
    [file('.github/workflows/ci.yml')],
    policy,
    { selectTests: () => [], exists: here },
  );
  assert.equal(sensitiveApproved.result.verdict, 'auto');
  assert.equal(sensitiveApproved.outputs.owner_approval_required, 'true');

  const unapproved = buildEvaluation(prOk, [file('.github/workflows/ci.yml')], policy, { selectTests: () => [], exists: here });
  assert.equal(unapproved.result.verdict, 'human');
  assert.equal(unapproved.outputs.owner_approval_required, 'false');
});

test('evaluatePreMerge allows open ready PR and skips draft, closed, merged, retargeted, held, and superseded PRs', () => {
  const head = '5e30ae23d8cd16e9f1a101527949b1f81780e25e';
  const ok = evaluatePreMerge({ data: { repository: { pullRequest: makePreMergePr() } } }, { expectedHeadSha: head, policy });
  assert.deepEqual(ok, { ok: true, action: 'merge', reason: 'Ready to merge.', openThreads: 0 });

  assert.equal(evaluatePreMerge(makePreMergePr({ isDraft: true }), { expectedHeadSha: head, policy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ state: 'CLOSED' }), { expectedHeadSha: head, policy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ state: 'MERGED' }), { expectedHeadSha: head, policy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ baseRefName: 'release' }), { expectedHeadSha: head, policy }).action, 'skip');

  const held = evaluatePreMerge(
    makePreMergePr({ labels: { nodes: [{ name: 'DO-NOT-MERGE' }], pageInfo: { hasNextPage: false } } }),
    { expectedHeadSha: head, policy },
  );
  assert.equal(held.action, 'skip');
  assert.match(held.reason, /do-not-merge/);

  const moved = evaluatePreMerge(makePreMergePr({ headRefOid: 'deadbeef00000000000000000000000000000000' }), { expectedHeadSha: head, policy });
  assert.equal(moved.action, 'skip');
  assert.match(moved.reason, /Head commit moved/);
});

test('evaluatePreMerge enforces owner CHANGES_REQUESTED, igor-review, requireOwnerApproval, autoMerge.enabled, and unconditional review truncation', () => {
  const head = '5e30ae23d8cd16e9f1a101527949b1f81780e25e';
  const ownerApproveHead = { state: 'APPROVED', author: { login: 'igorganapolsky' }, commit: { oid: head } };
  const ownerApproveOld = { state: 'APPROVED', author: { login: 'IgorGanapolsky' }, commit: { oid: '0000000000000000000000000000000000000000' } };
  const ownerChangesReq = { state: 'CHANGES_REQUESTED', author: { login: 'IgorGanapolsky' }, commit: { oid: head } };
  const ownerDismissed = { state: 'DISMISSED', author: { login: 'IgorGanapolsky' }, commit: { oid: head } };

  // Owner CHANGES_REQUESTED skips even without igor-review.
  const chReq = evaluatePreMerge(
    makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerChangesReq], pageInfo: { hasPreviousPage: false } } }),
    { expectedHeadSha: head, policy },
  );
  assert.equal(chReq.action, 'skip');
  assert.match(chReq.reason, /Owner requested changes/);

  // Unconditional truncation check without igor-review: owner absent -> error; owner present CHANGES_REQUESTED -> skip; owner present APPROVED -> merge.
  const truncAbsent = evaluatePreMerge(
    makePreMergePr({ latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author: { login: 'other' }, commit: { oid: head } }], pageInfo: { hasPreviousPage: true } } }),
    { expectedHeadSha: head, policy },
  );
  assert.equal(truncAbsent.action, 'error');
  const truncChanges = evaluatePreMerge(
    makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerChangesReq], pageInfo: { hasPreviousPage: true } } }),
    { expectedHeadSha: head, policy },
  );
  assert.equal(truncChanges.action, 'skip');
  const truncApproved = evaluatePreMerge(
    makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerApproveHead], pageInfo: { hasPreviousPage: true } } }),
    { expectedHeadSha: head, policy },
  );
  assert.equal(truncApproved.action, 'merge');

  // igor-review requires active APPROVED on head.
  const igorLabels = { nodes: [{ name: 'Igor-Review' }], pageInfo: { hasNextPage: false } };
  assert.equal(evaluatePreMerge(makePreMergePr({ labels: igorLabels }), { expectedHeadSha: head, policy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ labels: igorLabels, latestOpinionatedReviews: { nodes: [ownerApproveOld], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ labels: igorLabels, latestOpinionatedReviews: { nodes: [ownerApproveHead], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy }).action, 'merge');

  // Falsy policy.labels.ownerReview disables the owner-review label check.
  const noOwnerLabelPolicy = { ...policy, labels: { ...policy.labels, ownerReview: '' } };
  assert.equal(evaluatePreMerge(makePreMergePr({ labels: igorLabels }), { expectedHeadSha: head, policy: noOwnerLabelPolicy }).action, 'merge');

  // requireOwnerApproval catches dismissed approval even without igor-review.
  assert.equal(evaluatePreMerge(makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerDismissed], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy, requireOwnerApproval: true }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerApproveHead], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy, requireOwnerApproval: true }).action, 'merge');

  // autoMerge.enabled === false requires owner approval on head.
  const killSwitchPolicy = { ...policy, autoMerge: { ...policy.autoMerge, enabled: false } };
  assert.equal(evaluatePreMerge(makePreMergePr(), { expectedHeadSha: head, policy: killSwitchPolicy }).action, 'skip');
  assert.equal(evaluatePreMerge(makePreMergePr({ latestOpinionatedReviews: { nodes: [ownerApproveHead], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy: killSwitchPolicy }).action, 'merge');
});

test('evaluatePreMerge handles reviewThreads, fails closed on every malformed or truncated input, and sanitizes reasons', () => {
  const head = '5e30ae23d8cd16e9f1a101527949b1f81780e25e';
  const open = evaluatePreMerge(
    makePreMergePr({ reviewThreads: { nodes: [{ isResolved: true }, { isResolved: false }], pageInfo: { hasNextPage: false, endCursor: null } } }),
    { expectedHeadSha: head, policy },
  );
  assert.deepEqual(open, { ok: false, action: 'needs-fix', reason: '1 review thread(s) open.', openThreads: 1 });

  const errorCases = [
    ['null payload', null, { expectedHeadSha: head, policy }],
    ['array payload', [], { expectedHeadSha: head, policy }],
    ['GraphQL errors array', { errors: [{ message: 'boom' }], data: { repository: { pullRequest: makePreMergePr() } } }, { expectedHeadSha: head, policy }],
    ['malformed policy null', makePreMergePr(), { expectedHeadSha: head, policy: null }],
    ['malformed policy array', makePreMergePr(), { expectedHeadSha: head, policy: [] }],
    ['non-string expectedHeadSha', makePreMergePr(), { expectedHeadSha: true, policy }],
    ['whitespace expectedHeadSha', makePreMergePr(), { expectedHeadSha: '   ', policy }],
    ['empty state', makePreMergePr({ state: '' }), { expectedHeadSha: head, policy }],
    ['unknown state', makePreMergePr({ state: 'DRAFT' }), { expectedHeadSha: head, policy }],
    ['missing baseRefName', makePreMergePr({ baseRefName: '' }), { expectedHeadSha: head, policy }],
    ['missing headRefOid', makePreMergePr({ headRefOid: null }), { expectedHeadSha: head, policy }],
    ['truncated labels', makePreMergePr({ labels: { nodes: [], pageInfo: { hasNextPage: true } } }), { expectedHeadSha: head, policy }],
    ['missing labels pageInfo', makePreMergePr({ labels: { nodes: [] } }), { expectedHeadSha: head, policy }],
    ['malformed label node', makePreMergePr({ labels: { nodes: [null], pageInfo: { hasNextPage: false } } }), { expectedHeadSha: head, policy }],
    ['missing reviews pageInfo', makePreMergePr({ latestOpinionatedReviews: { nodes: [] } }), { expectedHeadSha: head, policy }],
    ['missing review state', makePreMergePr({ latestOpinionatedReviews: { nodes: [{ author: { login: 'IgorGanapolsky' }, commit: { oid: head } }], pageInfo: { hasPreviousPage: false } } }), { expectedHeadSha: head, policy }],
    ['missing threads pageInfo', makePreMergePr({ reviewThreads: { nodes: [] } }), { expectedHeadSha: head, policy }],
    ['non-boolean threads hasNextPage', makePreMergePr({ reviewThreads: { nodes: [], pageInfo: { hasNextPage: 'no' } } }), { expectedHeadSha: head, policy }],
    ['malformed thread node', makePreMergePr({ reviewThreads: { nodes: [null], pageInfo: { hasNextPage: false } } }), { expectedHeadSha: head, policy }],
    ['truncated reviewThreads', makePreMergePr({ reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true } } }), { expectedHeadSha: head, policy }],
  ];
  for (const [label, payload, opts] of errorCases) {
    const res = evaluatePreMerge(payload, opts);
    assert.equal(res.ok, false, label);
    assert.equal(res.action, 'error', label);
    assert.equal(res.openThreads, null, label);
  }
  const gqlErr = evaluatePreMerge({ errors: [{ message: 'rate limited' }] }, { expectedHeadSha: head, policy });
  assert.equal(gqlErr.reason, 'GraphQL response contained errors.');

  // Reason sanitization applies to interpolated values like baseRefName.
  const injected = evaluatePreMerge(makePreMergePr({ baseRefName: 'foo\n:::set-output name=x::1' }), { expectedHeadSha: head, policy });
  assert.equal(injected.action, 'skip');
  assert.doesNotMatch(injected.reason, /[\r\n]|::/);
});

test('fetchPreMergeState paginates reviewThreads, uses latest page fields, detects cursor cycles, and fails closed', () => {
  const calls = [];
  const p1 = { data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } }) } } };
  const p2 = { data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: 'c2' } } }) } } };
  const merged = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: (args) => { calls.push(args); return JSON.stringify(calls.length === 1 ? p1 : p2); },
  });
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].some((a) => a.startsWith('threadCursor=')), 'page 1 omits threadCursor');
  assert.ok(calls[0].includes('owner=IgorGanapolsky') && calls[0][calls[0].indexOf('owner=IgorGanapolsky') - 1] === '-f', 'string vars use -f');
  assert.ok(calls[0].includes('n=6957') && calls[0][calls[0].indexOf('n=6957') - 1] === '-F', 'int n uses -F');
  assert.ok(calls[1].includes('threadCursor=c1') && calls[1][calls[1].indexOf('threadCursor=c1') - 1] === '-f', 'page 2 passes -f threadCursor');
  assert.equal(evaluatePreMerge(merged, { policy }).action, 'merge');

  // Mid-pagination draft transition on page 2 overwrites page 1's isDraft: false.
  const p2Draft = { data: { repository: { pullRequest: makePreMergePr({ isDraft: true, reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: 'c2' } } }) } } };
  let n = 0;
  const drafted = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => JSON.stringify(++n === 1 ? p1 : p2Draft),
  });
  assert.equal(evaluatePreMerge(drafted, { policy }).action, 'skip');

  // Page 2 GraphQL errors return raw error payload.
  n = 0;
  const errPage = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => JSON.stringify(++n === 1 ? p1 : { errors: [{ message: 'boom' }] }),
  });
  assert.equal(evaluatePreMerge(errPage, { policy }).action, 'error');

  // Repeating/oscillating cursor stops immediately and fails closed (hasNextPage stays true).
  let cycleCalls = 0;
  const cycle = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => {
      cycleCalls += 1;
      const cur = cycleCalls % 2 === 1 ? 'c1' : 'c2';
      return JSON.stringify({ data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true, endCursor: cur } } }) } } });
    },
  });
  assert.equal(cycleCalls, 3, 'stops on first repeated cursor instead of looping to maxPages');
  assert.equal(evaluatePreMerge(cycle, { policy }).action, 'error');

  // Short-circuits on page 1 unresolved thread and handles null thread node without throwing.
  let openCalls = 0;
  const openRes = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => {
      openCalls += 1;
      return JSON.stringify({ data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } }) } } });
    },
  });
  assert.equal(openCalls, 1);
  assert.equal(evaluatePreMerge(openRes, { policy }).action, 'needs-fix');

  const nullThread = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => JSON.stringify({ data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [null], pageInfo: { hasNextPage: false, endCursor: null } } }) } } }),
  });
  assert.equal(evaluatePreMerge(nullThread, { policy }).action, 'error');

  const badPageInfo = fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', {
    execGh: () => JSON.stringify({ data: { repository: { pullRequest: makePreMergePr({ reviewThreads: { nodes: [], pageInfo: null } }) } } }),
  });
  assert.equal(evaluatePreMerge(badPageInfo, { policy }).action, 'error');

  assert.throws(() => fetchPreMergeState('6957', 'IgorGanapolsky/ThumbGate', { maxPages: 0 }), /positive integer/);
});

test('sanitizeReason and CLI pre-merge-check handle valid JSON, malformed JSON, and invalid flags', () => {
  assert.equal(sanitizeReason('line1\n:::warning::foo\r\nbar'), 'line1 : : :warning: :foo bar');
  assert.equal(sanitizeReason('a'.repeat(700)).length, 500);
  assert.doesNotMatch(sanitizeReason('::::::'), /::/);

  const script = path.join(__dirname, '..', 'scripts', 'ship-policy.js');
  const runCli = (args, input = '') => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', input });

  const ok = runCli(['pre-merge-check', '--stdin', '--head-sha', '5e30ae23d8cd16e9f1a101527949b1f81780e25e'], JSON.stringify(makePreMergePr()));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).action, 'merge');

  const badJson = runCli(['pre-merge-check', '--stdin'], '{not json');
  assert.equal(badJson.status, 0);
  assert.equal(JSON.parse(badJson.stdout).action, 'error');

  for (const badArgs of [
    ['pre-merge-check'],
    ['pre-merge-check', '--pr', '1', '--stdin'],
    ['pre-merge-check', '--stdin', '--head-sha'],
    ['pre-merge-check', '--stdin', '--head-sha', '   '],
    ['pre-merge-check', '--stdin', '--policy'],
    ['pre-merge-check', '--stdin', '--require-owner-approval', 'false'],
    ['pre-merge-check', '--stdin', 'extra-positional'],
  ]) {
    const res = runCli(badArgs);
    assert.equal(res.status, 2, badArgs.join(' '));
  }
});
