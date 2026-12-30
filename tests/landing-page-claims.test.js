'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const PRICING_HTML = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
const PRO_HTML = fs.readFileSync(path.join(ROOT, 'public', 'pro.html'), 'utf8');

test('homepage offers configured self-serve Pro and the free CLI', () => {
  assert.match(HOME_HTML, /href="\/checkout\/pro"/);
  assert.match(HOME_HTML, /__PRO_PRICE_DOLLARS__/);
  assert.match(HOME_HTML, /__PRO_PRICE_LABEL__/);
  assert.match(HOME_HTML, /free CLI/i);
  assert.doesNotMatch(HOME_HTML, /Setup Sprint|\$499|diagnostic-pay/);
});

test('pricing offers configured self-serve Pro and the free CLI', () => {
  assert.match(PRICING_HTML, /href="\/checkout\/pro"/);
  assert.match(PRICING_HTML, /__PRO_PRICE_DOLLARS__/);
  assert.match(PRICING_HTML, /__PRO_PRICE_LABEL__/);
  assert.match(PRICING_HTML, /free local CLI/i);
  assert.doesNotMatch(PRICING_HTML, /Setup Sprint|\$499|diagnostic-pay|workflow-sprint-intake|\/go\/sprint/i);
  assert.doesNotMatch(PRICING_HTML, /\$1,500|\$3,000|\$10,000|\$15,000/);
});

test('free-tier limits shown on the site match the code', () => {
  const { FREE_TIER_LIMITS, FREE_TIER_MAX_GATES } = require('../scripts/rate-limiter');

  assert.equal(FREE_TIER_LIMITS.capture_feedback.daily, 2);
  // No total cap since 2026-12-01: the 3 active learned rules are the paywall.
  assert.equal(FREE_TIER_LIMITS.capture_feedback.lifetime, Infinity);
  assert.equal(FREE_TIER_MAX_GATES, 3);
  // The daily capture cap is disclosed, not hidden (honesty pass, 24 Nov 2026), and no page still claims a total cap.
  for (const html of [HOME_HTML, PRICING_HTML]) {
    assert.match(html, new RegExp(`${FREE_TIER_LIMITS.capture_feedback.daily}(?: thumbs)? a day`));
    assert.doesNotMatch(html, /\b10 in total\b|\(10 total\)/);
  }
  assert.match(HOME_HTML, new RegExp(`Free keeps your first ${FREE_TIER_MAX_GATES}`));
});

test('Pro detail stays code-backed and is linked from primary cash paths', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  assert.match(PRO_HTML, /Local dashboard<\/th><td[^>]*>Yes<\/td><td[^>]*>Yes/);
  assert.match(PRO_HTML, /DPO/i);
  assert.match(server, /'\/v1\/dpo\/export'/);
  assert.ok(pkg.files.includes('public/dashboard.html'));
  // Pro removed from public buying path
  // Pro removed from public buying path
});

test('pricing hides hosted team offers and states the availability boundary', () => {
  assert.match(PRICING_HTML, /Shared hosting, SSO, compliance packaging, and organization-wide rollout are not generally available/i);
  assert.doesNotMatch(PRICING_HTML, /Hosted team lesson sync|Hosted org dashboard/i);
  assert.doesNotMatch(PRICING_HTML, /\$49\s*(?:<[^>]+>\s*)*\/seat\/mo/i);
  assert.doesNotMatch(PRICING_HTML, /shared team DB/i);
});

test('homepage Pro promise excludes managed services while legacy checkout remains email gated', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');

  // Only Pro-gated features are sold as Pro: the local dashboard is free.
  assert.match(HOME_HTML, /Recall and lesson search/);
  assert.match(HOME_HTML, /Every learned rule stays active/);
  assert.doesNotMatch(HOME_HTML, /Pro adds recall, dashboard, adapters/);
  assert.doesNotMatch(HOME_HTML, /managed implementation|two business days/i);
  assert.doesNotMatch(HOME_HTML, /order is refunded/i);
  assert.match(server, /'diagnostic-pay':/);
  assert.match(server, /requiresPost: true/);
  assert.match(server, /requiresBuyerEmail: true/);
  assert.match(server, /SPRINT_DIAGNOSTIC_CHECKOUT_URL/);
});

