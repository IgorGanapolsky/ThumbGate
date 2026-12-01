#!/usr/bin/env node
'use strict';

/**
 * Design-review gate: a non-trivial change to gate logic, release or billing
 * must link a design doc that passed Elephant-Goldfish review with GO.
 *
 * Policy: config/design-review-policy.json. Workflow: .github/workflows/design-review.yml.
 * How to produce a passing doc: .claude/skills/design-review/SKILL.md.
 *
 *   node scripts/design-review-gate.js check --base <sha> --head <sha> [--policy <file>] [--root <dir>]
 *        PR body from $PR_BODY. Without $PR_BODY
 *        the commit messages in base..head are read instead (direct pushes to main).
 *   node scripts/design-review-gate.js hash <doc>         print the doc hash reviewers record
 *   node scripts/design-review-gate.js stamp <doc> --author-run <id>
 *        check the three review reports and write the GO verdict block into the doc
 *   node scripts/design-review-gate.js verify <doc>       check a stamped doc on its own
 *
 * Node builtins only: the workflow copies this file out of the base branch and runs it alone.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DEFAULT_POLICY = path.join(__dirname, '..', 'config', 'design-review-policy.json');
const POLICY_PATH = 'config/design-review-policy.json';
const MARKER = '<!-- design-review\n';

/**
 * The stamp is the LAST `<!-- design-review` block, and only whitespace may
 * follow its `-->`. A doc that quotes the stamp format earlier (in a code
 * fence) is still hashed in full. Returns { body, block } or null.
 */
