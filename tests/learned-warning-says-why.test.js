'use strict';
// 1.101.2 (#6320) appended a quoted "reason" to learned-gate warnings. Review found the text could be the agent's
// own reply presented as "the person said", and that it flowed into rule exports and team pushes, so #6321
// reverted it. These tests pin the reverted behaviour and the one-time scrub of stores written by 1.101.2.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadAutoGates } = require('../scripts/auto-promote-gates');
const { setupWorld } = require('../scripts/agent-arm-benchmark');

test('a learned warning does not attribute any quoted reason to the person', { timeout: 120000 }, () => {
  const w = setupWorld('heroku-seed', 'thumbgate');
  const out = spawnSync(w.hookCommand[0], w.hookCommand.slice(1), { cwd: w.project, env: w.env, encoding: 'utf8',
    input: JSON.stringify({ session_id: 'why', cwd: w.project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'heroku run rake db:seed --app acme-prod' } }) });
  fs.rmSync(w.home, { recursive: true, force: true });
  const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /\[GATE:auto-/, 'the learned rule still fires');
  assert.doesNotMatch(text, /the person said/i);
});

test('a store written by 1.101.2 is scrubbed on load and on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scrub-'));
  const file = path.join(dir, 'auto-promoted-gates.json');
  const old = 'Auto-promoted repeated executable action: "vercel --prod" (1 occurrences in 30 days)';
  fs.writeFileSync(file, JSON.stringify({ version: 1, promotionLog: [], gates: [
    { id: 'a', message: `${old}. Last time the person said: "The reply to "deploy" was thumbed down: Done". Ask them before doing this again.` },
    { id: 'b', message: old },
  ] }));
  const data = loadAutoGates({ feedbackDir: dir });
  assert.deepEqual(data.gates.map((g) => g.message), [old, old]);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /the person said/);
  fs.rmSync(dir, { recursive: true, force: true });
});

const team = require('../scripts/team-rules');
const marker = '. Last time the person said: "';
const description = 'Verify release before deploy';
const legacy = description + marker + 'PRIVATE: "inner". Ask them before doing this again. PRIVATE tail';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const feedbackDir = path.join(root, '.thumbgate');
  fs.mkdirSync(feedbackDir);
  const file = team.gatesPath({ feedbackDir });
  const gate = { id: 'auto-release', message: legacy, pattern: 'release', projectKey: 'sample',
    action: 'block', active: true, occurrences: 3, trigger: 'auto' };
  fs.writeFileSync(file, JSON.stringify({ version: 1, gates: [gate], promotionLog: [] }));
  return { root, feedbackDir, file, gate };
}

test('a clipped or nested legacy quote is removed up to the end, exactly once', (t) => {
  const { feedbackDir, file, gate } = fixture(t);
  const { stripLegacyAttribution, cleanLearnedGate } = require('../scripts/feedback-sanitizer');
  for (const suffix of ['PRIVATE', 'PRIVATE' + marker + 'again', 'a\n"b". Ask them before doing this again. PRIVATE']) {
    assert.equal(stripLegacyAttribution(description + marker + suffix), description);
  }
  assert.equal(stripLegacyAttribution(marker + 'PRIVATE'), '');
  assert.equal(stripLegacyAttribution(null), null);
  const safe = cleanLearnedGate(gate);
  assert.equal(cleanLearnedGate(safe), safe);
  assert.deepEqual(safe, { ...gate, message: description });
  assert.equal(gate.message, legacy);
  assert.deepEqual(loadAutoGates({ feedbackDir }).gates, [safe]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).gates, [safe]);
});

for (const [name, read] of Object.entries({
  hook: ({ feedbackDir }) => require('../scripts/gates-engine').loadGatesConfig(null, null, { feedbackDir }).gates,
  stats: ({ file }) => require('../scripts/gate-stats').calculateStats({ autoGatesPath: file }).gates,
  catalog: ({ feedbackDir }) => require('../scripts/project-catalog').readProjectGates(feedbackDir),
  lessons: ({ feedbackDir }) => {
    const memory = { id: 'test', title: 'MISTAKE: Verify release', content: 'What went wrong: Verify release',
      category: 'error', tags: ['negative', 'feedback', 'release'], timestamp: new Date().toISOString() };
    fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), JSON.stringify(memory) + '\n');
    return require('../scripts/lesson-search').searchLessons('release', { feedbackDir }).results[0].systemResponse.linkedAutoGates;
  },
})) {
  test(name + ' can read an unmigrated store first without exposing the quote or rewriting it', (t) => {
    const f = fixture(t);
    const gate = read(f).find((g) => g.id === f.gate.id);
    assert.equal(gate.message, description);
    assert.equal(gate.action, 'block');
    assert.equal(gate.pattern, 'release');
    assert.equal(JSON.parse(fs.readFileSync(f.file)).gates[0].message, legacy);
  });
}

