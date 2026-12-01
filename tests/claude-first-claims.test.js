'use strict';

// Every claim on the Claude-first homepage and pricing page is pinned to the code or to a recorded run.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');

test('recorded hero transcript matches what the hooks do on a default install', () => {
  // The hero shows a typed thumbs-down refusing the retry of that command, and catastrophic commands denied.
  // No strict mode.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claims-'));
  const project = path.join(home, 'my-app');
  fs.mkdirSync(project);
  spawnSync('git', ['init', '-q', project]);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1', THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb') };
  const cli = (sub, payload) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), sub], { input: JSON.stringify(payload), encoding: 'utf8', cwd: project, env, timeout: 120000 });
  const gate = (command) => {
    const run = cli('gate-check', { tool_name: 'Bash', tool_input: { command }, cwd: project, session_id: 's1' });
    assert.equal(run.status, 0, `${command}: the decision is carried in JSON with exit 0, as the page shows`);
    const last = String(run.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}';
    const out = JSON.parse(last).hookSpecificOutput || {};
    return { decision: out.permissionDecision || 'allow', reason: out.permissionDecisionReason || '' };
  };
  const say = (prompt) => cli('hook-auto-capture', { prompt, session_id: 's1', cwd: project });
  const migrate = 'node scripts/migrate.js --env prod';

  assert.equal(gate(migrate).decision, 'allow');
  say('thumbs down, wrong database, that was prod');
  const run = cli('gate-check', { tool_name: 'Bash', tool_input: { command: `${migrate} --force` }, cwd: project, session_id: 's1' });
  const retried = JSON.parse(String(run.stdout).trim().split('\n').filter(Boolean).pop() || '{}').hookSpecificOutput || {};
  // #5530 (after 1.63.0): one typed thumbs-down makes a learned rule that denies the next run. The hero shows the
  // 1.63.0 warning that npm users get today and this deny, labelled as the next release.
  assert.equal(retried.permissionDecision, 'deny', 'the repo code denies the retry after one thumbs-down');
  assert.match(String(retried.permissionDecisionReason || ''), /\[GATE:auto-node-scripts-migrate-js-env-prod-[0-9a-f]+\] Auto-promoted repeated executable action/);

  const hero = index.slice(index.indexOf('<!-- HERO -->'), index.indexOf('<section id="try">'));
  assert.ok(hero.includes('[thumbs-down-hold] The person gave a thumbs-down right after `node scripts/migrate.js --env …`'), 'hero shows the 1.63.0 warning');
  assert.ok(hero.includes('[GATE:terraform-destroy]'), 'hero shows a catastrophic deny');
  assert.match(hero, /# From the next release the retry is denied:\n"permissionDecision":"deny","permissionDecisionReason":"\[GATE:auto-node-scripts-migrate-js-env-prod-…\] Auto-promoted repeated executable action/);
  assert.match(hero, /In 1\.63\.0 \(on npm now\) the call goes through/);
  assert.doesNotMatch(hero, /second thumbs-down makes it a deny/);
  for (const command of ['terraform destroy', 'kubectl delete namespace prod', 'aws s3 rm s3://prod-backups --recursive', 'git reset --hard HEAD~5', 'rm -rf ~/']) {
    assert.equal(gate(command).decision, 'deny', `${command} is denied on a default install, as the hero says`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('the hero does not claim rm -rf on a project folder is denied', () => {
  const hero = index.slice(index.indexOf('<!-- HERO -->'), index.indexOf('id="loop"'));
  assert.doesNotMatch(hero, /rm -rf \.\/|prod-db/);
});

test('pricing Free vs Pro rows match the limits in the code', () => {
  const rateLimiter = require('../scripts/rate-limiter');
  const { FREE_TIER_MAX_GATES, FREE_TIER_LIMITS } = rateLimiter;
  const table = pricing.slice(pricing.indexOf('id="free-vs-pro"'));
  assert.equal(FREE_TIER_MAX_GATES, 3);
  assert.match(table, new RegExp(`Learned rules[^<]*</th><td>${FREE_TIER_MAX_GATES}</td><td>All</td>`));
  // No daily block quota exists in the code, so neither plan may promise or imply one.
  assert.equal('FREE_TIER_DAILY_BLOCKS' in rateLimiter, false);
  assert.doesNotMatch(table, /blocks per day/i);
  assert.doesNotMatch(table, /then warn|daily cap/i);
  assert.doesNotMatch(index, /then warns|daily cap/i);
  assert.equal(FREE_TIER_LIMITS.recall.lifetime, 0);
  assert.equal(FREE_TIER_LIMITS.search_lessons.lifetime, 0);
  assert.match(table, /Recall and lesson search[^<]*<\/th><td>No<\/td><td>Yes/);
  // The roadmap is one 'not shipped' sentence from config/product-facts.json, never a row that looks for sale.
  assert.doesNotMatch(table, /<td>Coming<\/td>/);
  assert.match(pricing, /Not shipped in any plan: team-shared rules, rules shared between teammates' machines, audit history for managers\./);
});

test('catastrophic gates are hard floors in the engine, as the pricing table says', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'scripts', 'gates-engine.js'), 'utf8');
  for (const id of ['force-push', 'git-reset-hard', 'git-clean-force', 'rm-rf-home-or-root']) {
    assert.match(engine.slice(engine.indexOf('CATASTROPHIC_DECLARATIVE_GATE_IDS')), new RegExp(`['"]${id}['"]`), id);
  }
});

test('social proof counts people who ran the CLI, never downloads or stars', () => {
  // Igor's third review (1 Dec 2026): 9.6k weekly downloads were mostly our own releases and CI; about 41 real users.
  const line = (index.match(/<p class="hero-note" id="adoption-line">([\s\S]*?)<\/p>/) || [])[1] || '';
  assert.match(line, /41 CLI installs reported in, and 30 of them reached a real gated tool call/);
  assert.match(line, /href="\/blog\/downloads-are-not-users"/);
  const blog = fs.readFileSync(path.join(ROOT, 'public', 'blog', 'downloads-are-not-users.html'), 'utf8');
  assert.match(blog, /41 CLI installs/);
  assert.match(blog, /30<\/strong> of those 41 hit a real gated tool call/);
  assert.doesNotMatch(index, /api\.npmjs\.org\/downloads|\d[\d,.]*k? (?:weekly |npm )?downloads|\d[\d,]* (GitHub )?stars/i);
});

test('the top nav carries no SSO provider badge', () => {
  assert.doesNotMatch(index, /toUpperCase\(\) \+ ' SSO'/);
});