function splitStamp(text) {
  const t = normalize(text);
  const at = t.lastIndexOf(`\n${MARKER}`);
  const start = at >= 0 ? at + 1 : (t.startsWith(MARKER) ? 0 : -1);
  if (start < 0) return null;
  const rest = t.slice(start + MARKER.length);
  const m = rest.match(/^([\s\S]*?)\n-->[ \t]*\n?\s*$/);
  if (!m || m[1].includes('-->')) return null;
  return { body: t.slice(0, start), block: m[1] };
}
const LINK_RE = /^\s*Design-Doc:\s*`?([^\s`]+)`?\s*$/gim;
const HEX64 = /^[0-9a-f]{64}$/;

function loadPolicy(file = DEFAULT_POLICY) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function matchesAny(file, globs = []) {
  return globs.some((glob) => globToRegExp(glob).test(file));
}

/** Which policy areas a path falls in (empty when excluded or outside every area). */
function areasFor(file, policy) {
  const always = (policy.alwaysProtect && policy.alwaysProtect.paths) || [];
  if (matchesAny(file, always)) return ['gate-logic'];
  if (matchesAny(file, policy.excludePaths || [])) return [];
  return Object.entries(policy.areas || {})
    .filter(([, globs]) => matchesAny(file, globs))
    .map(([area]) => area);
}

function normalize(text) {
  return String(text || '').replace(/\r\n?/g, '\n');
}

/** The doc without its verdict block, newline-normalized: what reviewers read and the hash covers. */
function stripVerdictBlock(text) {
  const split = splitStamp(text);
  const body = split ? split.body : normalize(text);
  return `${body.replace(/\s+$/, '')}\n`;
}

function docHash(text) {
  return crypto.createHash('sha256').update(stripVerdictBlock(text)).digest('hex');
}

function parseKeyLines(body) {
  const fields = {};
  const reviews = {};
  const reportHashes = {};
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const rh = line.match(/^report_sha256\s+([\w-]+):\s*([0-9a-f]{64})$/);
    if (rh) {
      reportHashes[rh[1]] = rh[2];
      continue;
    }
    const review = line.match(/^review\s+([\w-]+):\s*(\S+)$/);
    if (review) {
      reviews[review[1]] = review[2];
      continue;
    }
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return { fields, reviews, reportHashes };
}

function parseVerdictBlock(text) {
  const split = splitStamp(text);
  if (!split) return null;
  return parseKeyLines(split.block);
}

/** A review report starts with a front-matter block of key: value lines. */
function parseReport(text) {
  const match = normalize(text).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return null;
  return { fields: parseKeyLines(match[1]).fields, body: match[2] };
}

function headings(text) {
  return normalize(text)
    .split('\n')
    .map((line) => line.match(/^#{2,3}\s+(.+?)\s*#*\s*$/))
    .filter(Boolean)
    .map((m) => m[1].toLowerCase());
}

function slugFor(docPath) {
  return path.basename(docPath).replace(/\.md$/i, '');
}

function defaultReportPath(docPath, reviewId, policy) {
  return path.posix.join(policy.reviewRoot || 'docs/designs/reviews/', slugFor(docPath), `${reviewId}.md`);
}

/**
 * Check one design doc and its review reports. `read(relPath)` returns file
 * text or null. Returns { problems: [], hash, verdict }.
 */
function verifyDoc(docPath, { read, policy, protectedFiles = [], revisionHashes = null, extraCommits = [] }) {
  const problems = [];
  const text = read(docPath);
  if (text == null) return { problems: [`Design doc \`${docPath}\` does not exist in this commit.`], hash: null, verdict: null };
  const docRoot = policy.docRoot || 'docs/designs/';
  if (!docPath.startsWith(docRoot) || docPath.split('/').includes('..')) problems.push(`Design doc \`${docPath}\` must live under \`${docRoot}\`.`);

  const heads = headings(text);
  for (const section of policy.requiredSections || []) {
    if (!heads.some((h) => section.headings.some((word) => h.includes(word)))) {
      problems.push(`Design doc is missing a "${section.id}" section (a ## heading containing one of: ${section.headings.join(', ')}).`);
    }
  }

  const hash = docHash(text);
  const block = parseVerdictBlock(text);
  if (!block) {
    problems.push('Design doc has no `<!-- design-review ... -->` verdict block. Run the Goldfish reviews, then `node scripts/design-review-gate.js stamp <doc> --author-run <id>`.');
    return { problems, hash, verdict: null };
  }
  const { fields, reviews, reportHashes } = block;
  const verdict = String(fields.verdict || '').toUpperCase();
  if (verdict !== 'GO') problems.push(`Design review verdict is \`${fields.verdict || 'missing'}\`, not GO.`);
  if (fields.doc_sha256 !== hash) {
    problems.push(`Design doc changed after it was stamped (stamped ${String(fields.doc_sha256 || 'none').slice(0, 12)}, now ${hash.slice(0, 12)}). Re-run the readiness review on the new text and stamp again.`);
  }
  if (policy.upstream && policy.upstream.commit && fields.egm_commit !== policy.upstream.commit && !extraCommits.includes(fields.egm_commit)) {
    problems.push(`Stamp names EGM ${String(fields.egm_commit || 'none').slice(0, 12)}, not the pinned ${policy.upstream.commit.slice(0, 12)}.`);
  }
  const authorRun = String(fields.author_run || '').trim();
  if (!authorRun) problems.push('Verdict block has no `author_run` (the Elephant session that wrote the doc).');

  const strip = stripVerdictBlock(text);
  for (const file of protectedFiles) {
    if (!docCovers(strip, file)) problems.push(`Design doc does not mention \`${file}\`, which this change edits. List every changed file in the Files section.`);
  }

  const runs = new Set();
  for (const required of policy.requiredReviews || []) {
    const reportPath = reviews[required.id];
    if (!reportPath) {
      problems.push(`Verdict block lists no \`${required.id}\` review.`);
      continue;
    }
    const reportText = read(reportPath);
    if (reportText == null) {
      problems.push(`${required.id} review report \`${reportPath}\` does not exist.`);
      continue;
    }
    const report = parseReport(reportText);
    if (!report) {
      problems.push(`${required.id} review report \`${reportPath}\` has no front matter.`);
      continue;
    }
    const f = report.fields;
    const label = `${required.id} review (\`${reportPath}\`)`;
    const reportHash = crypto.createHash('sha256').update(normalize(reportText)).digest('hex');
    if (reportHashes[required.id] !== reportHash) problems.push(`${label} changed after the stamp (stamp has ${String(reportHashes[required.id] || 'no hash').slice(0, 12)}). Stamp again.`);
    if (f.review !== required.id) problems.push(`${label} says review: ${f.review || 'missing'}.`);
    if (f.reviewer !== required.agent) problems.push(`${label} was run by ${f.reviewer || 'nobody'}, not ${required.agent}.`);
    if (f.doc !== docPath) problems.push(`${label} reviewed ${f.doc || 'no doc'}, not ${docPath}.`);
    if (String(f.verdict || '').toUpperCase() !== 'GO') problems.push(`${label} verdict is ${f.verdict || 'missing'}, not GO.`);
    if (f.blockers == null || !/^\d+$/.test(String(f.blockers))) problems.push(`${label} does not record its blocker count.`);
    else if (Number(f.blockers) !== 0) problems.push(`${label} has ${f.blockers} open blocker(s).`);
    if (!HEX64.test(String(f.doc_sha256 || ''))) problems.push(`${label} does not record the doc_sha256 it read.`);
    else if (required.finalDoc && f.doc_sha256 !== hash) problems.push(`${label} read an older revision of the doc (${f.doc_sha256.slice(0, 12)}); it must read the final text (${hash.slice(0, 12)}).`);
    else if (!required.finalDoc && f.doc_sha256 !== hash && revisionHashes && !revisionHashes.has(f.doc_sha256)) {
      problems.push(`${label} records doc_sha256 ${f.doc_sha256.slice(0, 12)}, which matches no committed revision of the doc. Commit the text a reviewer reads before the review.`);
    }
    const run = String(f.reviewer_run || '').trim();
    if (!run) problems.push(`${label} has no reviewer_run id.`);
    else if (run === authorRun) problems.push(`${label} ran in the author's session. A same-session self-grade is not a Goldfish review.`);
    else if (runs.has(run)) problems.push(`${label} reuses reviewer_run ${run}. Each Goldfish starts fresh.`);
    else runs.add(run);
    if ((report.body || '').trim().length < (policy.minReportChars || 0)) problems.push(`${label} is too short to be a review.`);
  }
  return { problems, hash, verdict };
}

