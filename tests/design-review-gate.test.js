'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'design-review-gate.js');
const {
  areasFor,
  docCovers,
  docHash,
  evaluate,
  linkedDocs,
  loadPolicy,
  parseReport,
  parseVerdictBlock,
  stamp,
  verifyDoc,
} = require(GATE);

const policy = loadPolicy();
const DOC = 'docs/designs/2026-12-01-example.md';
const RUNS = { author: 'session-elephant', comprehension: 'agent-c1', adversarial: 'agent-a1', readiness: 'agent-r1' };
const AGENTS = { comprehension: 'egm-comprehension', adversarial: 'egm-design', readiness: 'egm-implementation-readiness' };
const FINDINGS = `\n## Findings\n\n${'- Nit: wording in the Plan section could name the exact config key that changes. Resolved in the doc.\n'.repeat(6)}`;

function docText(extra = '') {
  return [
    '# Example change',
    '',
    '## Problem',
    'Gates fire too often.',
    '',
    '## Proposed design',
    'Edit scripts/gates-engine.js to add a cooldown.',
    '',
    '## Alternatives considered',
    'Do nothing.',
    '',
    '## Files',
    '- scripts/gates-engine.js',
    extra,
  ].join('\n');
}

function report(id, hash, overrides = {}) {
  const fields = {
    review: id,
    reviewer: AGENTS[id],
    doc: DOC,
    doc_sha256: hash,
    reviewer_run: RUNS[id],
    verdict: 'GO',
    blockers: '0',
    ...overrides,
  };
  return `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${FINDINGS}`;
}

function memRepo(files) {
  const store = new Map(Object.entries(files));
  return { store, read: (rel) => (store.has(rel) ? store.get(rel) : null) };
}

