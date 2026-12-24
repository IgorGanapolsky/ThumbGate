#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  evaluatePrHygiene,
  extractDeclaredReferences,
  flattenPaginatedFiles,
  isCodeFile,
  isReleasePr,
  parseArgs,
  renderSummaryMarkdown,
  scanFilePatchesForSecuritySmells,
} = require('../scripts/pr-hygiene-guard');

test('isReleasePr detects release titles and branches', () => {
  assert.equal(isReleasePr({ title: '[TG] release(cli): v1.105.0', headRefName: 'claude/project-thread-abc' }), true);
  assert.equal(isReleasePr({ title: 'chore(release): v1.104.1', headRefName: 'release/1.104.1' }), true);
  assert.equal(isReleasePr({ title: 'feat(gates): add check', headRefName: 'claude/release-1.104.1' }), true);
  assert.equal(isReleasePr({ title: 'fix(site): dead link', headRefName: 'fix/dead-link' }), false);
});

test('isCodeFile excludes docs, changelogs, changesets, and package manifests', () => {
  assert.equal(isCodeFile('scripts/gates-engine.js'), true);
  assert.equal(isCodeFile('public/index.html'), true);
  assert.equal(isCodeFile('package.json'), false);
  assert.equal(isCodeFile('package-lock.json'), false);
  assert.equal(isCodeFile('.changeset/foo.md'), false);
  assert.equal(isCodeFile('docs/ops/ship-pipeline.md'), false);
  assert.equal(isCodeFile('README.md'), false);
});

test('extractDeclaredReferences parses Supersedes and Stack-On links', () => {
  const refs = extractDeclaredReferences('Supersedes #6857 and Stack-On: #6860.');
  assert.deepEqual([...refs].sort((a, b) => a - b), [6857, 6860]);
});