/** A doc covers a file only when it names the exact path. Globs do not count: a broad glob would turn one doc into a standing pass. */
function docCovers(text, file) {
  // Whole path token only: `scripts/billing.js` does not cover `scripts/billing.json` or `x/scripts/billing.js`.
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w./-])${escaped}($|[^\\w/-]|\\.(?![\\w]))`).test(text);
}

/** When a change touches the vendored EGM copy, every file must match MANIFEST.sha256 and the manifest must match the pin. */
function verifyVendor(files, read, policy) {
  const up = policy.upstream || {};
  if (!up.path || !files.some((f) => f.path.startsWith(`${up.path}/`))) return [];
  const manifest = read(`${up.path}/MANIFEST.sha256`);
  if (manifest == null) return [`${up.path}/MANIFEST.sha256 is missing.`];
  const problems = [];
  const manifestHash = crypto.createHash('sha256').update(manifest).digest('hex');
  // An upstream update changes the pin in the same change; accept the head
  // policy's pin then (the policy is a zeroThreshold path, so it needs a design).
  let headPin = null;
  if (files.some((f) => f.path === POLICY_PATH)) {
    try { headPin = (JSON.parse(read(POLICY_PATH) || '{}').upstream || {}).manifestSha256 || null; } catch { headPin = null; }
  }
  if (up.manifestSha256 && manifestHash !== up.manifestSha256 && manifestHash !== headPin) {
    problems.push(`${up.path}/MANIFEST.sha256 does not match the hash pinned in the policy. Vendored EGM files are not edited here; update them from upstream with a reviewed design.`);
  }
  for (const line of manifest.trim().split('\n')) {
    const [hash, rel] = line.trim().split(/\s+/);
    if (!rel) continue;
    const text = read(path.posix.join(up.path, rel.replace(/^\.\//, '')));
    if (text == null || crypto.createHash('sha256').update(text).digest('hex') !== hash) problems.push(`Vendored file ${rel} differs from MANIFEST.sha256.`);
  }
  return problems;
}

function linkedDocs(body) {
  const docs = [];
  for (const m of String(body || '').matchAll(LINK_RE)) {
    const doc = m[1].replace(/^\.\//, '');
    if (!docs.includes(doc)) docs.push(doc);
  }
  return docs;
}

/**
 * Pure decision. files: [{ path, changed }] (changed = added + deleted lines).
 * Returns { required, ok, areas, protectedFiles, changedLines, docs, problems, notes }.
 */
function evaluate({ files = [], body = '', read, policy, revisions = null, readBase = () => null }) {
  const notes = [];
  const protectedFiles = [];
  const areas = new Set();
  let changedLines = 0;
  for (const file of files) {
    const hit = areasFor(file.path, policy);
    if (!hit.length) continue;
    hit.forEach((a) => areas.add(a));
    protectedFiles.push(file.path);
    changedLines += Number(file.changed) || 0;
  }
  const base = { areas: [...areas], protectedFiles, changedLines, docs: [], problems: [], notes };
  if (!protectedFiles.length) {
    notes.push('No gate-logic, release or billing file changed. Design review not required.');
    return { ...base, required: false, ok: true };
  }
  const zero = protectedFiles.filter((file) => matchesAny(file, (policy.zeroThreshold && policy.zeroThreshold.paths) || []));
  base.zeroThresholdFiles = zero;
  if (!zero.length && changedLines < (policy.minChangedLines || 0)) {
    notes.push(`${changedLines} changed line(s) in ${protectedFiles.length} protected file(s), under the ${policy.minChangedLines}-line threshold. Design review not required.`);
    return { ...base, required: false, ok: true };
  }
  const vendorProblems = verifyVendor(files, read, policy);
  if (vendorProblems.length) {
    base.problems.push(...vendorProblems);
    return { ...base, required: true, ok: false };
  }
  const docs = linkedDocs(body);
  base.docs = docs;
  if (!docs.length) {
    base.problems.push(`This change edits ${changedLines} lines of ${[...areas].join(', ')} code (${protectedFiles.join(', ')}). Add a line \`Design-Doc: docs/designs/<doc>.md\` to the PR body (or the commit message) pointing at a design doc with a GO Goldfish review. See .claude/skills/design-review/SKILL.md.`);
    return { ...base, required: true, ok: false };
  }
  // Every protected file must be covered by at least one linked doc that passes.
  // A linked doc counts only if this change adds or edits it, so an old GO doc
  // cannot be reused as a standing pass for later changes.
  const touched = new Set(files.map((f) => f.path));
  // An upstream EGM update moves the pin in this same change (a zeroThreshold
  // path), so a doc stamped against the new commit is accepted too.
  const extraCommits = [];
  if (touched.has(POLICY_PATH)) {
    try {
      const head = JSON.parse(read(POLICY_PATH) || '{}');
      if (head.upstream && head.upstream.commit) extraCommits.push(head.upstream.commit);
    } catch { /* unreadable head policy: base pin only */ }
  }
  const results = docs.map((doc) => {
    const r = { doc, ...verifyDoc(doc, { read, policy, protectedFiles: [], revisionHashes: revisions ? revisions(doc) : null, extraCommits }) };
    const before = readBase(doc);
    const reviewed = before != null && r.hash && docHash(before) === r.hash;
    if (!touched.has(doc) || reviewed) {
      r.problems.push('This change does not change the doc\'s reviewed text (a new stamp or whitespace does not count). A GO covers the change it was reviewed with; update the doc for this change, re-run readiness and stamp again.');
    }
    const block = parseVerdictBlock(read(doc) || '');
    for (const [id, reportPath] of Object.entries((block && block.reviews) || {})) {
      if (!touched.has(reportPath)) r.problems.push(`The ${id} report \`${reportPath}\` is not part of this change. Every Goldfish review runs again for a new change.`);
    }
    return r;
  });
  const passing = results.filter((r) => r.problems.length === 0);
  for (const r of results) {
    for (const p of r.problems) base.problems.push(`${r.doc}: ${p}`);
  }
  if (!passing.length) return { ...base, required: true, ok: false };
  const uncovered = protectedFiles.filter((file) => !passing.some((r) => docCovers(stripVerdictBlock(read(r.doc)), file)));
  if (uncovered.length) {
    base.problems.push(`No passing design doc mentions ${uncovered.map((f) => `\`${f}\``).join(', ')}. List every changed file in the Files section and re-review.`);
    return { ...base, required: true, ok: false };
  }
  // Problems in extra non-passing docs do not block once a passing doc covers everything.
  base.problems = [];
  notes.push(`Design review GO: ${passing.map((r) => r.doc).join(', ')}.`);
  return { ...base, required: true, ok: true };
}

/* ------------------------------ git + CLI ------------------------------ */

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function resolveBase(base, head, cwd) {
  if (base && !/^0+$/.test(base)) return base;
  try {
    return git(['rev-parse', `${head}~1`], cwd).trim();
  } catch {
    return null;
  }
}

function changedFiles(base, head, cwd) {
  if (!base) return [];
  const out = git(['diff', '--numstat', '--no-renames', `${base}...${head}`], cwd);
  return out.split('\n').filter(Boolean).map((line) => {
    const [add, del, ...rest] = line.split('\t');
    const n = (v) => (v === '-' ? 0 : Number(v) || 0);
    return { path: rest.join('\t'), changed: n(add) + n(del) };
  });
}

function readerAt(head, cwd) {
  return (rel) => {
    try {
      return git(['show', `${head}:${rel}`], cwd);
    } catch {
      return null;
    }
  };
}

/** (doc) => Set of doc hashes for every committed revision of the doc reachable from head. */
function revisionHashesAt(head, cwd, base = null) {
  return (doc) => {
    const hashes = new Set();
    try {
      const range = base ? `${base}..${head}` : head;
      const commits = git(['log', '--format=%H', range, '--', doc], cwd).split('\n').filter(Boolean);
      for (const sha of commits) {
        try {
          hashes.add(docHash(git(['show', `${sha}:${doc}`], cwd)));
        } catch {
          /* deleted in that commit */
        }
      }
    } catch {
      /* not a git checkout */
    }
    return hashes;
  };
}

function fsReader(root) {
  return (rel) => {
    const full = path.resolve(root, rel);
    if (!full.startsWith(path.resolve(root) + path.sep)) return null;
    try {
      return fs.readFileSync(full, 'utf8');
    } catch {
      return null;
    }
  };
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function report(result, { summaryFile } = {}) {
  const lines = [];
  lines.push(`## Design review gate: ${result.ok ? 'pass' : 'FAIL'}`);
  if (result.protectedFiles.length) lines.push(`Areas: ${result.areas.join(', ')}; ${result.changedLines} changed line(s) in ${result.protectedFiles.length} protected file(s).`);
  for (const note of result.notes) lines.push(`- ${note}`);
  for (const problem of result.problems) lines.push(`- ${problem}`);
  const text = lines.join('\n');
  console.log(text);
  for (const problem of result.problems) console.log(`::error title=Design review::${problem.replace(/\n/g, ' ')}`);
  if (summaryFile) {
    try {
      fs.appendFileSync(summaryFile, `${text}\n`);
    } catch {
      /* summary is best-effort */
    }
  }
}