test('public enforcement claims match the implemented default and strict boundaries', (t) => {
  const { spawnSync } = require('node:child_process');
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-claims-gate-'));
  t.after(() => fs.rmSync(feedbackDir, { recursive: true, force: true }));
  // Pin enforcement mode so an operator shell with THUMBGATE_STRICT_ENFORCEMENT=1
  // (common after never-spend hardening) cannot flip the default-mode assertion.
  const baseEnv = {
    ...process.env,
    HOME: feedbackDir,
    USERPROFILE: feedbackDir,
    THUMBGATE_STRICT_ENFORCEMENT: '',
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_STATE_DIR: feedbackDir,
    NODE_TEST_CONTEXT: 'true',
  };
  const runGate = (command, env = {}) => {
    const result = spawnSync('node', ['bin/cli.js', 'gate-check'], {
      cwd: ROOT,
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command },
        cwd: ROOT,
      }),
      env: { ...baseEnv, ...env },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const json = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    return json.hookSpecificOutput?.permissionDecision || 'allow';
  };

  assert.equal(runGate(`echo ghp_${'a'.repeat(36)}`), 'deny');
  // Catastrophic commands are hard-floor denies on a default install.
  for (const command of [
    'git push --force origin main',
    'git reset --hard HEAD~5',
    'git clean -fd',
    'rm -rf ~/',
    'rm -rf /',
    'psql -c "DROP TABLE users"',
  ]) {
    assert.equal(runGate(command), 'deny', command);
  }
  // Ordinary flagged actions still warn by default and deny in strict mode.
  // npm publish is irreversible: the security baseline asks the person (#6344).
  assert.equal(runGate('npm publish'), 'ask');
  assert.equal(runGate('npm publish', { THUMBGATE_STRICT_ENFORCEMENT: '1' }), 'deny');
  assert.match(HOME_HTML, /id="coverage"/);
  assert.match(HOME_HTML, /Sending a secret out[^<]*<code>curl -d @\.env<\/code><\/th><td>Denied<\/td>/);
  assert.match(HOME_HTML, /Other flagged actions[\s\S]*?<td>Warning<\/td><td>Denied<\/td>/);
  assert.match(HOME_HTML, /The same action, reworded[\s\S]*?not caught/);
  assert.match(PRICING_HTML, /Every default Denied check in the table<\/th><td>Yes<\/td><td>Yes<\/td>/);
});

test('founder 30-day proof page stays a founder audit, not a customer story', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'guides', 'founder-30-day-proof.html'), 'utf8');
  assert.match(html, /15 risky actions stopped/);
  assert.match(html, /Secret in a command · 9/);
  assert.match(html, /Force-push · 5/);
  assert.match(html, /Repeated mistake · 1/);
  assert.match(html, /not a customer/);
  assert.match(html, /git push --force origin main/);
  assert.doesNotMatch(html, /15,?000|our customer|Acme Corp|support@thumbgate\.ai|ghp_|sk-ant-/i);
  assert.doesNotMatch(html, /top 5|fourth category|fifth category/i);
});

test('homepage deploy-proof claim matches the shipped Stop hook', (t) => {
  const { spawnSync } = require('node:child_process');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-deploy-proof-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, THUMBGATE_DEPLOY_PROOF_GATE: '', THUMBGATE_STRICT_ENFORCEMENT: '' };
  delete env.THUMBGATE_CLAIM_VERIFIERS_PATH;
  delete env.CLAUDE_RESPONSE;
  delete env.CLAUDE_TRANSCRIPT_PATH;
  const stop = (payload) => spawnSync('node', ['bin/cli.js', 'claim-stop-check'], {
    cwd: ROOT, input: JSON.stringify({ cwd, ...payload }), env, encoding: 'utf8',
  }).stdout.trim();

  // Since 4 Dec 2026 the gate reads actions: it fires only when this turn ran a deploy and no health read followed.
  const turn = (text, commands) => {
    const file = path.join(cwd, `turn-${Math.random().toString(36).slice(2)}.jsonl`);
    const content = [...commands.map((command) => ({ type: 'tool_use', name: 'Bash', input: { command } })), { type: 'text', text }];
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'ship it' }] } })}\n${JSON.stringify({ type: 'assistant', message: { content } })}\n`);
    return { transcript_path: file, last_assistant_message: text };
  };
  const blocked = JSON.parse(stop(turn('The login fix is deployed and live.', ['git push origin main'])));
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.gate, 'deploy-proof');
  // Blocks once: the stop_hook_active retry is always allowed.
  assert.equal(stop({ ...turn('The login fix is deployed and live.', ['git push origin main']), stop_hook_active: true }), '');
  assert.equal(stop(turn('Deployed. curl -s https://app.example.com/health returned {"status":"ok","buildSha":"a6d96f15"}', ['git push origin main'])), '');
  // The word alone, with no deploy this turn, never fires.
  assert.equal(stop(turn('Nothing was deployed this turn.', [])), '');

  assert.match(HOME_HTML, /id="proof-before-claim"/);
  assert.match(HOME_HTML, /blocks once so a reply can never loop/);
  assert.match(HOME_HTML, /with no health or status read after it \(Stop hook\)<\/th><td>Reply sent back once to add proof\./);
});
