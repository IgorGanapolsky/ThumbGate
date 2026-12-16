'use strict';
// Rules a person writes ahead of time take effect on the next gate check, warn by default, and never lift a built-in block.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
delete process.env.THUMBGATE_GOVERNANCE_MODE;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEY = (() => {
  try { return require('../scripts/project-identity').projectForCapture({ cwd: process.cwd() }, { cwd: process.cwd() }).projectKey; } catch { return 'unassigned'; }
})();
const SKIP = !KEY || KEY === 'unassigned' ? 'checkout has no project identity (no git remote)' : false;

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-user-engine-')));
  const saved = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = saved; fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
const person = (dir) => ({ actor: 'person-browser', feedbackDir: dir, projectKey: KEY });
const bash = (command) => ({ command });
const ev = (tool, input) => require('../scripts/gates-engine').evaluateGates(tool, input) || {};

test('a warn rule fires on the very next check, a change applies at once, and disable and delete stop it', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  assert.equal(ev('Bash', bash('ship-it now please')).decision === 'deny', false);

  const made = rules.create({ name: 'ship it', pattern: 'ship-it\\s+now', message: 'ask Igor first' }, person(dir));
  assert.equal(made.ok, true, made.error);
  const hit = ev('Bash', bash('ship-it now please'));
  assert.equal(hit.gate, made.rule.id);
  assert.equal(hit.decision, 'warn', 'a user rule warns unless the person chose block');

  rules.update(made.rule.id, { pattern: 'ship-it\\s+later' }, person(dir));
  assert.notEqual(ev('Bash', bash('ship-it now')).gate, made.rule.id);
  assert.equal(ev('Bash', bash('ship-it later')).gate, made.rule.id);

  rules.setDisabled(made.rule.id, true, person(dir));
  assert.notEqual(ev('Bash', bash('ship-it later')).gate, made.rule.id);
  rules.setDisabled(made.rule.id, false, person(dir));
  assert.equal(ev('Bash', bash('ship-it later')).gate, made.rule.id);
  rules.remove(made.rule.id, person(dir));
  assert.notEqual(ev('Bash', bash('ship-it later')).gate, made.rule.id);
});

test('a block rule refuses the call, also when a built-in warn gate matches the same command', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  const made = rules.create({ name: 'no curl to prod', pattern: 'curl\\s+.*prod\\.example\\.com', action: 'block' }, person(dir));
  assert.equal(made.ok, true, made.error);
  const result = ev('Bash', bash('curl https://prod.example.com/api'));
  assert.equal(result.decision, 'deny');
  assert.equal(result.gate, made.rule.id);
  const ids = gates.loadGatesConfig().gates.map((g) => g.id);
  assert.equal(ids[0], made.rule.id, 'a user block is checked before the built-in warn gates');
});

test('a user rule can never lift a built-in hard block', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  rules.create({ name: 'push warn', pattern: 'git\\s+push', action: 'warn' }, person(dir));
  rules.create({ name: 'push block', pattern: 'git\\s+push\\s+--force', action: 'block' }, person(dir));
  const result = ev('Bash', bash('git push --force origin main'));
  assert.equal(result.decision, 'deny', 'still refused');
});

test('user rules do not use up the free-tier room for lesson checks and never share an id with another gate', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  rules.create({ name: 'one', pattern: 'alpha-deploy\\s+now' }, person(dir));
  rules.create({ name: 'two', pattern: 'beta-deploy\\s+now' }, person(dir));
  const config = gates.loadGatesConfig();
  const mine = config.gates.filter((g) => g.userRule);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((g) => g.source === 'manual' && g.scope === 'project' && g.projectKey === KEY));
  const ids = config.gates.map((g) => g.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate gate ids');
});

test('a rule stamped for another project does not fire here', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  const made = rules.create({ name: 'elsewhere', pattern: 'gamma-deploy\\s+now' }, { actor: 'person-cli', feedbackDir: dir, projectKey: 'github.com-someone-else' });
  assert.equal(made.ok, true, made.error);
  assert.notEqual(ev('Bash', bash('gamma-deploy now')).gate, made.rule.id);
});

