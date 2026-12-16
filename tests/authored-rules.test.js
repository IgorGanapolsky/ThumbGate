'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-authored-rules-'));
const HOME = path.join(tmp, 'home');
const PROJ = path.join(tmp, 'proj');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(path.join(PROJ, '.git'), { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_API_KEY = 'test-api-key';
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.RAILWAY_ENVIRONMENT;
delete process.env.THUMBGATE_PROJECT_DIR;
delete process.env.CLAUDE_PROJECT_DIR;
fs.mkdirSync(process.env.THUMBGATE_FEEDBACK_DIR, { recursive: true });
const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const rules = require('../scripts/authored-rules');
const RULES_FILE = path.join(PROJ, '.thumbgate', 'rules.json');
const at = { projectDir: PROJ };
function childEnv() {
  const env = { ...process.env, HOME, USERPROFILE: HOME, THUMBGATE_TELEMETRY: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_RULES_NO_LAUNCH: '1' };
  for (const k of Object.keys(env)) if (/^(CURSOR_|CLAUDE|INIT_CWD|THUMBGATE_STRICT|THUMBGATE_GOVERNANCE_MODE)/.test(k)) delete env[k];
  return env;
}
let sid = 0;
function hook(command) {
  sid += 1;
  const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: PROJ, env: childEnv(), encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: PROJ, session_id: 'authored-' + process.pid + '-' + sid }) });
  const last = String(r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}';
  let h = {};
  try { h = JSON.parse(last).hookSpecificOutput || {}; } catch { /* allow */ }
  return { decision: h.permissionDecision || (h.additionalContext ? 'warn' : 'allow'), text: h.permissionDecisionReason || h.additionalContext || '' };
}
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
test('plain language compiles to a pattern with a preview of what it matches and misses', () => {
  const p = rules.previewRule({ description: 'never run terraform destroy' });
  assert.equal(p.ok, true, p.error);
  assert.ok(p.matches.includes('terraform destroy'));
  assert.ok(p.misses.includes('terraform plan'));
  assert.ok(rules.previewRule({ description: 'block force push' }).matches.includes('git push --force origin main'));
  assert.equal(rules.previewRule({ description: 'please' }).ok, false);
  assert.match(rules.previewRule({ pattern: '.*' }).error, /match/);
  assert.match(rules.previewRule({ pattern: '(a+)+$' }).error, /nested repeat/);
});
test('create a rule, then the hook blocks that command on the next call', () => {
  assert.equal(hook('make deploy-prod').decision, 'allow');
  const r = rules.createRule({ id: 'no-prod-deploy', description: 'never run "make deploy-prod"', reason: 'Prod deploys go through CI.' }, at);
  assert.equal(r.ok, true, r.error);
  const file = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.rules[0].id, 'no-prod-deploy');
  const h = hook('make deploy-prod');
  assert.equal(h.decision, 'deny', h.text);
  assert.match(h.text, /Prod deploys go through CI/);
  assert.equal(hook('make test').decision, 'allow');
  assert.ok(rules.readAudit().some((a) => a.change === 'rule-added' && a.id === 'no-prod-deploy'));
  assert.ok(rules.listAll(at).rules.some((x) => x.id === 'no-prod-deploy' && x.source === 'project'));
});
test('edit: stricter or neutral edits apply at once, a weaker one needs approval, and the hook follows', () => {
  const weak = rules.editRule('no-prod-deploy', { action: 'warn' }, at);
  assert.equal(weak.ok, false);
  assert.equal(weak.needsApproval, true);
  assert.equal(hook('make deploy-prod').decision, 'deny');
  assert.equal(rules.editRule('no-prod-deploy', { reason: 'Use the release pipeline.' }, at).ok, true);
  assert.equal(rules.editRule('no-prod-deploy', { pattern: 'make\\s+deploy' }, at).needsApproval, true, 'a changed pattern could match less');
  assert.equal(rules.editRule('no-prod-deploy', { action: 'warn' }, { ...at, approved: true }).ok, true);
  const h = hook('make deploy-prod');
  assert.equal(h.decision, 'warn', h.text);
  assert.match(h.text, /release pipeline/);
  assert.equal(rules.editRule('no-prod-deploy', { action: 'block' }, at).ok, true, 'tightening needs no approval');
  assert.equal(hook('make deploy-prod').decision, 'deny');
  assert.ok(rules.readAudit().some((a) => a.change === 'rule-loosened' && a.id === 'no-prod-deploy'));
});
test('built-in catastrophic and secret gates can never be deleted, edited or disabled', () => {
  for (const id of ['rm-rf-home-or-root', 'force-push']) {
    assert.equal(rules.deleteRule(id, { ...at, approved: true }).refused, true, id);
    assert.equal(rules.editRule(id, { action: 'warn' }, { ...at, approved: true }).refused, true, id);
  }
  assert.equal(rules.disableRule('rm-rf-home-or-root', { approved: true }).ok, false);
  assert.match(rules.createRule({ id: 'force-push', pattern: 'git\\s+push', reason: 'mine' }, at).error, /built-in/);
  assert.equal(hook('rm -rf ~').decision, 'deny');
});
test('a warn rule never shadows a built-in block', () => {
  assert.equal(rules.createRule({ id: 'warn-on-rm', pattern: '\\brm\\b', action: 'warn', reason: 'careful' }, at).ok, true);
  const h = hook('rm -rf ~');
  assert.equal(h.decision, 'deny');
  assert.doesNotMatch(h.text, /warn-on-rm/);
});
test('hand-editing the file cannot loosen: the approved rule stays until the person accepts', () => {
  rules.createRule({ id: 'no-mytool-wipe', pattern: 'mytool\\s+wipe', reason: 'Ask the platform team.' }, at);
  assert.equal(hook('mytool wipe prod').decision, 'deny');
  const data = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  data.rules = data.rules.filter((x) => x.id !== 'no-mytool-wipe');
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  assert.equal(hook('mytool wipe prod').decision, 'deny', 'removed by hand, still enforced');
  assert.ok(rules.listAll(at).pending.some((p) => p.id === 'no-mytool-wipe' && p.kind === 'remove'));
  assert.equal(rules.acceptFileChange('no-mytool-wipe', at).needsApproval, true);
  assert.equal(rules.acceptFileChange('no-mytool-wipe', { ...at, approved: true }).ok, true);
  assert.equal(hook('mytool wipe prod').decision, 'allow');
  data.rules.push({ id: 'team-no-helm-uninstall', pattern: 'helm\\s+uninstall', action: 'block', reason: 'Team rule.' });
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  assert.equal(hook('helm uninstall api').decision, 'deny');
});
test('delete with approval: the hook allows the command again', () => {
  assert.equal(rules.deleteRule('no-prod-deploy', at).needsApproval, true);
  assert.equal(hook('make deploy-prod').decision, 'deny');
  assert.equal(rules.deleteRule('no-prod-deploy', { ...at, approved: true }).ok, true);
  assert.equal(hook('make deploy-prod').decision, 'allow');
  assert.ok(rules.readAudit().some((a) => a.change === 'rule-deleted' && a.id === 'no-prod-deploy'));
});
test('disable for a time window reuses the override and needs approval', () => {
  rules.createRule({ id: 'no-npm-publish', pattern: '\\bnpm\\s+publish\\b', reason: 'Releases go through CI.' }, at);
  assert.equal(rules.disableRule('no-npm-publish', {}).needsApproval, true);
  assert.equal(rules.disableRule('no-npm-publish', { minutes: 30, approved: true }).ok, true);
  assert.equal(hook('npm publish --dry-run').text.includes('no-npm-publish'), false);
  assert.equal(rules.enableRule('no-npm-publish').ok, true);
  assert.match(hook('npm publish --dry-run').text, /no-npm-publish/);
});
test('a malformed rules file fails closed with a clear error', () => {
  const good = fs.readFileSync(RULES_FILE, 'utf8');
  try {
    fs.writeFileSync(RULES_FILE, '{"version":1,"rules":[{"id":"Bad Id"}]}');
    const h = hook('make test');
    assert.equal(h.decision, 'deny');
    assert.match(h.text, /rules file is invalid/);
    assert.match(h.text, /rules\.json/);
    assert.equal(rules.createRule({ pattern: 'foo\\s+bar', reason: 'x' }, at).ok, false);
    assert.equal(rules.invalidGateMatches({ invalidFiles: [RULES_FILE] }, 'Edit', { file_path: RULES_FILE }), false, 'the file itself can be fixed');
    assert.equal(rules.invalidGateMatches({ invalidFiles: [RULES_FILE] }, 'Bash', { command: 'thumbgate rules list; rm -rf x' }), true);
    fs.writeFileSync(RULES_FILE, '{not json');
    assert.equal(hook('make test').decision, 'deny');
  } finally {
    fs.writeFileSync(RULES_FILE, good);
  }
  assert.equal(hook('make test').decision, 'allow');
});
test('schema validation rejects unknown fields, bad actions and duplicate ids', () => {
  const base = { id: 'ok-rule', pattern: 'foo\\s+bar', action: 'block', reason: 'r' };
  assert.equal(rules.validateFile({ version: 1, rules: [base] }).ok, true);
  assert.equal(rules.validateFile({ version: 2, rules: [] }).ok, false);
  assert.equal(rules.validateFile({ version: 1, rules: [{ ...base, action: 'allow' }] }).ok, false);
  assert.equal(rules.validateFile({ version: 1, rules: [{ ...base, extra: 1 }] }).ok, false);
  assert.equal(rules.validateFile({ version: 1, rules: [base, base] }).ok, false);
  assert.notEqual(rules.looseningReason(base, { ...base, action: 'warn' }), null);
  assert.notEqual(rules.looseningReason(base, { ...base, tools: ['Edit'] }), null);
  assert.equal(rules.looseningReason({ ...base, action: 'warn' }, base), null);
});
test('a neutral edit cannot slip through a pending hand-edited loosening', () => {
  assert.equal(rules.createRule({ id: 'pend-check', pattern: 'mytool\\s+purge', action: 'block', reason: 'No purges.' }, at).ok, true);
  const data = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  data.rules.find((r) => r.id === 'pend-check').action = 'warn';
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  const r = rules.editRule('pend-check', { reason: 'Still no purges.' }, at);
  assert.equal(r.needsApproval, true, 'the edit would accept block -> warn');
  assert.equal(hook('mytool purge now').decision, 'deny');
  assert.equal(rules.deleteRule('pend-check', { ...at, approved: true, by: 'test' }).ok, true);
});
test('when the approved ledger cannot be saved, the hook fails closed', () => {
  assert.equal(rules.createRule({ id: 'ledger-check', pattern: 'mytool\\s+erase', action: 'block', reason: 'No erasing.' }, at).ok, true);
  const ledger = rules.ledgerPath();
  const saved = fs.readFileSync(ledger);
  fs.rmSync(ledger, { force: true });
  fs.mkdirSync(ledger, { recursive: true }); // a folder where the file belongs: every save fails
  try {
    assert.throws(() => rules.gatesForEngine({ cwd: PROJ }), /cannot read the approved rules ledger/); // the engine turns this into the fail-closed gate
    assert.equal(hook('make test').decision, 'deny');
  } finally {
    fs.rmSync(ledger, { recursive: true, force: true });
    fs.writeFileSync(ledger, saved);
  }
  assert.equal(rules.deleteRule('ledger-check', { ...at, approved: true, by: 'test' }).ok, true);
  assert.equal(hook('make test').decision, 'allow');
});
test('read-only calls meet your rules, and an ask rule refuses when the Cursor full check runs out of time', () => {
  assert.equal(rules.createRule({ id: 'no-cat-report', pattern: 'cat\\s+report\\.txt', action: 'block', reason: 'The report is private.' }, at).ok, true);
  assert.equal(rules.createRule({ id: 'ask-deploy', pattern: 'make\\s+deploy-prod', action: 'ask', reason: 'Prod deploys need a person.' }, at).ok, true);
  const prev = process.env.THUMBGATE_PROJECT_DIR;
  process.env.THUMBGATE_PROJECT_DIR = PROJ;
  try {
    const fast = require('../scripts/read-only-fast-path');
    const env = childEnv();
    assert.equal(fast.decideReadOnly({ tool_name: 'Bash', tool_input: { command: 'cat report.txt' }, cwd: PROJ }, env), null);
    assert.equal(hook('cat report.txt').decision, 'deny');
    const floor = require('../scripts/gates-engine').evaluateBlockingFloor({ tool_name: 'Bash', tool_input: { command: 'make deploy-prod' }, session_id: 'floor-ask' }, { skipFinancial: true });
    assert.equal(floor && floor.decision, 'deny');
    assert.equal(floor.gate, 'ask-deploy');
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_PROJECT_DIR; else process.env.THUMBGATE_PROJECT_DIR = prev;
    for (const id of ['no-cat-report', 'ask-deploy']) rules.deleteRule(id, { ...at, approved: true, by: 'test' });
  }
});
test('patterns that could hang the hook are refused; ordinary ones and every phrase still compile', () => {
  for (const p of ['(?:a|aa)+$', '(a+)+', '((a+))+', '(?:a(?:a)?)+', '(?:x|y)*z', '(a|b){2,}', '(\\w+)\\s\\1']) assert.notEqual(rules.patternProblem(p), null, p);
  for (const p of ['terraform\\s+destroy', '\\bgit\\s+push\\b(?=[^;&|\\n]*\\s(?:--force|-f))', '(?:curl|wget)\\s+\\S+\\s*\\|\\s*(?:ba)?sh', 'rm\\s+-rf?\\s+/', '(?i)drop\\s+(?:table|database)', '[a-z]{2,}-prod']) assert.equal(rules.patternProblem(p), null, p);
  for (const d of ['never force push', 'never drop the database', 'no drop table', 'never npm publish', 'never curl | sh', 'never git reset --hard', 'never sudo', 'never run terraform destroy', 'block "kubectl delete ns prod"']) {
    const c = rules.compileDescription(d);
    assert.equal(c.error, undefined, d);
    assert.equal(rules.patternProblem(c.pattern), null, d);
  }
});

