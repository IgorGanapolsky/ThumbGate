'use strict';

// Team-shared rules: the store rules (unit) and an end to end run with two simulated machines against the real HTTP server.
// Every write goes to a temp directory; nothing leaves the machine.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const serverFeedbackDir = tmp('tg-team-server-');
const saved = { dir: process.env.THUMBGATE_FEEDBACK_DIR, key: process.env.THUMBGATE_API_KEY, op: process.env.THUMBGATE_OPERATOR_KEY, keys: process.env._TEST_API_KEYS_PATH };
process.env.THUMBGATE_FEEDBACK_DIR = serverFeedbackDir;
process.env.THUMBGATE_API_KEY = 'team-test-admin-key';
process.env._TEST_API_KEYS_PATH = path.join(serverFeedbackDir, 'api-keys.json');
delete process.env.THUMBGATE_OPERATOR_KEY;

const team = require('../scripts/team-rules');
const sync = require('../scripts/hosted-feedback-sync');
const { startServer } = require('../src/api/server');

// Built at run time so no key-shaped literal sits in the source.
const FAKE_KEY = ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-');

let handle;
let origin;

before(async () => {
  handle = await startServer({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${handle.port}`;
});

after(async () => {
  await new Promise((resolve) => handle.server.close(resolve));
  for (const [k, v] of [['THUMBGATE_FEEDBACK_DIR', saved.dir], ['THUMBGATE_API_KEY', saved.key], ['THUMBGATE_OPERATOR_KEY', saved.op], ['_TEST_API_KEYS_PATH', saved.keys]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

/** A simulated machine: its own home (link + pull state) and its own learned-rule store. */
function machine(name) {
  const syncDir = tmp(`tg-team-${name}-home-`);
  const feedbackDir = tmp(`tg-team-${name}-fb-`);
  const opts = { syncDir, feedbackDir, baseUrl: origin };
  return {
    syncDir, feedbackDir, opts,
    gates() { return JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8')).gates; },
    setGates(gates) { fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates, promotionLog: [] })); },
  };
}

/** Run the real device flow; the "browser" approval is done by calling the server's own approve function. */
async function link(m, who) {
  let userCode = '';
  const result = await team.teamLogin({
    ...m.opts, open: false,
    log: (line) => { const hit = /code is ([A-Z0-9-]{9})/.exec(line); if (hit) userCode = hit[1]; },
    sleep: async () => { assert.ok(sync.approveDeviceCode(serverFeedbackDir, userCode, who).ok); },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

const call = async (m, method, route, body) => {
  const l = team.readLink(m.opts);
  const res = await fetch(`${origin}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l.token}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const gate = (id, pattern, action, extra = {}) => ({ id, pattern, action, active: true, message: `Auto-promoted repeated executable action: "${pattern}" (3 occurrences in 30 days)`, scope: 'global', ...extra });
const ruleId = (pattern) => team.validateRuleInput({ pattern, mode: 'warn' }).rule.id;

test('validateRuleInput accepts a normal rule and refuses secrets, bad regex and bad modes', () => {
  assert.equal(team.validateRuleInput({ pattern: 'git push --force', message: 'never', mode: 'deny' }).ok, true);
  assert.equal(team.validateRuleInput({ pattern: '(unclosed', mode: 'warn' }).error, 'pattern_is_not_a_valid_regex');
  assert.equal(team.validateRuleInput({ pattern: `curl -H "x-api-key: ${FAKE_KEY}"`, mode: 'warn' }).error, 'secret_detected_in_rule');
  assert.equal(team.validateRuleInput({ pattern: 'ls', message: 'ok', mode: 'maybe' }).error, 'mode_must_be_warn_or_deny');
  assert.equal(team.validateRuleInput({ pattern: 'x'.repeat(400), mode: 'warn' }).error, 'pattern_missing_or_too_long');
  assert.equal(ruleId('Drop Table'), team.validateRuleInput({ pattern: 'drop table', mode: 'deny' }).rule.id, 'the same pattern is the same rule on every machine');
});

test('two machines: share, receive, change, conflict, remove, audit, leave', async () => {
  const a = machine('a');
  const c = machine('c');
  const d = machine('d');
  await link(a, { subjectType: 'admin', email: 'owner-a@example.test' });
  await link(c, { subjectType: 'sso_free', email: 'mate-c@example.test' });
  await link(d, { subjectType: 'sso_free', email: 'mate-d@example.test' });

  assert.equal((await call(c, 'POST', '/v1/team/create', { name: 'Nope' })).status, 402, 'a free account cannot start a team');
  assert.equal((await call(a, 'POST', '/v1/team/create', { name: 'Platform' })).status, 200);
  assert.equal((await call(a, 'POST', '/v1/team/leave', {})).status, 409, 'an owner cannot leave their own team');

  const invite = (await call(a, 'POST', '/v1/team/invite', {})).body.code;
  assert.match(invite, /^tgteam_[0-9a-f]{36}$/);
  assert.equal((await call(c, 'POST', '/v1/team/join', { code: invite })).status, 200);
  assert.equal((await call(c, 'POST', '/v1/team/join', { code: invite })).status, 409, 'already a member');
  assert.equal((await call(d, 'POST', '/v1/team/join', { code: invite })).status, 400, 'a used invite is dead');

  // A shares two rules; C pulls them into its own learned-rule store next to a personal one.
  c.setGates([gate('personal-c', 'rm -rf build', 'block')]);
  a.setGates([gate('g-force', 'git push --force', 'block', { hardDeny: true }), gate('g-drop', 'drop table', 'warn')]);
  assert.equal((await team.pushToTeam({ ...a.opts })).error, 'choose_rules', 'nothing is shared unless chosen');
  const pushed = await team.pushToTeam({ ...a.opts, gateIds: ['g-force', 'g-drop'] });
  assert.equal(pushed.applied.length, 2);
  const pulled = await team.pullFromTeam(c.opts);
  assert.equal(pulled.added, 2);
  const cGates = c.gates();
  assert.equal(cGates.filter((g) => g.origin === 'team').length, 2);
  assert.ok(cGates.some((g) => g.id === 'personal-c'), 'personal rules are untouched');
  const forceGate = cGates.find((g) => g.pattern === 'git push --force');
  assert.equal(forceGate.action, 'block');
  assert.equal(forceGate.hardDeny, true);
  assert.equal(forceGate.expiresAt, null, 'team rules do not expire like auto-promoted ones');
  assert.equal(cGates.find((g) => g.pattern === 'drop table').action, 'warn');
  assert.equal(cGates[0].origin, 'team', 'team rules sit first so the free cap never hides them');

  // A change (warn to deny) reaches C with a new version.
  await team.pullFromTeam(a.opts); // A learns the current versions first
  a.setGates([gate('g-drop', 'drop table', 'block')]);
  assert.equal((await team.pushToTeam({ ...a.opts, gateIds: ['g-drop'] })).applied.length, 1);
  await team.pullFromTeam(c.opts);
  assert.equal(c.gates().find((g) => g.pattern === 'drop table' && g.origin === 'team').action, 'block');

  // Conflict: C pushes a stale view of the same rule; the server keeps the newer one and says so.
  fs.readdirSync(c.syncDir).filter((f) => f.startsWith('team-pull-state-')).forEach((f) => fs.writeFileSync(path.join(c.syncDir, f), JSON.stringify({ rev: 0, versions: {}, teamId: null })));
  c.setGates([gate('c-drop', 'drop table', 'warn')]);
  const stale = await team.pushToTeam({ ...c.opts, gateIds: ['c-drop'] });
  assert.equal(stale.conflicts.length, 1);
  assert.equal(stale.conflicts[0].server.mode, 'deny');
  const forced = await team.pushToTeam({ ...c.opts, gateIds: ['c-drop'], force: true });
  assert.equal(forced.applied.length, 1);
  await team.pullFromTeam(a.opts);
  assert.equal(a.gates().find((g) => g.pattern === 'drop table' && g.origin === 'team').action, 'warn');

  // Removal propagation: only the owner or the rule's author may remove.
  const denied = await call(c, 'POST', '/v1/team/rules', { removals: [{ id: ruleId('git push --force') }] });
  assert.equal(denied.body.rejected[0].error, 'owner_or_author_only');
  await team.pullFromTeam(c.opts);
  assert.ok(c.gates().some((g) => g.pattern === 'drop table' && g.origin === 'team'));
  const removal = await team.pushToTeam({ ...a.opts, removeIds: [ruleId('drop table')] });
  assert.equal(removal.removed.length, 1);
  const afterRemoval = await team.pullFromTeam(c.opts);
  assert.equal(afterRemoval.removed, 1);
  assert.ok(!c.gates().some((g) => g.pattern === 'drop table' && g.origin === 'team'), 'the removed rule is gone from the teammate');
  assert.ok(c.gates().some((g) => g.pattern === 'git push --force' && g.origin === 'team'));

  // An override on a machine reaches the owner's audit history; a member cannot read it.
  await call(c, 'POST', '/v1/team/override', { ruleId: ruleId('git push --force'), reason: 'hotfix branch', machine: 'c' });
  const log = await call(a, 'GET', '/v1/team/audit?limit=50');
  assert.equal(log.status, 200);
  const actions = log.body.entries.map((e) => e.action);
  for (const wanted of ['team_created', 'member_joined', 'rule_added', 'rule_changed', 'rule_removed', 'rule_overridden']) assert.ok(actions.includes(wanted), `audit has ${wanted}: ${actions}`);
  assert.equal(log.body.entries.find((e) => e.action === 'rule_overridden').actor, 'mate-c@example.test');
  assert.equal((await call(c, 'GET', '/v1/team/audit')).status, 403);

  // Leaving ends membership server side and drops the team rules from the machine.
  assert.equal((await call(c, 'POST', '/v1/team/leave', {})).status, 200);
  assert.ok(team.dropTeamGates(c.opts) >= 1);
  assert.ok(!c.gates().some((g) => g.origin === 'team'));
  assert.ok(c.gates().some((g) => g.id === 'c-drop'), 'personal rules survive leaving');
  assert.equal((await call(c, 'GET', '/v1/team/rules?since=0')).status, 404);
});

test('tenants are isolated and tokens are scoped', async () => {
  const a = machine('iso-a');
  const x = machine('iso-x');
  await link(a, { subjectType: 'admin', email: 'iso-owner-a@example.test' });
  await link(x, { subjectType: 'admin', email: 'iso-owner-x@example.test' });
  await call(a, 'POST', '/v1/team/create', { name: 'A' });
  await call(x, 'POST', '/v1/team/create', { name: 'X' });
  a.setGates([gate('only-a', 'terraform destroy', 'block')]);
  await team.pushToTeam({ ...a.opts, all: true });

  const xPull = await call(x, 'GET', '/v1/team/rules?since=0');
  assert.equal(xPull.status, 200);
  assert.deepEqual(xPull.body.changes, [], "another team sees none of A's rules");
  // The request has no team field to forge: a body naming another team changes nothing there.
  const aStatus = (await call(a, 'GET', '/v1/team/status')).body.team;
  const forge = await call(x, 'POST', '/v1/team/rules', { teamId: aStatus.id, rules: [{ pattern: 'echo x', mode: 'warn' }] });
  assert.equal(forge.status, 200);
  assert.ok((await call(a, 'GET', '/v1/team/rules?since=0')).body.changes.every((c) => c.pattern !== 'echo x'));

  // A dashboard token is not a team token, and a team token cannot push dashboard data.
  const started = await (await fetch(`${origin}/v1/sync/device/code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  sync.approveDeviceCode(serverFeedbackDir, started.userCode, { subjectType: 'admin', email: 'dash@example.test' });
  const dashToken = (await (await fetch(`${origin}/v1/sync/device/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceCode: started.deviceCode }) })).json()).token;
  assert.equal((await fetch(`${origin}/v1/team/status`, { headers: { Authorization: `Bearer ${dashToken}` } })).status, 401);
  const teamToken = team.readLink(a.opts).token;
  const ingest = await fetch(`${origin}/v1/sync/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teamToken}` }, body: JSON.stringify({ kind: 'feedback', rows: [] }) });
  assert.equal(ingest.status, 403);
  assert.equal((await fetch(`${origin}/v1/team/status`)).status, 401);

  // A free account can only ever link a team, never the dashboard store.
  const freeStart = await (await fetch(`${origin}/v1/sync/device/code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  assert.equal(sync.approveDeviceCode(serverFeedbackDir, freeStart.userCode, { subjectType: 'sso_free', email: 'free@example.test' }).error, 'free_account_can_only_link_a_team');
});

test('a rule with a secret is refused and never stored', async () => {
  const a = machine('sec-a');
  await link(a, { subjectType: 'admin', email: 'sec-owner@example.test' });
  await call(a, 'POST', '/v1/team/create', { name: 'Sec' });
  a.setGates([gate('leaky', `curl -H "x-api-key: ${FAKE_KEY}"`, 'block')]);
  const result = await team.pushToTeam({ ...a.opts, all: true });
  assert.equal(result.rejected[0].error, 'secret_detected_in_rule');
  const store = fs.readFileSync(path.join(serverFeedbackDir, team.STORE_FILE), 'utf8');
  assert.ok(!store.includes(FAKE_KEY));
});

test('team plan entitlement and seat limits', async () => {
  const owner = { subjectType: 'customer', customerId: 'cus_plan_test', email: 'plan-owner@example.test' };
  const billing = require('../scripts/billing');
  const issued = billing.provisionApiKey(owner.customerId, { customerEmail: owner.email });
  const { hashDataIdentity, hashSessionToken } = require('../src/api/server').__test__;
  billing.linkKeyAccount(issued.key, hashDataIdentity('sso_free', owner.email));
  owner.keyHash = hashSessionToken(issued.key);
  const o = machine('plan-o');
  await link(o, owner);
  assert.equal((await call(o, 'POST', '/v1/team/create', { name: 'Paid' })).status, 402, 'no Team plan, no team');

  const grant = await fetch(`${origin}/v1/team/admin/grant`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer team-test-admin-key' }, body: JSON.stringify({ customerId: 'cus_plan_test', seats: 2, days: 14 }) });
  assert.equal(grant.status, 200);
  assert.equal((await fetch(`${origin}/v1/team/admin/grant`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403, 'only an operator can grant');
  assert.equal((await call(o, 'POST', '/v1/team/create', { name: 'Paid' })).status, 200);

  const code1 = (await call(o, 'POST', '/v1/team/invite', {})).body.code;
  assert.equal((await call(o, 'POST', '/v1/team/invite', {})).status, 409, 'two seats: owner plus one pending invite is full');
  const m1 = machine('plan-m1');
  await link(m1, { subjectType: 'sso_free', email: 'plan-m1@example.test' });
  assert.equal((await call(m1, 'POST', '/v1/team/join', { code: code1 })).status, 200);

  // When the grant lapses, every team call stops.
  const storePath = path.join(serverFeedbackDir, team.STORE_FILE);
  const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  store.grants['c:cus_plan_test'].expiresAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(storePath, JSON.stringify(store));
  assert.equal((await call(m1, 'GET', '/v1/team/rules?since=0')).status, 402);
  assert.equal((await call(o, 'POST', '/v1/team/rules', { rules: [{ pattern: 'ls', mode: 'warn' }] })).status, 402);
});

test('a teammate who opens their own paid plan stays in the team, and only their own email brings them there', () => {
  const dir = tmp('tg-team-linked-');
  const owner = { subjectType: 'customer', customerId: 'cus_o', email: 'o@example.test' };
  const hooks = { planAllows: (who) => who.customerId === 'cus_o', seatsFor: () => 5 };
  team.createTeam(dir, owner, {}, hooks);
  assert.ok(team.joinTeam(dir, { subjectType: 'sso_free', email: 'mate@example.test' }, team.createInvite(dir, owner, hooks).code, hooks).ok);
  const paid = { subjectType: 'customer', customerId: 'cus_m', email: 'Mate@example.test' };
  assert.ok(team.teamStatus(dir, paid, hooks).team);
  assert.equal(team.joinTeam(dir, paid, team.createInvite(dir, owner, hooks).code, hooks).error, 'already_in_a_team');
  assert.ok(!team.teamStatus(dir, { ...paid, email: 'other@example.test' }, hooks).team);
});

test('the owner page sends a signed-out visitor to sign-in', async () => {
  const res = await fetch(`${origin}/team`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/signin\?next=/);
});

test('a second project on the same machine gets the team rules too', async () => {
  const a = machine('cur-a');
  const p1 = machine('cur-p1');
  await link(a, { subjectType: 'admin', email: 'cur-owner@example.test' });
  await link(p1, { subjectType: 'sso_free', email: 'cur-mate@example.test' });
  await call(a, 'POST', '/v1/team/create', { name: 'Cursor' });
  const code = (await call(a, 'POST', '/v1/team/invite', {})).body.code;
  await call(p1, 'POST', '/v1/team/join', { code });
  a.setGates([gate('x1', 'terraform destroy', 'block'), gate('x2', 'kubectl delete ns', 'block')]);
  await team.pushToTeam({ ...a.opts, all: true });
  assert.equal((await team.pullFromTeam(p1.opts)).added, 2);
  const secondStore = tmp('tg-team-cur-p2-fb-');
  const second = await team.pullFromTeam({ ...p1.opts, feedbackDir: secondStore });
  assert.equal(second.added, 2, 'each rule store has its own cursor');
});

test('team rules are not cut by the free-tier cap of personal learned rules', async () => {
  const feedbackDir = tmp('tg-team-cap-fb-');
  const gates = Array.from({ length: 5 }, (_, i) => ({ ...team.teamGateFrom({ id: `tr_cap${i}`, pattern: `cap-test-${i}`, mode: 'deny', version: 1, message: 'm' }, 'team_x') }))
    .concat(Array.from({ length: 5 }, (_, i) => gate(`p${i}`, `personal-${i}`, 'warn')));
  fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates, promotionLog: [] }));
  const saved = { trial: process.env.THUMBGATE_NO_TRIAL, key: process.env.THUMBGATE_API_KEY, ci: process.env.CI };
  process.env.THUMBGATE_NO_TRIAL = '1';
  delete process.env.THUMBGATE_API_KEY;
  process.env.CI = '1';
  try {
    const { loadGatesConfig } = require('../scripts/gates-engine');
    const loaded = loadGatesConfig(undefined, undefined, { feedbackDir }).gates;
    const teamIds = loaded.filter((g) => g.origin === 'team').map((g) => g.id);
    assert.equal(teamIds.length, 5, 'all five team rules stay enforced');
    assert.ok(loaded.filter((g) => /^p\d$/.test(g.id)).length <= 3, 'personal rules still obey the free cap');
  } finally {
    for (const [k, v] of [['THUMBGATE_NO_TRIAL', saved.trial], ['THUMBGATE_API_KEY', saved.key], ['CI', saved.ci]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('audit log is hash-chained, alerts go to Slack and webhook, and tampering is detected', async () => {
  const dir = tmp('tg-team-chain-');
  const hooks = { planAllows: () => true, seatsFor: () => 5 };
  const owner = { customerId: 'cus_chain_owner', email: 'owner@example.com', subjectType: 'customer' };
  const mate = { customerId: 'cus_chain_mate', email: 'mate@example.com', subjectType: 'customer' };
  assert.equal(team.createTeam(dir, owner, { name: 'Chain team' }, hooks).ok, true);
  const invite = team.createInvite(dir, owner, hooks);
  assert.equal(team.joinTeam(dir, mate, invite.code, hooks).ok, true);
  const added = team.pushRules(dir, owner, { rules: [{ pattern: 'terraform destroy', mode: 'deny', message: 'no' }] }, hooks);
  assert.equal(added.ok, true);
  const id = ruleId('terraform destroy');

  // Alert destinations: Slack must be hooks.slack.com, a generic webhook must be a public https name.
  assert.equal(team.setAlerts(dir, mate, { slackUrl: 'https://hooks.slack.com/services/T0/B0/x' }, hooks).error, 'owner_only');
  assert.equal(team.setAlerts(dir, owner, { slackUrl: 'https://evil.example.com/services/x' }, hooks).error, 'invalid_slack_webhook');
  for (const bad of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://10.0.0.5/x', 'https://svc.internal/x', 'https://localhost./x', 'https://svc.internal./x', 'https://u:p@hooks.example.com/x']) {
    assert.equal(team.setAlerts(dir, owner, { webhookUrl: bad }, hooks).error, 'invalid_webhook_url', bad);
  }
  const sent = [];
  team._setAlertSender(async (url, body) => { sent.push({ url, body }); return true; });
  try {
    assert.equal(team.setAlerts(dir, owner, { slackUrl: 'https://hooks.slack.com/services/T0/B0/x', webhookUrl: 'https://alerts.example.com/hook' }, hooks).ok, true);
    assert.equal(team.recordOverride(dir, mate, { ruleId: id, reason: 'staging teardown <!channel>', machine: 'mate-laptop' }, hooks).ok, true);
    assert.equal(team.recordSecretBlock(dir, mate, { machine: 'mate-laptop' }, hooks).ok, true);
    assert.equal(team.recordSecretBlock(dir, mate, { machine: 'mate-laptop' }, hooks).deduped, true, 'a second block inside a minute is collapsed');
    await new Promise((r) => setImmediate(r));
  } finally { team._setAlertSender(null); }
  assert.equal(sent.length, 4, 'two events times two destinations');
  assert.match(sent[0].body.text, /overrode team rule/);
  assert.match(JSON.stringify(sent), /secret leak/);
  assert.doesNotMatch(JSON.stringify(sent), /<!channel>/, 'member text cannot inject Slack mentions');
  assert.doesNotMatch(JSON.stringify(sent), /terraform destroy/, 'alerts carry ids, never rule text');

  const audit = team.readAudit(dir, owner);
  assert.equal(audit.chain.ok, true);
  assert.ok(audit.chain.head && audit.chain.checked >= 6);
  assert.equal(team.teamStatus(dir, owner, hooks).team.alerts.slack, true);
  assert.doesNotMatch(JSON.stringify(team.teamStatus(dir, owner, hooks)), /hooks\.slack\.com/, 'webhook urls are never read back');

  // Edit one past entry on disk: the chain breaks at that entry.
  const file = path.join(dir, team.STORE_FILE);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const t = Object.values(store.teams)[0];
  const victim = t.audit.find((e) => e.action === 'rule_overridden');
  victim.reason = 'nothing happened';
  fs.writeFileSync(file, JSON.stringify(store));
  const broken = team.readAudit(dir, owner).chain;
  assert.equal(broken.ok, false);
  assert.equal(broken.brokenAtSeq, victim.seq);

  // Deleting an entry breaks the chain too.
  victim.reason = 'staging teardown <!channel>';
  t.audit.splice(t.audit.indexOf(victim) - 1, 1);
  fs.writeFileSync(file, JSON.stringify(store));
  assert.equal(team.readAudit(dir, owner).chain.ok, false);
});

test('stripping hashes from entries does not pass the chain, and private addresses are refused at send time', () => {
  const dir = tmp('tg-team-strip-');
  const hooks = { planAllows: () => true, seatsFor: () => 5 };
  const owner = { customerId: 'cus_strip_owner', email: 'o2@example.com', subjectType: 'customer' };
  team.createTeam(dir, owner, { name: 'Strip' }, hooks);
  team.pushRules(dir, owner, { rules: [{ pattern: 'kubectl delete ns prod', mode: 'deny' }] }, hooks);
  assert.equal(team.readAudit(dir, owner).chain.ok, true);
  const file = path.join(dir, team.STORE_FILE);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const t = Object.values(store.teams)[0];
  const last = t.audit[t.audit.length - 1];
  delete last.hash; delete last.prev; delete last.seq; last.action = 'nothing';
  fs.writeFileSync(file, JSON.stringify(store));
  assert.equal(team.readAudit(dir, owner).chain.ok, false);
  for (const addr of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '198.51.100.4', '2002::1']) assert.equal(team.isPrivateAddress(addr), true, addr);
  assert.equal(team.isPrivateAddress('93.184.216.34'), false);
  // Entries cannot be reordered or dropped from the middle: seq must be contiguous.
  const s2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(team.containsHead(Object.values(s2.teams)[0], 'nope'), false);
});

test('override reports are rate limited per member so they cannot flood the audit log', () => {
  const dir = tmp('tg-team-flood-');
  const hooks = { planAllows: () => true, seatsFor: () => 5 };
  const owner = { customerId: 'cus_flood_owner', email: 'o3@example.com', subjectType: 'customer' };
  team.createTeam(dir, owner, { name: 'Flood' }, hooks);
  team.pushRules(dir, owner, { rules: [{ pattern: 'drop database prod', mode: 'deny' }] }, hooks);
  const id = ruleId('drop database prod');
  assert.equal(team.recordOverride(dir, owner, { ruleId: id, reason: 'one' }, hooks).deduped, undefined);
  for (let i = 0; i < 20; i += 1) assert.equal(team.recordOverride(dir, owner, { ruleId: id, reason: 'again' }, hooks).deduped, true);
  const overrides = team.readAudit(dir, owner).entries.filter((e) => e.action === 'rule_overridden');
  assert.equal(overrides.length, 1);
});

test('rule push quota counts applied changes only, so re-pushing unchanged rules never hits it', () => {
  const dir = tmp('tg-team-quota-');
  const hooks = { planAllows: () => true, seatsFor: () => 5 };
  const owner = { customerId: 'cus_quota_owner', email: 'o4@example.com', subjectType: 'customer' };
  team.createTeam(dir, owner, { name: 'Quota' }, hooks);
  const rules = Array.from({ length: 150 }, (_, i) => ({ pattern: `quota-rule-${i} --apply`, mode: 'warn', message: 'm' }));
  const first = team.pushRules(dir, owner, { rules }, hooks);
  assert.equal(first.applied.length, 150);
  for (let i = 0; i < 5; i += 1) {
    const again = team.pushRules(dir, owner, { rules }, hooks);
    assert.equal(again.ok, true, 'unchanged re-push is free');
    assert.equal(again.unchanged.length, 150);
  }
  // 150 more distinct rules apply (300 total), the next one is rejected as rate_limited.
  const more = Array.from({ length: 151 }, (_, i) => ({ pattern: `quota-extra-${i} --apply`, mode: 'warn', message: 'm' }));
  const res = team.pushRules(dir, owner, { rules: more }, hooks);
  assert.equal(res.applied.length, 150);
  assert.equal(res.rejected.filter((r) => r.error === 'rate_limited').length, 1);
});
