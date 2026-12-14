'use strict';

// One-off patch helper for .github/workflows/pally-cli-review-patch.yml.
// Runs from the repo root on branch fix/restore-cli and does three things:
//   1. adds a `rollback` help entry to bin/cli.js,
//   2. adds the `rollback` case to the bin/cli.js command switch (guarded),
//   3. wires tests/session-review-phase1.test.js into the `test` script in package.json.
// Every edit is anchored on exact text and fails loudly when the anchor is not
// unique, so a silent no-op or a double insertion is impossible. package.json is
// indented with four spaces and bin/cli.js with two; both anchors were checked
// against main (379c6612) before this ran.

const fs = require('node:fs');

function replaceOnce(text, from, to, label) {
  const parts = text.split(from);
  if (parts.length !== 2) {
    throw new Error(`${label}: expected exactly one match, found ${parts.length - 1}`);
  }
  return parts.join(to);
}

// --- bin/cli.js -------------------------------------------------------------

const CLI = 'bin/cli.js';
let cli = fs.readFileSync(CLI, 'utf8');
const cliLinesBefore = cli.split('\n').length;

// The help map entry sits directly above the existing `review` entry.
const HELP_ANCHOR = "\n  review: 'Usage: npx thumbgate review";
const HELP_ENTRY =
  "  rollback: 'Usage: npx thumbgate rollback <proposal-id> [--json]\\n\\nUndo a journaled session-review change by proposal id. Phase 1 only proposes, " +
  'so a pending proposal answers that there is nothing to undo; an applied change is restored from its journaled backup, and a backup whose bytes do not ' +
  "match the journaled sha256 is refused (scripts/session-review.js).',";
cli = replaceOnce(cli, HELP_ANCHOR, `\n${HELP_ENTRY}${HELP_ANCHOR}`, 'review help entry');

// The switch case goes straight after the review / session-review cases.
const CASE_ANCHOR = [
  "  case 'review':",
  "  case 'session-review':",
  "    require(path.join(PKG_ROOT, 'scripts', 'session-review')).reviewCmd(process.argv.slice(3));",
  '    break;',
  '',
].join('\n');
const ROLLBACK_CASE = [
  "  case 'rollback': {",
  '    // Undo a journaled session-review change by proposal id (scripts/session-review.js).',
  '    let sessionReview = null;',
  "    try { sessionReview = require(path.join(PKG_ROOT, 'scripts', 'session-review')); } catch (_) { sessionReview = null; }",
  "    if (!sessionReview || typeof sessionReview.rollbackCmd !== 'function') {",
  "      console.error('Usage: npx thumbgate rollback <proposal-id> [--json]');",
  "      console.error('rollback is unavailable in this build: scripts/session-review.js exports no rollback command.');",
  '      process.exit(1);',
  '    }',
  '    process.exit(sessionReview.rollbackCmd(process.argv.slice(3)));',
  '  }',
  '',
].join('\n');
cli = replaceOnce(cli, CASE_ANCHOR, CASE_ANCHOR + ROLLBACK_CASE, 'rollback case');

fs.writeFileSync(CLI, cli);
console.log(`bin/cli.js: ${cliLinesBefore} -> ${cli.split('\n').length} lines`);

// --- package.json (four-space indent) ---------------------------------------

const PKG = 'package.json';
let pkg = fs.readFileSync(PKG, 'utf8');
const scriptsBefore = Object.keys(JSON.parse(pkg).scripts).length;

pkg = replaceOnce(
  pkg,
  '\n    "test": "',
  '\n    "test:session-review": "node --test tests/session-review-phase1.test.js",\n    "test": "',
  'test script entry',
);
pkg = replaceOnce(
  pkg,
  'npm run test:openai-ads"',
  'npm run test:openai-ads && npm run test:session-review"',
  'test script tail',
);
fs.writeFileSync(PKG, pkg);

const parsed = JSON.parse(pkg);
const scriptsAfter = Object.keys(parsed.scripts).length;
if (scriptsAfter !== scriptsBefore + 1) {
  throw new Error(`package.json: script count ${scriptsBefore} -> ${scriptsAfter}, expected one more`);
}
if (parsed.scripts['test:session-review'] !== 'node --test tests/session-review-phase1.test.js') {
  throw new Error('package.json: test:session-review was not written');
}
if (!String(parsed.scripts.test).endsWith('&& npm run test:session-review')) {
  throw new Error('package.json: the test chain does not end with test:session-review');
}
console.log(`package.json: ${scriptsBefore} -> ${scriptsAfter} scripts; the test chain now ends with test:session-review`);

// --- changeset --------------------------------------------------------------

const CHANGESET = '.changeset/pally-cli-rollback.md';
fs.writeFileSync(
  CHANGESET,
  ['---', '"thumbgate": patch', '---', '', 'Restore the full bin/cli.js and wire thumbgate review, session-review and rollback.', ''].join('\n'),
);
console.log(`wrote ${CHANGESET}`);