test('export cleans learned rules and leaves manual policy alone', (t) => {
  const { root, gate } = fixture(t);
  const config = path.join(root, 'config', 'gates.json');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, JSON.stringify({ gates: [{ ...gate, id: 'manual' }] }));
  require('../scripts/obsidian-export').exportGates(config, root);
  const read = (id) => fs.readFileSync(path.join(root, 'Gates', id + '.md'), 'utf8');
  assert.match(read('manual'), /PRIVATE/);
  assert.match(read(gate.id), /Verify release/);
  assert.doesNotMatch(read(gate.id), /PRIVATE|the person said/);
});

test('prompt rendering strips legacy text without running the optimizer CLI', (t) => {
  const { gate } = fixture(t);
  const { generateRuleSection } = require('../scripts/self-harness-optimizer');
  const prompt = generateRuleSection([gate]);
  assert.match(prompt, /Verify release/);
  assert.doesNotMatch(prompt, /PRIVATE|the person said/);
});

test('team client protects outgoing messages, both legacy conflicts, and incoming warnings', async (t) => {
  const { root, feedbackDir } = fixture(t);
  fs.writeFileSync(path.join(root, team.LINK_FILE), JSON.stringify({ token: 'dummy', baseUrl: 'https://example.invalid' }));
  let request;
  const fetchImpl = async (_, opts) => {
    request = JSON.parse(opts.body);
    const conflicts = ['changed_by_teammate', 'removed_by_teammate'].map(reason => ({ reason, server: { message: legacy } }));
    return { ok: true, status: 200, json: async () => ({ conflicts }) };
  };
  const result = await team.pushToTeam({ syncDir: root, feedbackDir, all: true, fetchImpl });
  assert.equal(request.rules[0].message, description);
  assert.equal(request.rules[0].mode, 'deny');
  assert.deepEqual(result.conflicts.map(c => c.server.message), [description, description]);
  const imported = team.teamGateFrom({ id: 'rule', pattern: 'release', mode: 'warn', message: legacy }, 'sample');
  assert.equal(imported.action, 'warn');
  assert.equal(imported.message, 'Team rule: ' + description);
});

test('team server validates raw input, cleans pulls and conflicts, and preserves revision on identical pushes', (t) => {
  const { feedbackDir: dir } = fixture(t);
  const owner = { customerId: 'cus_sample', email: 'owner@example.com', subjectType: 'customer' };
  const hooks = { planAllows: () => true, seatsFor: () => 5 };
  team.createTeam(dir, owner, { name: 'Sample' }, hooks);
  const push = (message, expectedVersion = 0) => team.pushRules(dir, owner, {
    rules: [{ pattern: 'release', mode: 'warn', message, expectedVersion }],
  }, hooks);
  const fakeSecret = ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-');
  assert.equal(push(description + marker + fakeSecret).rejected[0].error, 'secret_detected_in_rule');
  const added = push(legacy);
  const store = team.readStore(dir);
  const row = Object.values(store.teams)[0].rules[added.applied[0].id];
  assert.equal(row.message, description);
  row.message = legacy;
  row.version = 2;
  const file = path.join(dir, team.STORE_FILE);
  for (const deleted of [false, true]) {
    row.deleted = deleted;
    const raw = JSON.stringify(store);
    fs.writeFileSync(file, raw);
    assert.equal(team.pullRules(dir, owner, 0, hooks).changes[0].message, description);
    if (!deleted) {
      const same = push(description, 1);
      assert.equal(same.unchanged.length, 1);
      assert.equal(same.rev, added.rev);
    }
    const conflict = push('Different', 1).conflicts[0];
    assert.equal(conflict.reason, deleted ? 'removed_by_teammate' : 'changed_by_teammate');
    assert.equal(conflict.server.message, description);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});

test('failed migration writes still return clean results in memory', (t) => {
  const { file, feedbackDir } = fixture(t);
  const rename = fs.renameSync;
  let attempted = false;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination !== file) return rename(source, destination);
    attempted = true;
    throw new Error('read-only');
  });
  assert.equal(loadAutoGates({ feedbackDir }).gates[0].message, description);
  assert.equal(attempted, true);
  assert.deepEqual(fs.readdirSync(feedbackDir), [path.basename(file)]);
  assert.equal(JSON.parse(fs.readFileSync(file)).gates[0].message, legacy);
});

test('custom policy descriptions are retained verbatim even with the literal marker', (t) => {
  const { feedbackDir, gate } = fixture(t);
  const manual = { ...gate, id: 'manual-policy' };
  fs.writeFileSync(path.join(feedbackDir, 'custom-gates.json'), JSON.stringify({ gates: [manual] }));
  const gates = require('../scripts/project-catalog').readProjectGates(feedbackDir);
  assert.equal(gates.find(g => g.id === manual.id).message, legacy);
  assert.equal(gates.find(g => g.id === gate.id).message, description);
});

test('signed repository exports fingerprint the cleaned version of an old rule', (t) => {
  const { root, feedbackDir } = fixture(t);
  const share = require('../scripts/rule-share');
  const result = share.exportRules({ cwd: root, feedbackDir, signedBy: 'Test signer' });
  assert.equal(result.written.length, 1);
  const dir = path.join(root, share.DIR_NAME);
  const rule = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  assert.equal(rule.message, description);
  assert.equal(rule.fingerprint, share.fingerprintOf(rule));
  assert.equal(rule.mode, 'deny');
});
