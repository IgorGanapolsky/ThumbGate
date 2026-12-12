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
  // The hero shows a typed thumbs-down putting a warning before execution on the retry of that command
  // (4 Dec 2026 field report: one thumbs-down warns by default; THUMBGATE_THUMBS_DOWN_BLOCKS=1 makes it a deny),
  // and catastrophic commands denied. No strict mode.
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
  assert.equal(say('thumbs down, wrong database, that was prod').status, 0);
  const run = cli('gate-check', { tool_name: 'Bash', tool_input: { command: `${migrate} --force` }, cwd: project, session_id: 's1' });
  const retried = JSON.parse(String(run.stdout).trim().split('\n').filter(Boolean).pop() || '{}').hookSpecificOutput || {};
  // One typed thumbs-down makes a learned rule that warns on the next run before execution.
  assert.notEqual(retried.permissionDecision, 'deny', 'one thumbs-down warns by default');
  assert.match(String(retried.additionalContext || ''), /\[GATE:auto-node-scripts-migrate-js-env-prod-[0-9a-f]+\] WARNING: Auto-promoted repeated executable action/);

  // A fresh session (new session id) still gets the warning. The person's own words are NOT shown yet (checked 11 Dec 2026),
  // so no page may say the warning carries "your reason" until that ships.
  const fresh = cli('gate-check', { tool_name: 'Bash', tool_input: { command: `${migrate} --force` }, cwd: project, session_id: 's2-new-session' });
  assert.equal(fresh.status, 0, fresh.stderr);
  const freshOut = JSON.parse(String(fresh.stdout).trim().split('\n').filter(Boolean).pop() || '{}').hookSpecificOutput || {};
  assert.match(String(freshOut.additionalContext || ''), /WARNING: Auto-promoted repeated executable action/, 'a new session still gets the warning');
  assert.notEqual(freshOut.permissionDecision, 'deny', 'the new session still warns by default');
  const control = cli('gate-check', { tool_name: 'Bash', tool_input: { command: 'node scripts/show-help.js' }, cwd: project, session_id: 's2-new-session' });
  assert.equal(control.status, 0, control.stderr);
  assert.doesNotMatch(control.stdout, /GATE:auto-node-scripts-migrate/);
  for (const [name, text] of [['index', index], ['pricing', pricing]]) {
    assert.doesNotMatch(text, /(warning|flagged)[^<.\n]{0,40}(with|shown|carries) your (own )?reason|shown your reason/i, `${name} does not claim the warning shows the user's words`);
  }

  const hero = index.slice(index.indexOf('<!-- HERO -->'), index.indexOf('<section id="offers">'));
  assert.ok(hero.includes('[GATE:terraform-destroy]'), 'hero shows a catastrophic deny');
  assert.match(hero, /# 2 · A matching retry in a new session warns before execution\.\n\$ [^\n]*\n"additionalContext":"\[GATE:auto-node-scripts-migrate-js-env-prod-…\] WARNING: Auto-promoted repeated executable action/);
  assert.match(hero, /THUMBGATE_THUMBS_DOWN_BLOCKS=1 turns that warning into a deny/);
  assert.doesNotMatch(hero, /1\.63\.0|From the next release the retry/);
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
  assert.match(pricing, /Not shipped in any plan: saml single sign-on\./);
  assert.match(pricing, /Team is \$24 per user per month with a 14-day free trial, bought self-serve/);
});

test('catastrophic gates are hard floors in the engine, as the pricing table says', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'scripts', 'gates-engine.js'), 'utf8');
  for (const id of ['force-push', 'git-reset-hard', 'git-clean-force', 'rm-rf-home-or-root']) {
    assert.match(engine.slice(engine.indexOf('CATASTROPHIC_DECLARATIVE_GATE_IDS')), new RegExp(`['"]${id}['"]`), id);
  }
});

test('social proof counts people who ran the CLI, never downloads or stars', () => {
  // Igor's third review (1 Dec 2026): 9.6k weekly downloads were mostly our own releases and CI; about 41 real users.
  // 2026-12-02: the homepage no longer quotes install counts (41 installs read as "nobody uses it"); the blog keeps them.
  assert.doesNotMatch(index, /id="adoption-line"|41 CLI installs/);
  const blog = fs.readFileSync(path.join(ROOT, 'public', 'blog', 'downloads-are-not-users.html'), 'utf8');
  assert.match(blog, /41 CLI installs/);
  assert.match(blog, /30<\/strong> of those 41 hit a real gated tool call/);
  assert.doesNotMatch(index, /api\.npmjs\.org\/downloads|\d[\d,.]*k? (?:weekly |npm )?downloads|\d[\d,]* (GitHub )?stars/i);
});

test('the top nav carries no SSO provider badge', () => {
  assert.doesNotMatch(index, /toUpperCase\(\) \+ ' SSO'/);
});
