'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const r = require('../scripts/decision-receipts');

const P1 = `repo_${'1'.repeat(64)}`;
const P2 = `repo_${'2'.repeat(64)}`;
const thumb = { id: 'fb-1', signal: 'negative', timestamp: '2026-12-01T10:00:00.000Z', whatWentWrong: 'reset erased my homepage text', context: 'git reset --hard', reviewOrigin: 'human' };
const audit = (over) => ({ timestamp: '2026-12-02T10:00:00.000Z', toolName: 'Bash', decision: 'allow', toolInput: {}, ...over });

test('a learned-rule receipt carries rule id, originating thumbs-down and decision date', () => {
  const rules = r.describeLearnedRules([{ id: 'auto-reset', source: 'auto-promote', incidentContexts: ['git reset --hard'] }], [thumb]);
  const [row] = r.learnedRuleReceipts([
    audit({ decision: 'deny', gateId: 'auto-reset' }),
    audit({ decision: 'deny', gateId: 'built-in' }),
    audit({ decision: 'allow', gateId: 'auto-reset' }),
  ], rules);
  assert.equal(row.ruleId, 'auto-reset');
  assert.equal(row.decidedAt, '2026-12-02T10:00:00.000Z');
  assert.equal(row.origin.feedbackId, 'fb-1');
  assert.equal(row.origin.at, thumb.timestamp);
  assert.equal(row.createdVia, 'thumbs-down');
  assert.equal(r.learnedRuleReceipts([audit({ decision: 'deny', gateId: 'built-in' })], rules).length, 0);
});

test('a rule with no matching record says so instead of guessing', () => {
  const [rule] = r.describeLearnedRules([{ id: 'old', source: 'auto-promote', incidentContexts: ['npm publish'] }], [thumb]);
  assert.equal(rule.origin, null);
  assert.equal(rule.createdVia, 'feedback');
});

test('a deny is shown as Blocked only when the record says the call was stopped', () => {
  const rules = r.describeLearnedRules([{ id: 'a' }], []);
  const shown = (over) => r.learnedRuleReceipts([audit({ decision: 'deny', gateId: 'a', ...over })], rules)[0].decision;
  assert.equal(shown({ enforcedDecision: 'warn' }), 'warn');
  assert.equal(shown({ enforcedDecision: 'deny' }), 'deny');
  assert.equal(shown({}), 'matched');
});

test('another project\'s thumbs-down is never shown as a rule\'s origin', () => {
  const rows = [{ ...thumb, id: 'mine', projectKey: P1 }, { ...thumb, id: 'theirs', projectKey: P2, timestamp: '2026-12-09T10:00:00.000Z' }];
  const gate = { id: 'g', incidentContexts: ['git reset --hard'] };
  assert.equal(r.describeLearnedRules([{ ...gate, projectKey: P1 }], rows)[0].origin.feedbackId, 'mine');
  assert.equal(r.describeLearnedRules([gate], rows)[0].origin, null);
});

test('a forgotten thumbs-down leaves no note behind', () => {
  const gate = { id: 'g', thumbOrigin: { feedbackId: 'fb-1', at: thumb.timestamp, by: 'person', note: 'old copy' } };
  assert.equal(r.describeLearnedRules([gate], [thumb])[0].origin.note, thumb.whatWentWrong);
  assert.equal(r.describeLearnedRules([gate], [])[0].origin.note, null);
});

test('a long command cut in the log is still judged by what was kept', () => {
  const command = `bash deploy.sh ${'x'.repeat(200)}...`;
  assert.ok(r.uncoveredReason(audit({ toolInput: { command } })));
});

test('creation-source tags', () => {
  assert.equal(r.creationSource({ source: 'auto-promote', occurrences: 3 }).tag, 'repeat');
  assert.equal(r.creationSource({ source: 'auto-promote', humanCount: 1 }).tag, 'thumbs-down');
  assert.equal(r.creationSource({ source: 'force-promote' }).tag, 'added-by-hand');
  assert.equal(r.creationSource({ source: 'meta-agent' }).tag, 'background-proposal');
  assert.equal(r.creationSource({}).tag, 'not-recorded');
  const [tuned] = r.describeLearnedRules([{ id: 't', source: 'auto-promote', tunedBy: 'self-improve', tunedApproval: 'person' }], []);
  assert.match(tuned.changeNote, /you approved/);
});