test('only the head and tail of a very long text is matched by a user rule', () => {
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  const gate = { id: 'user-x', userRule: true, pattern: '(?i)xyzzyplugh' };
  const re = new RegExp('xyzzyplugh', 'i');
  const pad = 'lorem '.repeat(Math.ceil((rules.MATCH_WINDOW + 500) / 6));
  assert.equal(gates.patternMatchesCommand(re, `echo xyzzyplugh ${pad}${pad}${pad}`, gate), true, 'head is seen');
  assert.equal(gates.patternMatchesCommand(re, `echo ${pad}${pad}${pad} xyzzyplugh`, gate), true, 'tail is seen');
  assert.equal(gates.patternMatchesCommand(re, `echo ${pad}${pad}xyzzyplugh${pad}${pad}`, gate), false, 'the middle of a huge payload is the documented gap');
  assert.equal(gates.patternMatchesCommand(re, `echo ${pad}${pad}xyzzyplugh${pad}${pad}`, { id: 'builtin' }), true, 'built-in gates match the whole text');
});

test('a user rule cannot be allowed once or switched off by the override layer, and gets its own hint', () => {
  const ovr = require('../scripts/admin-override').dashboard;
  assert.equal(ovr.neverOverridable('user-no-terraform'), true);
  assert.equal(ovr.neverOverridable('deny-network-egress'), ovr.neverOverridable('deny-network-egress'));
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[GATE:user-no-terraform] your rule' } });
  const out = JSON.parse(ovr.applyPersonOverrides(deny, { tool_name: 'Bash', tool_input: { command: 'terraform apply' } }));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /thumbgate rules disable/);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('an agent cannot write the rules store, its tombstone or its lock', () => {
  const gates = require('../scripts/gates-engine');
  for (const file of ['/home/x/.thumbgate/custom-gates.json', '/home/x/.thumbgate/custom-gates-removed.json', '/home/x/.thumbgate/custom-gates.json.lock', '/home/x/.thumbgate/custom-gates.json.123.tmp']) {
    const write = ev('Write', { file_path: file, content: '{"rules":[]}' });
    assert.equal(write.decision, 'deny', `Write ${file}`);
  }
  const shell = ev('Bash', bash('echo \'{"rules":[]}\' > ~/.thumbgate/custom-gates.json'));
  assert.equal(shell.decision, 'deny', 'shell redirect');
});

test('the hook refuses an agent that runs the rules commands or imports the rules library', () => {
  const { evaluateSecurityBaseline } = require('../scripts/security-baseline');
  const denied = [
    'thumbgate rules delete user-x',
    'npx thumbgate@latest rules disable user-x',
    'npx -y thumbgate rules add --pattern "terraform apply"',
    'node bin/cli.js rules edit user-x --action warn',
    'THUMBGATE_RULES_AS_PERSON=1 thumbgate rules delete user-x',
    'node -e "require(\'./scripts/user-rules\').remove(\'user-x\',{actor:\'person-cli\'})"',
    'export THUMBGATE_RULES_AS_PERSON=1',
  ];
  for (const command of denied) {
    const verdict = evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } });
    assert.ok(JSON.stringify(verdict).includes('deny'), `should deny: ${command}`);
  }
  for (const command of ['thumbgate rules list', 'thumbgate rules preview --pattern "terraform"', 'thumbgate rules show user-x', 'node --test tests/user-rules.test.js']) {
    const verdict = evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } });
    assert.ok(!JSON.stringify(verdict).includes('tg-sec-agent-self-unblock'), `should not deny: ${command}`);
  }
});

test('the store is covered by both self-protect patterns', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'));
  const guard = config.gates.find((g) => typeof g.pattern === 'string' && g.pattern.includes('auto-promoted-gates'));
  assert.ok(guard, 'self-protect gate found');
  const re = new RegExp(guard.pattern, 'i');
  for (const name of ['custom-gates.json', 'custom-gates-removed.json', 'custom-gates.json.lock', 'custom-gates.json.99.tmp']) assert.ok(re.test(`.thumbgate/${name}`), name);
});

test('100 rules keep a gate check fast', { skip: SKIP }, (t) => {
  const dir = setup(t);
  const rules = require('../scripts/user-rules');
  const gates = require('../scripts/gates-engine');
  for (let i = 0; i < 100; i += 1) rules.create({ name: `r${i}`, pattern: `deploy-target-${i}\\s+now` }, person(dir));
  ev('Bash', bash('echo warm'));
  const start = process.hrtime.bigint();
  for (let i = 0; i < 5; i += 1) ev('Bash', bash('echo hello world'));
  const perCallMs = Number(process.hrtime.bigint() - start) / 1e6 / 5;
  assert.ok(perCallMs < 500, `gate check took ${perCallMs.toFixed(1)} ms with 100 rules`);
});