function stamp(docPath, { root = process.cwd(), policy, authorRun, now = new Date(), revisions = revisionHashesAt('HEAD', root) }) {
  const read = fsReader(root);
  const text = read(docPath);
  if (text == null) throw new Error(`No such doc: ${docPath}`);
  const hash = docHash(text);
  const reviewLines = [];
  for (const r of policy.requiredReviews || []) {
    const reportPath = defaultReportPath(docPath, r.id, policy);
    const reportText = read(reportPath);
    reviewLines.push(`review ${r.id}: ${reportPath}`);
    if (reportText != null) reviewLines.push(`report_sha256 ${r.id}: ${crypto.createHash('sha256').update(normalize(reportText)).digest('hex')}`);
  }
  const block = [
    '<!-- design-review',
    'verdict: GO',
    `doc_sha256: ${hash}`,
    `author_run: ${authorRun}`,
    `stamped_at: ${now.toISOString().replace(/\.\d+Z$/, 'Z')}`,
    `egm_commit: ${policy.upstream && policy.upstream.commit ? policy.upstream.commit : 'unknown'}`,
    ...reviewLines,
    '-->',
  ].join('\n');
  const stamped = `${stripVerdictBlock(text)}\n${block}\n`;
  // Verify before writing: stamping never turns a failing review into GO.
  const check = verifyDoc(docPath, {
    read: (rel) => (rel === docPath ? stamped : read(rel)),
    policy,
    revisionHashes: revisions ? revisions(docPath) : null,
  });
  if (check.problems.length) return { ok: false, problems: check.problems, hash };
  fs.writeFileSync(path.resolve(root, docPath), stamped);
  return { ok: true, problems: [], hash };
}