test('calls the rules could not read are listed as not checked', () => {
  for (const command of ['bash deploy.sh', 'cd app && python3 clean.py', './wipe', 'rm -rf "$TARGET"', 'rm -rf $(cat list)']) {
    assert.ok(r.uncoveredReason(audit({ toolInput: { command } })), command);
  }
  for (const command of ['ls -la', 'git status', 'rm build/out.txt', 'echo $HOME', "rm 'cost$5.txt'", 'node --test tests/a.test.js', 'python3 -m pytest']) {
    assert.equal(r.uncoveredReason(audit({ toolInput: { command } })), null, command);
  }
  assert.ok(r.uncoveredReason(audit({ host: 'cline', toolName: 'Edit' })));
  const rows = r.notCheckedCalls([audit({ toolInput: { command: 'bash x.sh' } }), audit({ decision: 'deny', toolInput: { command: 'bash y.sh' } })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'Not checked by ThumbGate');
});

test('the dashboard renders the receipts block and escapes recorded text', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  for (const id of ['receiptsPanel', 'receiptsList', 'ruleSourcesList', 'notCheckedList']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /renderDecisionReceipts\(data\.decisionReceipts\)/);
  assert.match(html, /escHtml\(r\.command\)/);
  assert.match(html, /escHtml\(o\.note/);
});

test('the hook records what a denied call actually got', () => {
  const { spawnSync } = require('node:child_process');
  const os = require('node:os');
  const run = (strict) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-posture-'));
    const gates = path.join(dir, 'gates.json');
    fs.writeFileSync(gates, JSON.stringify({ version: 1, gates: [{ id: 'auto-x', scope: 'global', layer: 'Execution', pattern: 'zzmarker', action: 'block', message: 'no', severity: 'high' }] }));
    const script = `const e=require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'gates-engine.js'))});e.evaluateGates('Bash',{command:'zzmarker --run'},${JSON.stringify(gates)})`;
    const env = { ...process.env, HOME: dir, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_STRICT_ENFORCEMENT: strict, THUMBGATE_NO_NUDGE: '1' };
    const res = spawnSync(process.execPath, ['-e', script], { env, cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const rows = fs.readFileSync(path.join(dir, 'audit-trail.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    return rows.find((row) => row.gateId === 'auto-x');
  };
  assert.equal(run('0').enforcedDecision, 'warn');
  assert.equal(run('1').enforcedDecision, 'deny');
});

test('the rule list reflects active enforcement posture and preserves project context on override links', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  const grab = (name) => html.slice(html.indexOf(`function ${name}(`), html.indexOf('\n}\n', html.indexOf(`function ${name}(`)) + 2);
  const ruleState = new Function(`${grab('ruleState')}; return ruleState;`)();
  assert.equal(ruleState({ action: 'block', hardDeny: true, blocksNow: false }), 'set-to-block');
  assert.equal(ruleState({ action: 'block', hardDeny: true, blocksNow: true }), 'block');
  assert.equal(ruleState({ action: 'block', off: true, blocksNow: true }), 'off');
  assert.equal(ruleState({ action: 'warn' }), 'warn');
  const link = (local, rule) => new Function('isLocalDashboardHost', 'window', 'escAttr', `${grab('overrideLink')}; return overrideLink(arguments[3]);`)(
    () => local, { location: { search: '?project=repo_1&projectDir=%2Ftmp%2Fapp' } }, (s) => s.replace(/"/g, '&quot;'), rule,
  );
  assert.equal(link(false, { off: false }), '');
  assert.match(link(true, { off: false }), /\/override\?project=repo_1&projectDir=%2Ftmp%2Fapp.*Turn off/);
  assert.match(link(true, { off: true }), /Turn on/);
  const overrideHtml = require('../scripts/admin-override').page.renderOverridePage({ session: 'tok' });
  assert.match(overrideHtml, /sp\.get\('projectDir'\)/);
  assert.ok(html.includes('id="localPanel"'));
  assert.ok(html.includes('id="tgNext"'));
});

test('buildDecisionReceipts computes blocksNow from enforcement posture alongside hardDeny and off', () => {
  const gates = [
    { id: 'auto-a', action: 'block', hardDeny: true, disabled: false, trigger: 'auto', pattern: 'a' },
    { id: 'auto-b', action: 'block', hardDeny: false, disabled: true, trigger: 'auto', pattern: 'b' },
  ];
  const defaultOut = Object.fromEntries(r.buildDecisionReceipts({ gates, auditEntries: [], feedbackEntries: [], env: {} }).rules.map((x) => [x.ruleId, x]));
  assert.equal(defaultOut['auto-a'].hardDeny, true);
  assert.equal(defaultOut['auto-a'].blocksNow, false);
  assert.equal(defaultOut['auto-b'].off, true);
  assert.equal(defaultOut['auto-b'].blocksNow, false);
  const optInOut = Object.fromEntries(r.buildDecisionReceipts({ gates, auditEntries: [], feedbackEntries: [], env: { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' } }).rules.map((x) => [x.ruleId, x]));
  assert.equal(optInOut['auto-a'].blocksNow, true);
  const nonExactOut = Object.fromEntries(r.buildDecisionReceipts({ gates, auditEntries: [], feedbackEntries: [], env: { THUMBGATE_THUMBS_DOWN_BLOCKS: 'true' } }).rules.map((x) => [x.ruleId, x]));
  assert.equal(nonExactOut['auto-a'].blocksNow, false);
  const strictOut = Object.fromEntries(r.buildDecisionReceipts({ gates, auditEntries: [], feedbackEntries: [], env: { THUMBGATE_STRICT_ENFORCEMENT: '1' } }).rules.map((x) => [x.ruleId, x]));
  assert.equal(strictOut['auto-a'].blocksNow, true);
  assert.equal(strictOut['auto-b'].blocksNow, false);
});