test('evaluatePrHygiene blocks duplicate open ready release PRs unless Supersedes is declared', () => {
  const older = { number: 6857, title: '[TG] release(cli): v1.104.1', isDraft: false, headRefName: 'claude/release-1.104.1', files: ['package.json'] };
  const newer = { number: 6862, title: '[TG] release(cli): v1.105.0', isDraft: false, headRefName: 'claude/project-thread-x', files: ['package.json'] };

  const blocked = evaluatePrHygiene({ currentPr: newer, openPrs: [older, newer] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.collisions[0].type, 'duplicate_release');
  assert.match(blocked.errors[0], /#6857/);

  const allowed = evaluatePrHygiene({
    currentPr: { ...newer, body: 'Supersedes #6857 because minor bump is required.' },
    openPrs: [older, newer],
  });
  assert.equal(allowed.ok, true);
});

test('evaluatePrHygiene blocks 100% code-file overlap with an older ready PR and warns on partial overlap', () => {
  const older = {
    number: 6858,
    title: 'fix(gates): readonly',
    isDraft: false,
    files: ['scripts/gates-engine.js', 'scripts/block-log.js', '.changeset/a.md'],
  };
  const exactDup = {
    number: 6860,
    title: 'fix(gates): readonly v2',
    isDraft: false,
    files: ['scripts/gates-engine.js', '.changeset/b.md'],
  };
  const partial = {
    number: 6861,
    title: 'fix(gates): also touch kiro',
    isDraft: false,
    files: ['scripts/gates-engine.js', 'scripts/kiro-hook-gate.js'],
  };

  const dupRes = evaluatePrHygiene({ currentPr: exactDup, openPrs: [older, exactDup] });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.collisions[0].type, 'full_code_overlap');
  assert.match(dupRes.errors[0], /#6858/);

  const stackedRes = evaluatePrHygiene({
    currentPr: { ...exactDup, body: 'Stack-On: #6858' },
    openPrs: [older, exactDup],
  });
  assert.equal(stackedRes.ok, true);

  const partialRes = evaluatePrHygiene({ currentPr: partial, openPrs: [older, partial] });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.collisions[0].type, 'partial_code_overlap');
  assert.match(partialRes.warnings[0], /#6858/);
});

test('evaluatePrHygiene warns on WIP ceiling by default and hard-fails with strictWip', () => {
  const openPrs = Array.from({ length: 6 }, (_, idx) => ({
    number: 100 + idx,
    title: `fix: item ${idx}`,
    isDraft: false,
    files: [`scripts/item-${idx}.js`],
  }));

  const soft = evaluatePrHygiene({
    currentPr: openPrs[5],
    openPrs,
    maxOpenPrs: 5,
    maxReadyPrs: 5,
    strictWip: false,
  });
  assert.equal(soft.ok, true);
  assert.equal(soft.warnings.length, 2);

  const strict = evaluatePrHygiene({
    currentPr: openPrs[5],
    openPrs,
    maxOpenPrs: 5,
    maxReadyPrs: 5,
    strictWip: true,
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.errors.length, 2);
});

test('evaluatePrHygiene skips draft and dependabot collision enforcement', () => {
  const older = { number: 10, title: 'release(cli): v1.0.0', isDraft: false, files: ['scripts/a.js'] };
  const draft = { number: 11, title: 'release(cli): v1.0.1', isDraft: true, files: ['scripts/a.js'] };
  const dep = { number: 12, title: 'bump', isDraft: false, author: { login: 'dependabot[bot]' }, files: ['scripts/a.js'] };

  assert.equal(evaluatePrHygiene({ currentPr: draft, openPrs: [older, draft] }).ok, true);
  assert.equal(evaluatePrHygiene({ currentPr: dep, openPrs: [older, dep] }).skipped, true);
});

test('parseArgs validates flags and renderSummaryMarkdown formats report', () => {
  const parsed = parseArgs(['--pr', '6872', '--repo=IgorGanapolsky/ThumbGate', '--max-open-prs', '30', '--strict-wip', '--json']);
  assert.equal(parsed.prNumber, 6872);
  assert.equal(parsed.repo, 'IgorGanapolsky/ThumbGate');
  assert.equal(parsed.maxOpenPrs, 30);
  assert.equal(parsed.strictWip, true);
  assert.equal(parsed.json, true);
  assert.throws(() => parseArgs(['--pr', 'abc']), /positive integer/);

  const md = renderSummaryMarkdown({
    ok: false,
    skipped: false,
    totalOpenCount: 40,
    maxOpenPrs: 35,
    readyOpenCount: 22,
    maxReadyPrs: 20,
    errors: ['Duplicate open release PR collision with #6857'],
    warnings: ['Repo has 40 open PRs'],
  }, 6862);
  assert.match(md, /PR #6862/);
  assert.match(md, /FAIL/);
  assert.match(md, /#6857/);
});

test('flattenPaginatedFiles flattens multi-page --slurp GitHub API responses', () => {
  const pages = [
    [{ filename: 'scripts/a.js' }, { filename: 'scripts/b.js' }],
    [{ filename: 'scripts/c.js' }],
  ];
  assert.deepEqual(flattenPaginatedFiles(pages), ['scripts/a.js', 'scripts/b.js', 'scripts/c.js']);
  assert.deepEqual(flattenPaginatedFiles([{ filename: 'scripts/single.js' }]), ['scripts/single.js']);
});

test('scanFilePatchesForSecuritySmells catches recurring CodeQL patterns on added lines only', () => {
  const findings = scanFilePatchesForSecuritySmells([
    {
      filename: 'scripts/sample.js',
      patch: [
        '@@ -1,2 +1,4 @@',
        '-const old = new RegExp(arg, "i");',
        '+const badRe = new RegExp(userArg, "i");',
        '+const badHash = crypto.createHash("sha256").update(apiKey).digest("hex");',
        '+// new RegExp(commentOnly) is ignored',
      ].join('\n'),
    },
    {
      filename: 'tests/page.test.js',
      patch: [
        '+const stripped = html.replace(/<script>.*<\\/script>/g, "");',
        '+assert.ok(url.includes("generativelanguage.googleapis.com"));',
      ].join('\n'),
    },
  ]);
  const rules = findings.map((f) => f.rule).sort();
  assert.deepEqual(rules, [
    'js/bad-tag-filter',
    'js/incomplete-url-substring-sanitization',
    'js/insufficient-password-hash',
    'js/regex-injection',
  ]);
});

test('evaluatePrHygiene warns on draft collisions and draft WIP ceilings without blocking draft saves', () => {
  const peerDraft = { number: 6887, title: 'WebMCP A', isDraft: true, files: ['public/js/webmcp.js'] };
  const curDraft = { number: 6888, title: 'WebMCP B', isDraft: true, files: ['public/js/webmcp.js'] };
  const res = evaluatePrHygiene({ currentPr: curDraft, openPrs: [peerDraft, curDraft], maxDraftPrs: 1 });
  assert.equal(res.ok, true, 'draft collisions warn without blocking saves');
  assert.equal(res.collisions[0].type, 'draft_code_overlap');
  assert.ok(res.warnings.some((w) => /draft ceiling/.test(w)));
  assert.ok(res.warnings.some((w) => /#6887/.test(w)));
});

test('pr-hygiene-guard runs inside existing pr-size workflow from trusted main without adding a new workflow', () => {
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', '.github', 'workflows', 'pr-hygiene-guard.yml')),
    false,
    'must integrate into existing pr-size.yml instead of adding a new workflow',
  );
  const wf = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'pr-size.yml'),
    'utf8',
  );
  assert.match(wf, /contents:\s*read/);
  assert.match(wf, /pull-requests:\s*read/);
  assert.match(wf, /types:\s*\[[^\]]*edited[^\]]*closed[^\]]*\]/);
  assert.match(wf, /refs\/remotes\/origin\/main:scripts\/pr-hygiene-guard\.js/);
  assert.match(wf, /refresh-colliding-prs:/);
  assert.match(wf, /gh run rerun/);
});