function main(argv = process.argv.slice(2)) {
  const [cmd, ...args] = argv;
  const root = path.resolve(argValue(args, '--root') || process.cwd());
  const policy = loadPolicy(argValue(args, '--policy') || DEFAULT_POLICY);

  if (cmd === 'hash') {
    const doc = args[0];
    const text = fsReader(root)(doc);
    if (text == null) {
      console.error(`No such doc: ${doc}`);
      return 1;
    }
    console.log(docHash(text));
    return 0;
  }
  if (cmd === 'stamp') {
    const authorRun = argValue(args, '--author-run');
    if (!authorRun) {
      console.error('stamp needs --author-run <id of the session that wrote the doc>');
      return 1;
    }
    const result = stamp(args[0], { root, policy, authorRun });
    if (!result.ok) {
      console.error(`Not stamped. Fix these first:\n- ${result.problems.join('\n- ')}`);
      return 1;
    }
    console.log(`Stamped ${args[0]} GO (doc_sha256 ${result.hash}).`);
    return 0;
  }
  if (cmd === 'verify') {
    const result = verifyDoc(args[0], { read: fsReader(root), policy, revisionHashes: revisionHashesAt('HEAD', root)(args[0]) });
    if (result.problems.length) {
      console.error(`- ${result.problems.join('\n- ')}`);
      return 1;
    }
    console.log(`${args[0]}: GO, doc_sha256 ${result.hash}`);
    return 0;
  }
  if (cmd === 'check') {
    const head = argValue(args, '--head') || 'HEAD';
    const base = resolveBase(argValue(args, '--base'), head, root);
    const files = changedFiles(base, head, root);
    let body = process.env.PR_BODY;
    if (body == null || argValue(args, '--commits') === 'true') {
      body = base ? git(['log', '--format=%B', `${base}..${head}`], root) : '';
      // A squash merge may drop the PR body, so on a push a design doc that the
      // same range adds or edits counts as linked too.
      const docRoot = policy.docRoot || 'docs/designs/';
      const reviewRoot = policy.reviewRoot || 'docs/designs/reviews/';
      for (const f of files) {
        if (f.path.startsWith(docRoot) && !f.path.startsWith(reviewRoot) && f.path.endsWith('.md')) body += `\nDesign-Doc: ${f.path}`;
      }
    }
    // On a PR the branch history holds every revision a reviewer read. After a
    // squash merge it does not, so pushes skip the earlier-revision check.
    let mergeBase = null;
    try {
      mergeBase = base ? git(['merge-base', base, head], root).trim() : null;
    } catch {
      mergeBase = base;
    }
    // Earlier revisions a reviewer read must be commits of THIS change.
    const revisions = process.env.PR_BODY != null ? revisionHashesAt(head, root, mergeBase) : null;
    const result = evaluate({ files, body, read: readerAt(head, root), readBase: mergeBase ? readerAt(mergeBase, root) : () => null, policy, revisions });
    report(result, { summaryFile: process.env.GITHUB_STEP_SUMMARY });
    return result.ok ? 0 : 1;
  }
  console.error('usage: design-review-gate.js check|hash|stamp|verify (see the header of this file)');
  return 2;
}

module.exports = {
  splitStamp,
  verifyVendor,
  areasFor,
  docCovers,
  docHash,
  evaluate,
  globToRegExp,
  linkedDocs,
  loadPolicy,
  parseReport,
  parseVerdictBlock,
  stamp,
  stripVerdictBlock,
  verifyDoc,
};

if (require.main === module) process.exitCode = main();