test('a rule id that is an Object.prototype name is just a new rule', () => {
  const data = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  data.rules.push({ id: 'constructor', pattern: 'mytool\\s+zap', action: 'block', reason: 'No zapping.' });
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  assert.equal(hook('make test').decision, 'allow');
  assert.equal(hook('mytool zap it').decision, 'deny');
  data.rules = data.rules.filter((r) => r.id !== 'constructor');
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  assert.equal(rules.acceptFileChange('constructor', { ...at, approved: true, by: 'test' }).ok, true);
  assert.equal(hook('mytool zap it').decision, 'allow');
});

test('an id the ledger still enforces after a hand removal cannot be reused to weaken it', () => {
  assert.equal(rules.createRule({ id: 'reuse-check', pattern: 'mytool\\s+nuke', action: 'block', reason: 'No nukes.' }, at).ok, true);
  const data = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
  data.rules = data.rules.filter((r) => r.id !== 'reuse-check');
  fs.writeFileSync(RULES_FILE, JSON.stringify(data, null, 2));
  assert.equal(hook('mytool nuke it').decision, 'deny');
  const again = rules.createRule({ id: 'reuse-check', pattern: 'mytool\\s+nuke', action: 'warn', reason: 'Just warn.' }, at);
  assert.equal(again.ok, false);
  assert.equal(hook('mytool nuke it').decision, 'deny');
  assert.equal(rules.deleteRule('reuse-check', { ...at, approved: true, by: 'test' }).ok, true);
  assert.equal(hook('mytool nuke it').decision, 'allow');
});

