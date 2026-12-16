#!/usr/bin/env node
'use strict';
/**
 * Docs reference check: fails when a doc under docs/ names a command, npm script, script file,
 * relative link target or release that does not exist.
 *
 * Why: docs-drift-check.js guards a fixed list of known-stale phrases. It cannot see a doc that
 * invents `thumbgate foo`, `npm run bar` or `scripts/baz.js`. This check derives the truth from
 * the code (cli-schema.js, package.json scripts, the file tree) so new docs cannot drift unseen.
 *
 *   node scripts/docs-reference-check.js          # human report, exit 1 on findings
 *   node scripts/docs-reference-check.js --json   # machine-readable
 *
 * Historical records are skipped on purpose: they describe what was true then.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const SKIP_DIRS = new Set(['archive', 'audit', 'business', 'designs', 'drift', 'decisions', 'adr', 'receipts', 'evidence', 'reviews', 'research', 'papers', 'media', 'diagrams', 'social', 'launch', 'sales', 'udemy', 'pitch']);
const SKIP_FILES = new Set([
  // Dated incident and audit records.
  'PUBLISH-BLOCKER-2026-12-13.md', 'VERIFICATION_EVIDENCE.md', 'SECURITY-AUDIT-2026-12-15.md', 'funnel-2026-11-19.md', 'revenue-funnel-2026-11-18.md',
]);

// Names docs use as sample commands for a user's own project; they are not ThumbGate scripts.
const EXAMPLE_NPM_SCRIPTS = new Set(['deploy:staging', 'deploy:prod', 'destroy', 'x']);
const EXAMPLE_FILES = new Set(['scripts/migrate.js', 'scripts/build.sh']);
// A line carrying this marker names something on purpose (a user-made file, a planned file).
const IGNORE_MARKER = 'docs-ref-ignore';

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === DOCS && SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.name.endsWith('.md') && !SKIP_FILES.has(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function loadTruth() {
  const pkg = require(path.join(ROOT, 'package.json'));
  const { CLI_COMMANDS } = require(path.join(ROOT, 'scripts', 'cli-schema.js'));
  const commands = new Set(['help', 'version']);
  for (const c of CLI_COMMANDS) {
    commands.add(c.name);
    for (const a of c.aliases || []) commands.add(a);
  }
  // The CLI dispatches on `case 'name':` labels, so the truth is whatever the entrypoint handles.
  // THUMBGATE_DOCS_CHECK_CLI points at another copy (for example an unpacked release) when needed.
  const cliFile = process.env.THUMBGATE_DOCS_CHECK_CLI || path.join(ROOT, 'bin', 'cli.js');
  const cliSource = fs.readFileSync(cliFile, 'utf8');
  // Only the top-level `switch (COMMAND)` counts: nested switches (for example the `explore` sub-views
  // `firings` and `gates`) are not commands you can run as `thumbgate <name>`.
  const open = cliSource.match(/^([ \t]*)switch \(COMMAND\) \{$/m);
  if (!open) throw new Error('docs-reference-check: cannot find `switch (COMMAND) {` in the CLI entrypoint');
  const indent = `${open[1]}  `;
  const rest = cliSource.slice(open.index + open[0].length);
  const close = rest.search(new RegExp(`^${open[1]}\\}`, 'm'));
  const body = close === -1 ? rest : rest.slice(0, close);
  for (const line of body.split('\n')) {
    const m = line.startsWith(indent) && line.match(/^\s*case '([a-z][a-z0-9:-]*)':/);
    if (m && line.slice(indent.length).startsWith('case ')) commands.add(m[1]);
  }
  // Commands dispatched before the switch, for example `if (COMMAND === 'daemon' || COMMAND === 'serve-daemon')`.
  for (const m of cliSource.matchAll(/\bCOMMAND === '([a-z][a-z0-9:-]*)'/g)) commands.add(m[1]);
  return { version: pkg.version, npmScripts: new Set(Object.keys(pkg.scripts || {})), commands };
}

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function checkFile(file, truth) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  return checkText(rel, fs.readFileSync(file, 'utf8'), truth);
}

function checkText(rel, text, truth) {
  const findings = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.includes(IGNORE_MARKER)) return;
    const at = i + 1;
    const add = (kind, detail) => findings.push({ file: rel, line: at, kind, detail });

    for (const m of line.matchAll(/(?:^|[`$>]\s*|npx\s+(?:-y\s+)?)thumbgate(?:@[\w.-]+)?\s+([a-z][a-z0-9:-]*[a-z0-9])/g)) {
      if (!truth.commands.has(m[1])) add('unknown-command', `thumbgate ${m[1]}`);
    }

    for (const m of line.matchAll(/\bnpm run ([a-z][\w:.-]*)/g)) {
      if (!truth.npmScripts.has(m[1]) && !EXAMPLE_NPM_SCRIPTS.has(m[1])) add('unknown-npm-script', `npm run ${m[1]}`);
    }

    // The generated audit lists missing paths as evidence. Still check the rest of the row.
    const pathText = rel === 'docs/DOCS-AUDIT.md' && line.startsWith('| ')
      ? line.replace(/\b\d+ repo path\(s\) not found: [^;|]+/g, '')
      : line;
    for (const m of pathText.matchAll(/(?:^|[\s`(])((?:scripts|bin|src|config|adapters|plugins|public)\/[\w./-]+\.(?:js|json|sh|mjs|cjs|ts|md))\b/g)) {
      if (/[*<{]/.test(m[1])) continue;
      if (!EXAMPLE_FILES.has(m[1]) && !fs.existsSync(path.join(ROOT, m[1]))) add('missing-file', m[1]);
    }

    for (const m of line.matchAll(/\]\((?!https?:|mailto:|#)([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/(^|\/)proof(\/|$)/.test(m[1])) continue; // generated by npm run prove:*, not committed
      const target = path.resolve(ROOT, path.dirname(rel), decodeURIComponent(m[1]));
      if (!fs.existsSync(target)) add('broken-link', m[1]);
    }

    for (const m of line.matchAll(/\bthumbgate@(\d+\.\d+\.\d+)\b/g)) {
      if (cmpVersion(m[1], truth.version) > 0) add('future-version', `thumbgate@${m[1]} (current ${truth.version})`);
    }
  });
  return findings;
}

function run() {
  const truth = loadTruth();
  const findings = walk(DOCS).flatMap((f) => checkFile(f, truth));
  return findings;
}

if (require.main === module) {
  const findings = run();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(findings, null, 2));
  } else if (findings.length === 0) {
    console.log('Docs reference check: every command, script, file and link in docs/ exists.');
  } else {
    const byFile = new Map();
    for (const f of findings) {
      if (!byFile.has(f.file)) byFile.set(f.file, []);
      byFile.get(f.file).push(f);
    }
    for (const [file, list] of byFile) {
      console.log(file);
      for (const f of list) console.log(`  L${f.line} ${f.kind}: ${f.detail}`);
    }
    console.log(`\n${findings.length} broken reference(s) in ${byFile.size} file(s).`);
  }
  process.exit(findings.length ? 1 : 0);
}

module.exports = { run, loadTruth, checkFile, checkText, walk };
