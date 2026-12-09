#!/usr/bin/env node
'use strict';

/**
 * design-drift.js — deterministic EGM drift report for docs/designs/*.md.
 *
 * Elephant-Goldfish: a design doc is the source of truth, so when the code it names
 * moves, a human must decide whether the doc or the code changes. This lists every
 * repo path a design doc cites in backticks that no longer exists. Report only: exit 0
 * unless --strict. Run weekly by .github/workflows/design-drift.yml.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DESIGNS = path.join(ROOT, 'docs', 'designs');
const PATH_RE = /`((?:scripts|src|config|public|tests|docs|hooks|adapters|evals|\.github|\.claude|bin)\/[A-Za-z0-9._\/-]+\.[A-Za-z0-9]+)`/g;

function findDrift(root = ROOT) {
  const dir = path.join(root, 'docs', 'designs');
  const report = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.md') && !n.endsWith('.review.md'))) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const missing = new Set();
    for (const m of text.matchAll(PATH_RE)) {
      if (/[*<>{}]/.test(m[1])) continue;
      if (!fs.existsSync(path.join(root, m[1]))) missing.add(m[1]);
    }
    if (missing.size) report.push({ doc: `docs/designs/${name}`, missing: [...missing].sort() });
  }
  return report;
}

if (require.main === module) {
  const report = findDrift();
  const total = report.reduce((n, r) => n + r.missing.length, 0);
  for (const r of report) console.log(`${r.doc}\n${r.missing.map((p) => `  missing: ${p}`).join('\n')}`);
  console.log(`design drift: ${report.length} doc(s), ${total} missing path(s)`);
  process.exit(process.argv.includes('--strict') && total ? 1 : 0);
}

module.exports = { findDrift };