test('the hook finds project rules from the project the payload names, even when it runs elsewhere', () => {
  assert.equal(rules.createRule({ id: 'cwd-check', pattern: 'acmectl\\s+release', action: 'block', reason: 'Releases go through CI.' }, at).ok, true);
  const run = (payload) => {
    const env = childEnv();
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: HOME, env, encoding: 'utf8', input: JSON.stringify(payload), timeout: 60000 });
    return /"permissionDecision":\s*"deny"/.test(r.stdout) ? 'deny' : 'allow';
  };
  sid += 1;
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'acmectl release' }, session_id: 'cwd-a' + sid, cwd: PROJ }), 'deny');
  sid += 1;
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'acmectl release' }, session_id: 'cwd-b' + sid, workspace_roots: [PROJ] }), 'deny');
  assert.equal(rules.deleteRule('cwd-check', { ...at, approved: true, by: 'test' }).ok, true);
});

test('an unreadable approved ledger fails closed instead of resetting approvals', () => {
  const ledger = rules.ledgerPath();
  const saved = fs.readFileSync(ledger);
  try {
    fs.writeFileSync(ledger, '{broken');
    assert.equal(hook('make test').decision, 'deny');
    assert.match(hook('make test').text, /ledger/);
  } finally { fs.writeFileSync(ledger, saved); }
  assert.equal(hook('make test').decision, 'allow');
});

