#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  evaluateMergeGroupFreeze,
  evaluatePrHygiene,
  extractAllowedSecuritySmells,
  extractDeclaredReferences,
  extractPrNumberFromMergeGroupRef,
  flattenPaginatedFiles,
  hasOverlappingRegexQuantifier,
  isCodeFile,
  isReleasePr,
  parseArgs,
  parseMergeFreeze,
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

test('scanFilePatchesForSecuritySmells catches all 6 recurring CodeQL patterns on added lines without false positives', () => {
  const findings = scanFilePatchesForSecuritySmells([
    {
      filename: 'scripts/sample.js',
      patch: [
        '@@ -1,2 +1,6 @@',
        '-const old = new RegExp(arg, "i");',
        '+const badRe = new RegExp(userArg, "i");',
        '+const badHash = crypto.createHash("sha256").update(apiKey).digest("hex");',
        '+if (!/^([-+][a-z]*o[a-z]*|--rcfile)$/i.test(prev)) break;',
        '+const safeKebab = /^[a-z]+-[a-z]+$/.test(name);',
        '+// new RegExp(commentOnly) is ignored',
      ].join('\n'),
    },
    {
      filename: 'tests/page.test.js',
      patch: [
        '+const stripped = html.replace(/<style>.*<\\/style>/g, "");',
        '+assert.ok(url.includes("registry.npmjs.org"));',
        '+const hash = crypto.createHash("sha256").update(issued.key).digest("hex");',
        '+fs.writeFileSync(stub, `require(${JSON.stringify(modPath)}).ok = true;`);',
      ].join('\n'),
    },
  ]);
  const rules = findings.map((f) => f.rule).sort();
  assert.deepEqual(rules, [
    'js/bad-code-sanitization',
    'js/bad-tag-filter',
    'js/incomplete-url-substring-sanitization',
    'js/insufficient-password-hash',
    'js/insufficient-password-hash',
    'js/polynomial-redos',
    'js/regex-injection',
  ]);
});

test('hasOverlappingRegexQuantifier flags overlapping/nested quantifiers and ignores safe regexes', () => {
  assert.equal(hasOverlappingRegexQuantifier('if (/^[-+][a-z]*o[a-z]*$/i.test(s)) {}'), true);
  assert.equal(hasOverlappingRegexQuantifier('const r = /^([a-z]+)+$/;'), true);
  assert.equal(hasOverlappingRegexQuantifier('const r2 = /(?:.+)+/;'), true);
  assert.equal(hasOverlappingRegexQuantifier('const kebab = /^[a-z]+-[a-z]+$/;'), false);
  assert.equal(hasOverlappingRegexQuantifier('const semver = /^[0-9]+\\.[0-9]+\\.[0-9]+$/;'), false);
  assert.equal(hasOverlappingRegexQuantifier('const trim = /^[^a-z0-9]+|[^a-z0-9]+$/g;'), false);
  assert.equal(hasOverlappingRegexQuantifier('const comments = /^(?:    #.*\\n)*name:/m;'), false);
});

