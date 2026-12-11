#!/usr/bin/env node
'use strict';

/**
 * Word-count ceilings for the three docs every agent and visitor reads first (AGENT-3848).
 * README.md is the landing page on GitHub; AGENTS.md and CLAUDE.md load into agent prompts on every call.
 * Detail goes to docs/ (the full README is docs/README-DETAILS.md), not back into these files.
 *
 * Words are counted the way `wc -w` does: runs of non-whitespace.
 * Usage: node scripts/doc-word-count.js [--json]   (exit 1 when any file is over its limit)
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LIMITS = Object.freeze({
  'README.md': 1500,
  'AGENTS.md': 3000,
  'CLAUDE.md': 1500,
});

function countWords(text) {
  const words = String(text || '').match(/\S+/g);
  return words ? words.length : 0;
}

function checkDocs({ root = ROOT, limits = LIMITS, read = (file) => fs.readFileSync(path.join(root, file), 'utf8') } = {}) {
  const results = Object.entries(limits).map(([file, limit]) => {
    const words = countWords(read(file));
    return { file, words, limit, ok: words <= limit };
  });
  return { ok: results.every((r) => r.ok), results };
}

if (require.main === module) {
  const report = checkDocs();
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const r of report.results) {
      process.stdout.write(`${r.ok ? 'ok  ' : 'OVER'} ${r.file}: ${r.words}/${r.limit} words\n`);
    }
    if (!report.ok) process.stdout.write('Move detail into docs/ (the full README is docs/README-DETAILS.md).\n');
  }
  process.exitCode = report.ok ? 0 : 1;
}

module.exports = { LIMITS, countWords, checkDocs };