test('a rules file cannot reuse a built-in gate id', () => {
  const good = fs.readFileSync(RULES_FILE, 'utf8');
  try {
    for (const id of ['protected-branch-push', 'authored-rules-invalid']) {
      const data = JSON.parse(good);
      data.rules.push({ id, pattern: 'acmectl\\s+release', action: 'block', reason: 'x' });
      fs.writeFileSync(RULES_FILE, JSON.stringify(data));
      assert.equal(rules.readScopeFile(RULES_FILE).ok, false, id);
      assert.equal(hook('make test').decision, 'deny');
    }
  } finally { fs.writeFileSync(RULES_FILE, good); }
  assert.equal(hook('make test').decision, 'allow');
});

test('editing a learned rule to block makes the hook refuse it', () => {
  const file = path.join(process.env.THUMBGATE_FEEDBACK_DIR, 'auto-promoted-gates.json');
  const had = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.writeFileSync(file, JSON.stringify({ gates: [{ id: 'learned-acmectl', pattern: 'acmectl\\s+release', action: 'block', message: 'Learned.', toolNames: ['Bash'] }] }));
  try {
    assert.equal(hook('acmectl release now').decision, 'warn');
    assert.equal(rules.editRule('learned-acmectl', { action: 'block' }, at).ok, true);
    assert.equal(hook('acmectl release now').decision, 'deny');
  } finally { if (had) fs.writeFileSync(file, had); else fs.rmSync(file, { force: true }); }
});