test('evaluatePrHygiene hard-blocks unwaived security smells on Ready PRs, warns on Draft PRs, and honors Allow-Security-Smell', () => {
  const smellEntry = {
    filename: 'scripts/new-tool.js',
    patch: '+const re = new RegExp(arg, "i");\n',
  };
  const readyPr = {
    number: 7001,
    title: 'feat: tool',
    isDraft: false,
    body: 'Adds helper.',
    files: ['scripts/new-tool.js'],
    fileEntries: [smellEntry],
  };
  const draftPr = { ...readyPr, number: 7002, isDraft: true };
  const waivedPr = {
    ...readyPr,
    number: 7003,
    body: 'Adds helper.\nAllow-Security-Smell: js/regex-injection',
  };

  assert.deepEqual([...extractAllowedSecuritySmells(waivedPr.body)], ['js/regex-injection']);

  const blocked = evaluatePrHygiene({ currentPr: readyPr, openPrs: [readyPr] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errors.length, 1);
  assert.match(blocked.errors[0], /\[js\/regex-injection\].*Allow-Security-Smell/);

  const draftRes = evaluatePrHygiene({ currentPr: draftPr, openPrs: [draftPr] });
  assert.equal(draftRes.ok, true);
  assert.ok(draftRes.warnings.some((w) => /\[js\/regex-injection\].*will hard-fail when PR is marked Ready/.test(w)));

  const waivedRes = evaluatePrHygiene({ currentPr: waivedPr, openPrs: [waivedPr] });
  assert.equal(waivedRes.ok, true);
  assert.ok(waivedRes.warnings.some((w) => /waived via Allow-Security-Smell: js\/regex-injection/.test(w)));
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
  assert.match(wf, /THUMBGATE_MERGE_FREEZE:\s*\$\{\{\s*vars\.THUMBGATE_MERGE_FREEZE\s*\}\}/);
  assert.match(wf, /Enforce repository merge freeze \(merge_group \/ Dependabot\)/);
  assert.match(wf, /refresh-colliding-prs:/);
  assert.match(wf, /gh run rerun/);
});

test('parseMergeFreeze handles inactive, freeze-all, allowlists, and fails closed on free-text notes', () => {
  assert.equal(parseMergeFreeze('').active, false);
  assert.equal(parseMergeFreeze('false').active, false);
  assert.equal(parseMergeFreeze('off').active, false);

  const all = parseMergeFreeze('all');
  assert.equal(all.active, true);
  assert.equal(all.allowlist.size, 0);

  const allow = parseMergeFreeze('#6893, 6911');
  assert.equal(allow.active, true);
  assert.deepEqual([...allow.allowlist].sort((a, b) => a - b), [6893, 6911]);

  // Free-text freeze reasons like "1.105.0 hold" must fail closed without matching version digits.
  const prose = parseMergeFreeze('1.105.0 release hold');
  assert.equal(prose.active, true);
  assert.equal(prose.allowlist.size, 0);
});

test('evaluatePrHygiene enforces THUMBGATE_MERGE_FREEZE on ready human and Dependabot PRs while allowing drafts and allowlisted PRs', () => {
  const readyOther = { number: 6999, title: 'feat: unrelated', isDraft: false, files: ['scripts/x.js'] };
  const readyRelease = { number: 6893, title: 'release 1.105.0', isDraft: false, files: ['package.json'] };
  const draftOther = { number: 6916, title: 'ops hardening', isDraft: true, files: ['scripts/y.js'] };
  const readyDependabot = { number: 6754, title: 'bump actions', isDraft: false, author: { login: 'dependabot[bot]' }, files: ['.github/workflows/ci.yml'] };

  const blocked = evaluatePrHygiene({ currentPr: readyOther, openPrs: [readyOther], mergeFreeze: '6893' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.mergeFreeze.active, true);
  assert.equal(blocked.mergeFreeze.allowed, false);
  assert.match(blocked.errors[0], /THUMBGATE_MERGE_FREEZE=6893/);

  const depBlocked = evaluatePrHygiene({ currentPr: readyDependabot, openPrs: [readyDependabot], mergeFreeze: '6893' });
  assert.equal(depBlocked.ok, false);
  assert.equal(depBlocked.skipped, false);
  assert.match(depBlocked.errors[0], /#6754/);

  const allowedRelease = evaluatePrHygiene({ currentPr: readyRelease, openPrs: [readyRelease], mergeFreeze: '6893' });
  assert.equal(allowedRelease.ok, true);
  assert.equal(allowedRelease.mergeFreeze.allowed, true);

  const allowedDraft = evaluatePrHygiene({ currentPr: draftOther, openPrs: [draftOther], mergeFreeze: 'all' });
  assert.equal(allowedDraft.ok, true);
  assert.ok(allowedDraft.warnings.some((w) => /merge freeze is active/i.test(w)));

  const md = renderSummaryMarkdown(blocked, 6999);
  assert.match(md, /Merge freeze.*ACTIVE.*BLOCKED/);
});

test('evaluateMergeGroupFreeze parses gh-readonly-queue refs and blocks non-allowlisted merge groups', () => {
  assert.equal(extractPrNumberFromMergeGroupRef('refs/heads/gh-readonly-queue/main/pr-6893-abc1234'), 6893);
  assert.equal(extractPrNumberFromMergeGroupRef('refs/heads/main'), null);

  assert.equal(evaluateMergeGroupFreeze({ mergeFreeze: '', headRef: 'refs/heads/gh-readonly-queue/main/pr-6999-abc' }).ok, true);
  assert.equal(evaluateMergeGroupFreeze({ mergeFreeze: '6893', headRef: 'refs/heads/gh-readonly-queue/main/pr-6893-abc' }).ok, true);
  const blocked = evaluateMergeGroupFreeze({ mergeFreeze: '6893', headRef: 'refs/heads/gh-readonly-queue/main/pr-6999-abc' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /PR #6999/);

  const unparseable = evaluateMergeGroupFreeze({ mergeFreeze: '6893', headRef: 'refs/heads/unknown-ref' });
  assert.equal(unparseable.ok, false);
});