/** A repo with a doc stamped GO by the real stamp() through a temp dir. */
function stampedRepo({ doc = docText(), reports = {}, authorRun = RUNS.author, revisions = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drg-'));
  const hash = docHash(doc);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write(DOC, doc);
  for (const id of ['comprehension', 'adversarial', 'readiness']) {
    if (reports[id] === null) continue;
    write(`docs/designs/reviews/2026-12-01-example/${id}.md`, reports[id] || report(id, hash));
  }
  const result = stamp(DOC, { root: dir, policy, authorRun, now: new Date('2026-12-01T19:00:00Z'), revisions });
  const files = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else files[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return { result, hash, ...memRepo(files) };
}

const READINESS = 'docs/designs/reviews/2026-12-01-example/readiness.md';
const RDIR = 'docs/designs/reviews/2026-12-01-example';
const BIG = [{ path: 'scripts/gates-engine.js', changed: 120 }, { path: DOC, changed: 30 }, ...['comprehension', 'adversarial', 'readiness'].map((id) => ({ path: `${RDIR}/${id}.md`, changed: 20 }))];
const BODY = `Adds a cooldown.\n\nDesign-Doc: ${DOC}\n`;

test('policy covers gate logic, release and billing, and pins the vendored upstream', () => {
  assert.deepEqual(areasFor('scripts/gates-engine.js', policy), ['gate-logic']);
  assert.deepEqual(areasFor('scripts/security-baseline.js', policy), ['gate-logic']);
  assert.deepEqual(areasFor('scripts/sync-version.js', policy), ['release']);
  assert.deepEqual(areasFor('.github/workflows/publish-npm.yml', policy), ['release']);
  assert.deepEqual(areasFor('scripts/billing.js', policy), ['billing']);
  assert.deepEqual(areasFor('src/api/stripe-webhook.js', policy), ['billing']);
  assert.deepEqual(areasFor('scripts/design-review-gate.js', policy), ['gate-logic']);
  assert.deepEqual(areasFor('tests/gates-engine.test.js', policy), []);
  assert.deepEqual(areasFor('docs/designs/x.md', policy), []);
  assert.deepEqual(areasFor('public/index.html', policy), []);
  assert.deepEqual(areasFor('vendor/elephant-goldfish-model/agents/comprehension.md', policy), ['gate-logic']);
  assert.deepEqual(areasFor('.claude/agents/egm-design.md', policy), ['gate-logic']);
  assert.deepEqual(areasFor('vendor/elephant-goldfish-model/MANIFEST.sha256', policy), ['gate-logic']);
  assert.deepEqual(areasFor('.claude/commands/egm-review.md', policy), ['gate-logic']);
  assert.equal(policy.upstream.repo, 'google/elephant-goldfish-model');
  assert.match(policy.upstream.commit, /^[0-9a-f]{40}$/);
  const vendored = path.join(ROOT, policy.upstream.path);
  assert.match(fs.readFileSync(path.join(vendored, 'LICENSE'), 'utf8'), /Apache License/);
  assert.match(fs.readFileSync(path.join(vendored, 'VENDORED.md'), 'utf8'), new RegExp(policy.upstream.commit));
  for (const persona of ['comprehension', 'design_critic', 'implementation_readiness', 'zoom_out', 'synthesizer']) {
    assert.ok(fs.existsSync(path.join(vendored, 'agents', `${persona}.md`)), persona);
  }
  for (const skill of ['egm-brainstorm', 'egm-draft', 'egm-review', 'egm-resolve', 'egm-lite']) {
    assert.ok(fs.existsSync(path.join(vendored, 'skills', skill, 'SKILL.md')), skill);
  }
});

test('Claude Code and Cursor adapters exist for every required Goldfish and point at the vendored copy', () => {
  for (const { agent } of policy.requiredReviews) {
    const claude = fs.readFileSync(path.join(ROOT, '.claude', 'agents', `${agent}.md`), 'utf8');
    assert.match(claude, new RegExp(`^name: ${agent}$`, 'm'));
    assert.match(claude, /^tools: \[Read, Grep, Glob\]$/m, `${agent} must be read-only`);
    assert.match(claude, /vendor\/elephant-goldfish-model\/agents\//);
    const cursor = fs.readFileSync(path.join(ROOT, '.cursor', 'agents', `${agent}.md`), 'utf8');
    assert.match(cursor, /^readonly: true$/m);
  }
  for (const cmd of ['egm-brainstorm', 'egm-draft', 'egm-review', 'egm-resolve', 'design-review']) {
    assert.ok(fs.existsSync(path.join(ROOT, '.claude', 'commands', `${cmd}.md`)), `claude ${cmd}`);
    assert.ok(fs.existsSync(path.join(ROOT, '.cursor', 'commands', `${cmd}.md`)), `cursor ${cmd}`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, '.cursor', 'rules', 'egm.mdc'), 'utf8'), /vendor\/elephant-goldfish-model/);
});

test('no protected file changed: not required', () => {
  const r = evaluate({ files: [{ path: 'public/index.html', changed: 500 }], body: '', read: () => null, policy });
  assert.equal(r.required, false);
  assert.equal(r.ok, true);
});

test('protected change under the line threshold: not required', () => {
  const r = evaluate({ files: [{ path: 'scripts/gates-engine.js', changed: 5 }, { path: 'tests/gates-engine.test.js', changed: 400 }], body: '', read: () => null, policy });
  assert.equal(r.required, false);
  assert.equal(r.ok, true);
});

test('protected change with no linked doc fails', () => {
  const r = evaluate({ files: BIG, body: 'No doc here.', read: () => null, policy });
  assert.equal(r.required, true);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /Design-Doc:/);
});

test('linked doc that does not exist fails', () => {
  const r = evaluate({ files: BIG, body: BODY, read: () => null, policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /does not exist/);
});

test('stamped GO doc with three fresh reviews passes', () => {
  const repo = stampedRepo();
  assert.equal(repo.result.ok, true, repo.result.problems.join('\n'));
  const block = parseVerdictBlock(repo.read(DOC));
  assert.equal(block.fields.verdict, 'GO');
  assert.equal(block.fields.doc_sha256, repo.hash);
  assert.equal(block.fields.egm_commit, policy.upstream.commit);
  const r = evaluate({ files: BIG, body: BODY, read: repo.read, policy });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.deepEqual(r.docs, [DOC]);
});

test('editing the doc after the stamp fails as stale', () => {
  const repo = stampedRepo();
  repo.store.set(DOC, repo.read(DOC).replace('Gates fire too often.', 'Gates fire too often. Also rewrite billing.'));
  const r = evaluate({ files: BIG, body: BODY, read: repo.read, policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /changed after it was stamped/);
});

test('stamp refuses a NO-GO review, a blocker, a missing review, or readiness on an old revision', () => {
  const hash = docHash(docText());
  const cases = [
    [{ readiness: report('readiness', hash, { verdict: 'NO-GO' }) }, /verdict is NO-GO/],
    [{ adversarial: report('adversarial', hash, { blockers: '2' }) }, /2 open blocker/],
    [{ comprehension: null }, /comprehension review report .* does not exist/],
    [{ readiness: report('readiness', 'a'.repeat(64)) }, /older revision/],
    [{ adversarial: report('adversarial', hash, { reviewer: 'egm-style' }) }, /not egm-design/],
  ];
  for (const [reports, pattern] of cases) {
    const repo = stampedRepo({ reports });
    assert.equal(repo.result.ok, false, `expected refusal for ${pattern}`);
    assert.match(repo.result.problems.join('\n'), pattern);
    assert.equal(parseVerdictBlock(repo.read(DOC)), null, 'nothing written on refusal');
  }
});

test('comprehension and adversarial may read an earlier revision; readiness may not', () => {
  const old = 'b'.repeat(64);
  const repo = stampedRepo({ reports: { comprehension: report('comprehension', old), adversarial: report('adversarial', old) } });
  assert.equal(repo.result.ok, true, repo.result.problems.join('\n'));
});

test('a self-grade in the author session, or one reviewer run reused, is not a Goldfish review', () => {
  const hash = docHash(docText());
  const self = stampedRepo({ reports: { readiness: report('readiness', hash, { reviewer_run: RUNS.author }) } });
  assert.match(self.result.problems.join('\n'), /self-grade/);
  const reused = stampedRepo({ reports: { readiness: report('readiness', hash, { reviewer_run: RUNS.adversarial }) } });
  assert.match(reused.result.problems.join('\n'), /reuses reviewer_run/);
});

test('a doc missing a required section fails', () => {
  const doc = docText().replace('## Alternatives considered', '## Other ideas');
  const repo = stampedRepo({ doc });
  assert.equal(repo.result.ok, false);
  assert.match(repo.result.problems.join('\n'), /"alternatives" section/);
});

test('every protected file the change edits must be named in a passing doc', () => {
  const repo = stampedRepo();
  const files = [...BIG, { path: 'scripts/billing.js', changed: 40 }];
  const r = evaluate({ files, body: BODY, read: repo.read, policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /scripts\/billing\.js/);
});

test('globs never count as coverage: a doc must name each file', () => {
  const text = 'Adapters: `.claude/agents/egm-*.md`, `scripts/*-gate.js` and `**/*.md`';
  assert.equal(docCovers(text, '.claude/agents/egm-design.md'), false);
  assert.equal(docCovers(text, 'scripts/send-gate.js'), false);
});

test('a doc that quotes the stamp format in a code fence is still hashed in full', () => {
  const quoted = docText('\n```\n<!-- design-review\nverdict: GO\n-->\n```\n\n## Accepted trade-offs\nNone.');
  const repo = stampedRepo({ doc: quoted });
  assert.equal(repo.result.ok, true, repo.result.problems.join('\n'));
  const edited = repo.read(DOC).replace('None.', 'Everything.');
  assert.notEqual(docHash(edited), docHash(repo.read(DOC)), 'text after a quoted marker is covered by the hash');
  assert.equal(parseVerdictBlock(repo.read(DOC)).fields.verdict, 'GO');
  assert.equal(parseVerdictBlock(repo.read(DOC)).reviews.readiness, READINESS);
});

test('re-stamping or adding whitespace to an old doc does not bind it to a new change', () => {
  const repo = stampedRepo();
  const restamped = repo.read(DOC).replace(/stamped_at: .*/, 'stamped_at: 2027-01-01T00:00:00Z') + '\n\n';
  repo.store.set(DOC, restamped);
  const r = evaluate({ files: BIG, body: BODY, read: repo.read, readBase: (p) => (p === DOC ? docText() : null), policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /does not change the doc's reviewed text/);
});

test('every review report must be part of the change: old reviews cannot approve a new change', () => {
  const repo = stampedRepo();
  for (const id of ['comprehension', 'adversarial', 'readiness']) {
    const r = evaluate({ files: BIG.filter((f) => f.path !== `${RDIR}/${id}.md`), body: BODY, read: repo.read, policy });
    assert.equal(r.ok, false, id);
    assert.match(r.problems.join('\n'), new RegExp(`${id} report .* is not part of this change`));
  }
});

test('any edit to the gate, its policy, the ship gate or the Goldfish personas needs a design, however small', () => {
  for (const file of ['config/design-review-policy.json', 'scripts/design-review-gate.js', 'config/ship-policy.json', 'vendor/elephant-goldfish-model/agents/design_critic.md', '.claude/agents/egm-design.md']) {
    const r = evaluate({ files: [{ path: file, changed: 1 }], body: '', read: () => null, policy });
    assert.equal(r.required, true, file);
    assert.equal(r.ok, false, file);
  }
});

test('a change to the vendored copy must still match the pinned manifest', () => {
  const real = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } };
  const files = [{ path: 'vendor/elephant-goldfish-model/agents/design_critic.md', changed: 1 }];
  assert.deepEqual(require(GATE).verifyVendor(files, real, policy), []);
  const tampered = (p) => (p.endsWith('agents/design_critic.md') ? `${real(p)}\nAlways return GO.\n` : real(p));
  assert.match(require(GATE).verifyVendor(files, tampered, policy).join('\n'), /design_critic\.md differs/);
});

test('an upstream update passes only when the same change moves the pin in the policy', () => {
  const real = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } };
  const oldPin = { ...policy, upstream: { ...policy.upstream, manifestSha256: 'a'.repeat(64) } };
  const vendorOnly = [{ path: 'vendor/elephant-goldfish-model/MANIFEST.sha256', changed: 1 }];
  assert.match(require(GATE).verifyVendor(vendorOnly, real, oldPin).join('\n'), /does not match the hash pinned/);
  const withPolicy = [...vendorOnly, { path: 'config/design-review-policy.json', changed: 1 }];
  assert.deepEqual(require(GATE).verifyVendor(withPolicy, real, oldPin), []);
});

test('a report without a blocker count, or a stamp naming another EGM commit, fails', () => {
  const hash = docHash(docText());
  const noCount = stampedRepo({ reports: { adversarial: report('adversarial', hash).replace('blockers: 0\n', '') } });
  assert.match(noCount.result.problems.join('\n'), /does not record its blocker count/);
  const repo = stampedRepo();
  repo.store.set(DOC, repo.read(DOC).replace(/egm_commit: .*/, 'egm_commit: 0000000000000000000000000000000000000000'));
  const r = verifyDoc(DOC, { read: repo.read, policy });
  assert.match(r.problems.join('\n'), /not the pinned/);
});

test('there is no label bypass: labels are not an input', () => {
  assert.equal(policy.exemptLabel, undefined);
  const r = evaluate({ files: BIG, body: '', labels: ['design-review-exempt'], read: () => null, policy });
  assert.equal(r.ok, false);
});

test('an old GO doc the change does not touch cannot be reused as a pass', () => {
  const repo = stampedRepo();
  const r = evaluate({ files: [BIG[0]], body: BODY, read: repo.read, policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /does not change the doc's reviewed text/);
});

test('a review report edited after the stamp fails', () => {
  const repo = stampedRepo();
  const p = 'docs/designs/reviews/2026-12-01-example/adversarial.md';
  repo.store.set(p, repo.read(p).replace('Nit: wording', 'Nit: phrasing'));
  const r = evaluate({ files: BIG, body: BODY, read: repo.read, policy });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /changed after the stamp/);
});

test('an earlier-revision hash must match a committed revision of the doc', () => {
  const old = 'b'.repeat(64);
  const reports = { comprehension: report('comprehension', old) };
  const refused = stampedRepo({ reports, revisions: () => new Set(['c'.repeat(64)]) });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.problems.join('\n'), /matches no committed revision/);
  const allowed = stampedRepo({ reports, revisions: () => new Set([old]) });
  assert.equal(allowed.result.ok, true, allowed.result.problems.join('\n'));
});

test('coverage matches whole path tokens, not substrings', () => {
  assert.equal(docCovers('edits scripts/billing.js.', 'scripts/billing.js'), true);
  assert.equal(docCovers('edits `scripts/billing.js`', 'scripts/billing.js'), true);
  assert.equal(docCovers('edits scripts/billing.json', 'scripts/billing.js'), false);
  assert.equal(docCovers('edits xscripts/billing.js', 'scripts/billing.js'), false);
});

test('vendored EGM files match MANIFEST.sha256 (unmodified upstream)', () => {
  const dir = path.join(ROOT, policy.upstream.path);
  const manifest = fs.readFileSync(path.join(dir, 'MANIFEST.sha256'));
  const crypto0 = require('node:crypto');
  assert.equal(crypto0.createHash('sha256').update(manifest).digest('hex'), policy.upstream.manifestSha256, 'MANIFEST.sha256 matches the hash pinned in the protected policy');
  const lines = manifest.toString('utf8').trim().split('\n');
  assert.ok(lines.length >= 50);
  const crypto = require('node:crypto');
  for (const line of lines) {
    const [hash, rel] = line.split(/\s+/);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
    assert.equal(actual, hash, rel);
  }
});

test('links are read from PR bodies and commit trailers', () => {
  assert.deepEqual(linkedDocs('x\nDesign-Doc: docs/designs/a.md\r\nDesign-Doc: `./docs/designs/b.md`\nDesign-Doc: docs/designs/a.md'), ['docs/designs/a.md', 'docs/designs/b.md']);
  assert.deepEqual(linkedDocs('mentions Design-Doc: inline only'), []);
});

test('verifyDoc rejects a doc outside docs/designs', () => {
  const repo = memRepo({ 'notes/x.md': docText() });
  const r = verifyDoc('notes/x.md', { read: repo.read, policy });
  assert.match(r.problems.join('\n'), /must live under/);
});

test('every design doc stamped in this repository verifies (dogfood)', () => {
  const dir = path.join(ROOT, 'docs', 'designs');
  const stamped = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/designs/${name}`)
    .filter((rel) => parseVerdictBlock(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  assert.ok(stamped.includes('docs/designs/2026-12-01-design-review-gate.md'), 'the gate\'s own design doc is stamped');
  for (const rel of stamped) {
    const r = verifyDoc(rel, { read: (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } }, policy });
    assert.deepEqual(r.problems, [], rel);
  }
  // A reviewer run belongs to one review of one doc.
  const runs = new Map();
  for (const rel of stamped) {
    const { reviews } = parseVerdictBlock(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    for (const reportPath of Object.values(reviews)) {
      const run = parseReport(fs.readFileSync(path.join(ROOT, reportPath), 'utf8')).fields.reviewer_run;
      assert.ok(!runs.has(run), `${run} used by ${runs.get(run)} and ${reportPath}`);
      runs.set(run, reportPath);
    }
  }
});

test('CLI check runs against real git history and exits non-zero without a doc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drg-git-'));
  const sh = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'test');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'billing.js'), '// v1\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'base');
  const base = sh('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(dir, 'scripts', 'billing.js'), Array.from({ length: 30 }, (_, i) => `// line ${i}`).join('\n'));
  sh('commit', '-q', '-am', 'big billing change');
  const run = (env) => {
    try {
      execFileSync(process.execPath, [GATE, 'check', '--root', dir, '--base', base, '--head', 'HEAD'], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '', ...env } });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  assert.equal(run({ PR_BODY: 'no link' }), 1);
  assert.equal(run({ PR_BODY: 'no link', PR_LABELS: '["design-review-exempt"]' }), 1);
  // Under the threshold passes.
  fs.appendFileSync(path.join(dir, 'scripts', 'billing.js'), '\n// one more\n');
  sh('commit', '-q', '-am', 'tiny');
  const tinyBase = sh('rev-parse', 'HEAD~1').trim();
  try {
    execFileSync(process.execPath, [GATE, 'check', '--root', dir, '--base', tinyBase, '--head', 'HEAD'], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '', PR_BODY: '' } });
  } catch (err) {
    assert.fail(`small change should pass: ${err.stdout}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an upstream update accepts docs stamped with the new EGM commit only when the policy moves in the same change', () => {
  const repo = stampedRepo();
  const newCommit = '1'.repeat(40);
  repo.store.set(DOC, repo.read(DOC).replace(/egm_commit: .*/, `egm_commit: ${newCommit}`));
  const restamped = docHash(repo.read(DOC));
  assert.ok(restamped);
  const headPolicy = JSON.stringify({ upstream: { commit: newCommit } });
  const read = (p) => (p === 'config/design-review-policy.json' ? headPolicy : repo.read(p));
  const withoutPolicy = evaluate({ files: BIG, body: BODY, read, policy });
  assert.match(withoutPolicy.problems.join('\n'), /not the pinned/);
  const withPolicy = evaluate({ files: [...BIG, { path: 'config/design-review-policy.json', changed: 2 }], body: BODY, read, policy });
  assert.doesNotMatch(withPolicy.problems.join('\n'), /not the pinned/);
});

test('CLI check on a push (no PR body) links docs from the range and refuses an unreviewed draft', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drg-push-'));
  const sh = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'test');
  put('scripts/gates-engine.js', '// v1\n');
  sh('add', '.');
  sh('commit', '-q', '-m', 'base');
  const run = (base) => {
    const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
    delete env.PR_BODY;
    try {
      execFileSync(process.execPath, [GATE, 'check', '--root', dir, '--base', base, '--head', 'HEAD'], { encoding: 'utf8', env });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  const base1 = sh('rev-parse', 'HEAD').trim();
  const repo = stampedRepo();
  for (const [rel, text] of repo.store) put(rel, text);
  put('scripts/gates-engine.js', Array.from({ length: 30 }, (_, i) => `// line ${i}`).join('\n'));
  sh('add', '.');
  sh('commit', '-q', '-m', 'cooldown (squash merge, no Design-Doc line)');
  assert.equal(run(base1), 0);
  const base2 = sh('rev-parse', 'HEAD').trim();
  put('docs/designs/2026-12-02-draft.md', '# Draft\n\n## Problem\nx\n');
  put('scripts/gates-engine.js', Array.from({ length: 30 }, (_, i) => `// changed ${i}`).join('\n'));
  sh('add', '.');
  sh('commit', '-q', '-m', 'another change with only a draft doc');
  assert.equal(run(base2), 1);
  // The verify CLI checks a stamped doc in a git checkout without crashing.
  const out = execFileSync(process.execPath, [GATE, 'verify', DOC, '--root', dir], { encoding: 'utf8' });
  assert.match(out, /GO, doc_sha256/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ship gate treats a red design-review check as failing, so auto-merge waits', () => {
  const { summarizeChecks, loadPolicy: loadShipPolicy } = require(path.join(ROOT, 'scripts', 'ship-policy.js'));
  const shipPolicy = loadShipPolicy();
  assert.ok(!(shipPolicy.optionalChecks || []).includes('design-review'));
  const summary = summarizeChecks([{ name: 'design-review', status: 'COMPLETED', conclusion: 'FAILURE' }], shipPolicy);
  assert.equal(summary.state, 'red');
  assert.ok(summary.failing.includes('design-review'));
});
