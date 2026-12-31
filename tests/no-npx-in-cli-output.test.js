'use strict';

// npm `thumbgate` is frozen, so a message that tells the person to run `npx thumbgate ...` sends them to a stale build.
// The installed command line, the hooks and the status line say `thumbgate ...`. Files that still carry the old wording are
// listed below with the reason; a new file, or a converted one, may not bring it back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const OLD = /npx thumbgate(?=[\s`'"\\)\]]|$)/;

// Still say `npx thumbgate`: gate files (changing their wording needs a design review, tracked separately), outreach and
// SEO copy, social post generators, the parser that reads the old spelling of an approve line, and the rules export that
// still recognizes files written with the old marker.
const STILL_OLD = new Set([
  'bin/obsidian-sync.sh', 'scripts/cloud-rules-export.js',
  'scripts/brand-standards-gate.js', 'scripts/cursor-shell-gate.js', 'scripts/freehand-hook-gate.js', 'scripts/gate-check-core.js',
  'scripts/gates-engine.js', 'scripts/pax-hook-gate.js', 'scripts/send-gate.js', 'scripts/wire-proof-gate.js',
  'scripts/build-embedding-retrieval-eval.js', 'scripts/hold-record.js', 'scripts/generate-cli-reference.js', 'scripts/docs-audit.js', 'scripts/seo-gsd.js', 'scripts/so-answer-cron.js',
  'scripts/codex-marketplace-revenue-pack.js', 'scripts/okara-money-promo-automation.js', 'scripts/oss-pr-opportunity-scout.js',
  'scripts/stripe-bootstrap-saas-catalog.js', 'scripts/social-quality-gate.js', 'scripts/social-reply-monitor.js',
]);

function sources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'social-analytics' && entry.name !== 'content-engine') out.push(...sources(rel));
    } else if (/\.(?:js|sh)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

test('shipped sources do not tell the person to run `npx thumbgate`', () => {
  const offenders = [...sources('bin'), ...sources('scripts')]
    .filter((file) => !STILL_OLD.has(file))
    .filter((file) => OLD.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(offenders, [], `say \`thumbgate ...\` in: ${offenders.join(', ')}`);
});

test('the command line prints no `npx thumbgate` in help, stats or doctor', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-no-npx-'));
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_PROJECT_DIR: home, THUMBGATE_DOCTOR_NO_PRECISION: '1' };
  for (const key of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR']) delete env[key];
  for (const args of [['--help'], ['stats'], ['doctor'], ['status']]) {
    const result = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), ...args], { cwd: home, env, encoding: 'utf8', timeout: 60000 });
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, OLD, `thumbgate ${args.join(' ')} still prints npx thumbgate`);
  }
});
