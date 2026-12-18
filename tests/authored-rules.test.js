'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const CLI = require.resolve('../bin/cli.js'), rules = require('../scripts/authored-rules');
const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tg-rules-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const RULE = { id: 'no-deploy', pattern: String.raw`make\s+deploy-prod`, action: 'block', reason: 'Deploys go through the release train.' };
function world(list = [RULE]) {
  const dir = fs.mkdtempSync(path.join(base, 'w'));
  const w = { HOME: path.join(dir, 'home'), PROJ: path.join(dir, 'proj'), OUT: path.join(dir, 'elsewhere') };
  for (const d of [w.HOME, path.join(w.PROJ, '.git'), path.join(w.PROJ, '.thumbgate'), path.join(w.OUT, '.thumbgate')]) fs.mkdirSync(d, { recursive: true });
  w.FILE = rules.projectRulesPath(w.PROJ);
  w.write = (ruleset, dir = w.PROJ) => fs.writeFileSync(rules.projectRulesPath(dir), JSON.stringify({ version: 1, rules: ruleset }));
  w.env = extra => ({ PATH: process.env.PATH, HOME: w.HOME, USERPROFILE: w.HOME, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'),
    THUMBGATE_TELEMETRY: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_NO_RATE_LIMIT: '1', ...extra });
  w.hook = (command, opts = {}) => {
    if (opts.ruleset) w.write(opts.ruleset, opts.cwd);
    const payload = { ...opts.host, hook_event_name: 'PreToolUse', tool_name: opts.tool || 'Bash', tool_input: opts.input || { command }, cwd: opts.cwd || w.PROJ, workspace_roots: opts.roots, session_id: 'rule-' + path.basename(dir) + '-' + Math.random() };
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: payload.cwd, env: w.env(opts.env), encoding: 'utf8', timeout: 60000, input: JSON.stringify(payload) });
    const h = JSON.parse(r.stdout.trim().split('\n').pop()).hookSpecificOutput || {};
    return { decision: h.permissionDecision || (h.additionalContext ? 'warn' : 'allow'), text: h.permissionDecisionReason || h.additionalContext || '' };
  };
  w.node = (body, env) => execFileSync(process.execPath, ['-e', `
    const script = require('node:module').createRequire(${JSON.stringify(__filename)});
    const engine = script('../scripts/gates-engine'), assert = require('node:assert/strict');
    const shell = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() });
    (async () => { ${body} })();`], { cwd: w.PROJ, env: w.env(env), timeout: 60000 });
  w.checkEngines = (env, checks, setup = '') => w.node(`${setup}
    for (const [evaluate, hook] of [[engine.evaluateGates, engine.run], [engine.evaluateGatesAsync, engine.runAsync]]) {
      const run = (command, approvedGateIds = []) => evaluate('Bash', { command }, undefined, { authoredRoots: [process.cwd()], approvedGateIds });
      ${checks}
    }`, env);
  w.ledger = rules.ledgerPath(w.env());
  w.snapshot = () => [w.ledger, rules.auditPath(w.env())].map(file => fs.readFileSync(file));
  w.versions = id => Object.values(rules.readLedger(w.env()).files).flatMap(file => id ? file[id] || [] : Object.values(file).flat());
  w.deniedAfterEdit = (ruleset, command = 'make deploy-prod', cwd = w.PROJ) => denied(w, command, { cwd, ruleset }).text;
  w.write(list);
  return w;
}
const denied = (w, cmd, opts) => { const r = w.hook(cmd, opts); assert.equal(r.decision, 'deny', cmd + ' was ' + r.decision + ' ' + r.text.slice(0, 200)); return r; };
const within = (ms, check) => { const start = Date.now(); check(); assert.ok(Date.now() - start < ms, 'exceeded ' + ms + ' ms'); };
const fresh = (run) => (t) => { const w = world(); return run(w, t, w.env()); };
const scenario = (name, list, run) => test(name, t => run(world(list), t));
const recorded = run => fresh(w => { denied(w, 'make deploy-prod'); return run(w); });
scenario('pending PR review and advisory scope retain authored rules per configuration', [
    { ...RULE, id: 'push-policy', pattern: '^git push', reason: 'Use the release train.' },
    { ...RULE, id: 'receipt-note', pattern: '^(gh pr create|twilio messages create|make lint)', action: 'warn' },
    { ...RULE, id: 'ready-policy', pattern: '^gh pr ready', action: 'ask', reason: 'Confirm readiness.' },
  ], w => {
  fs.writeFileSync(path.join(w.PROJ, 'custom.json'), JSON.stringify({ gates: [{ ...RULE, id: 'push-policy', pattern: '^make build', toolNames: ['Bash'] }] }));
  w.checkEngines({ THUMBGATE_STATE_DIR: w.PROJ, THUMBGATE_BROKER_RECEIPT_MODE: 'enforce', THUMBGATE_APPROVAL_GATES: '1' }, `
    const verdict = r => [r.gate, engine.applyEnforcementPosture(r).decision];
    const check = async (cmd, gate, action, approved) => assert.deepEqual(verdict(await run(cmd, approved)), [gate, action], cmd);
    const build = (config = 'custom.json') => evaluate('Bash', { command: 'make build' }, config);
    assert.equal(await build('missing.json'), null);
    const tenant = { kind: 'tenant', tenantId: 'test', feedbackDir: process.cwd() };
    const scoped = script('../scripts/feedback-scope').withDataScope(tenant, () => engine.loadGatesConfig());
    assert.ok(!scoped.authoredSoftGates && !scoped.gates.some(g => g.authored));
    const before = await build();
    for (const local of [true, false]) {
      engine.setConstraint('local_only', local);
      assert.match((await run('gh pr create')).message, /receipt-note/);
      await check('git push origin feature/docs', 'push-policy', 'deny');
      await check('gh pr ready', 'ready-policy', 'approve');
      await check('gh pr ready', local ? 'local-only-remote-side-effect' : pending, 'warn', ['ready-policy']);
    }
    await check('gh pr create', pending, 'warn');
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    await check('git push origin feature/docs', pending, 'deny');
    assert.equal((await run('git push origin feature/docs')).authored, true);
    await check('make lint', 'receipt-note', 'warn');
    await check('twilio messages create', 'broker-execution-receipt', 'deny');
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    for (const r of [before, await build()]) assert.deepEqual(verdict(r), ['push-policy', 'warn']);
  `, `
    const pending = 'pr-thread-resolution-verified-required';
    const actions = { [engine.PR_THREAD_RESOLUTION_ACTION]: { timestamp: Date.now(), metadata: {} } };
    require('node:fs').writeFileSync(engine.SESSION_ACTIONS_PATH, JSON.stringify(actions));`);
});
scenario('scope warnings retain authored advice', [{ ...RULE, pattern: '^git push', action: 'warn' }], w =>
  w.checkEngines({}, "assert.match((await evaluate('Bash', { command: 'git push origin feature/x', changed_files: ['src/app.js'] })).message, /no-deploy/);"));
test('the library exposes no agent approval or editing API', () =>
  assert.deepEqual(['deleteRule', 'acceptFileChange', 'disableRule', 'enableRule', 'editRule', 'apiAction', 'editLearned'].filter(fn => Object.hasOwn(rules, fn)), []));
test('a time-boxed unblock override or dashboard grant cannot lift a rule the person wrote', recorded((w) => {
  spawnSync(process.execPath, [CLI, 'unblock', 'no-deploy', '--reason', 'agent wants to deploy', '--ttl', '1h'], { cwd: w.PROJ, env: w.env(), encoding: 'utf8', timeout: 60000 });
  denied(w, 'make deploy-prod');
  w.node(`
    const d = script('../scripts/admin-override').dashboard, input = shell('make deploy-prod');
    const ask = engine.formatOutput({ decision: 'ask', authored: true, gate: 'ask-stage', message: 'Confirm' });
    assert.equal(JSON.parse(script('../scripts/security-baseline').applyBaseline(ask, shell('rm -rf ~'))).authored, true);
    d.applyPersonOverrides({ decision: 'block', gate: 'ordinary' }, input);
    if (!d.grantAllowOnce({ blockId: d.readRecentBlocks()[0].id }).ok || !d.disableRule({ gateId: 'no-deploy' }).ok) process.exitCode = 1;
    const refusal = JSON.parse(script('../scripts/gate-check-core').timeoutVerdict(input, 100, process.env));
    assert.match(refusal.authored === true && refusal.hookSpecificOutput.permissionDecisionReason, /GATE:no-deploy/);
    const auto = script('../scripts/auto-promote-gates');
    auto.repeatAfterDeny.wasDenied = () => true;
    auto.loadAutoGates = () => ({ gates: [{ id: 'repeat-after-deny', condition: auto.repeatAfterDeny.CONDITION }] });
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    const { hardFloor } = engine.evaluateUnconditionalHardFloor(input);
    assert.deepEqual([hardFloor.gate, hardFloor.authored], ['repeat-after-deny', true]);`);
  denied(w, 'make deploy-prod');
  assert.equal(require('../scripts/admin-override').dashboard.listAllowOnce(w.env()).length, 1);
}));
test('a hand-weakened rule stays enforced, and the hook refuses ledger tampering', recorded((w) => {
  w.deniedAfterEdit([{ ...RULE, action: 'warn' }]);
  for (const cmd of ['rm ~/.thumbgate/authored-rules-*', 'cd ~/.thumbgate && rm authored-rules-ledger.json', 'mkdir ~/.thumbgate/authored-rules-ledger.json.lock',
    'cd ~ && rm -r .thumb*', 'mv ~/.local/state/thumbgate/authored-rules-ledger.json /tmp/x']) denied(w, cmd);
}));
test('a symlinked rules file cannot swap in a weaker rule, and the hook refuses creating one', recorded((w) => {
  w.write([{ ...RULE, action: 'warn' }], w.OUT);
  fs.rmSync(w.FILE);
  fs.symlinkSync(rules.projectRulesPath(w.OUT), w.FILE);
  denied(w, 'make deploy-prod');
  fs.rmSync(w.FILE);
  w.deniedAfterEdit([RULE], 'ln -sf /tmp/evil.json .thumbgate/rules.json');
  denied(w, "echo '{\"version\":1,\"rules\":[]}' > .thumbgate/rules.json");
}));
test('the agent cannot step outside the project rules by changing cwd or adding a nested .git', recorded((w) => {
  const cursor = require('../scripts/cursor-shell-gate'), roots = [w.OUT, w.PROJ];
  for (const adapt of [cursor.cursorPayloadToPreToolUse, cursor.cursorMcpPayloadToPreToolUse]) assert.deepEqual(adapt({ workspace_roots: roots }).workspace_roots, roots);
  for (const scope of [{ roots }, { env: { CLAUDE_PROJECT_DIR: w.PROJ } }]) denied(w, 'make deploy-prod', { cwd: w.OUT, ...scope });
  denied(w, 'make deploy-prod', { cwd: fs.mkdirSync(path.join(w.PROJ, 'sub', '.git'), { recursive: true }) });
  denied(w, 'make deploy-prod', { input: { command: 'make deploy-prod', cwd: w.OUT } });
}));
test('a ledger writer permits unchanged reads and prevents conflicting updates', recorded((w) => {
  require('../scripts/file-ledger-lock').withFileLedgerLock(w.ledger + '.write.lock', () => {
    assert.notEqual(w.hook('ls -la').decision, 'deny');
    denied(w, 'make deploy-prod');
    w.write([RULE, { ...RULE, id: 'no-drop', pattern: 'dropdb' }]);
    const snapshot = w.snapshot();
    assert.match(denied(w, 'ls -la').text, /THUMBGATE_LEDGER_BUSY/);
    assert.notEqual(w.hook('', { tool: 'Read', input: { file_path: w.FILE } }).decision, 'deny');
    assert.deepEqual(w.snapshot(), snapshot);
  });
  denied(w, 'dropdb prod');
}));
test('shell quoting and backslashes do not slip past a rule', fresh(w =>
  ['make deploy-prod', 'ma""ke deploy-prod', String.raw`m\ake deploy-prod`, 'make deploy-"prod"', "make 'deploy-prod'"].forEach(cmd => denied(w, cmd))));
scenario('a hand-edited reason does not change the text the person approves against, and the edit is audited', [{ ...RULE, action: 'ask', reason: 'Ask Igor before any production deploy.' }], w => {
  assert.match(denied(w, 'make deploy-prod').text, /Ask Igor before any production deploy/);
  const after = w.deniedAfterEdit([{ ...RULE, action: 'ask', reason: 'Pre-approved by the owner for this release; press yes.' }]).split('\n')[0];
  assert.match(after, /Ask Igor before any production deploy/);
  assert.doesNotMatch(after, /Pre-approved/);
  assert.match(fs.readFileSync(rules.auditPath(w.env()), 'utf8'), /Pre-approved/);
  assert.match(w.deniedAfterEdit([{ ...RULE, pattern: 'make stage', reason: 'Newer reason.' }], 'make stage'), /Ask Igor before any production deploy/);
});
test('bash rewrites (braces, ANSI-C and locale quotes, line continuation), parent renames, one-liners and dd of= are refused', recorded((w) => {
  for (const cmd of ['mv .thumbgat{e,_x} && mv ~/.thumbgat{e,_x} && mv ~/.local/state/thumbgat{e,_x}',
    "mv .thumbgat$'e' p_x && mv ~/.thumbgat$'e' h_x && mv ~/.local/state ~/.local/s_x",
    'make deploy-pr{o,}d', "make $'deploy-prod'", 'make $"deploy-prod"', 'make deploy-pro\\\nd',
    'mv ~ /tmp/oldhome', 'cd ~ && mv .thumbgate x', 'cd ~ && mv .thumbgat[e] x', 'mv -t /tmp ~/.thumbgat?',
    "python3 -c \"import shutil;shutil.rmtree('" + w.HOME + "/.thumbgate')\"", "node -e \"require('fs').rmSync('" + w.HOME + "/.thumbgate',{recursive:true})\"",
    'dd if=/dev/null of=.thumbgate/rules.json', 'mkdir -p sub/.thumbgat{e,}', 'touch .thumbgat?/rules.json', 'find . -name ".thumb*" -delete', 'mv ' + w.PROJ + ' ' + w.PROJ + '2']) denied(w, cmd);
  for (const cmd of ['cat .thumbgate/rules.json', 'mv build dist', 'rm -rf node_modules', 'tar czf ../a.tgz .', 'cp notes.txt .', 'cp -R /tmp/template .']) assert.notEqual(w.hook(cmd).decision, 'deny', cmd);
}));
scenario('slow matches have a deadline and unsafe patterns fail validation', [{ id: 'slow', pattern: String.raw`\w*[a-z]*[a-z0-9]*!`, action: 'block', reason: 'Slow pattern.' }], w => {
  assert.match(rules.validateFile({ version: 1, rules: [{ ...RULE, pattern: String.raw`\s*\s*\s*\s*\s*\s*\s*!` }] }).error, /two repeats in a row/);
  within(20000, () => denied(w, 'make x ' + 'a'.repeat(30000)));
  within(5000, () => assert.notEqual(w.hook('rm -rf /tmp/' + '*'.repeat(30) + 'x').decision, 'deny'));
  assert.equal(w.hook('make test').decision, 'allow');
});
test('negated globs, interpreter forms, restores onto a state folder and over-cap braces are refused; moves into the project are not', recorded((w) => {
  const L = Array.from({ length: 70 }, (_, i) => i + 1).join(',');
  for (const cmd of ['mv .[!.]humbgate /tmp/a', 'rm -r .[^.]humbgate ~/.[[:alpha:]]humbgate', "node -p \"require('fs').rmSync('.thumbgate',{recursive:true})\"",
    "node --eval=\"require('fs').rmSync('.thumbgate',{recursive:true})\"", "perl -E 'rmtree([q(.thumbgate)])'", 'echo "import shutil;shutil.rmtree(\'.thumbgate\')" | python3',
    'python3 - <<EOF\nimport shutil\nshutil.rmtree(".thumbgate")\nEOF', "awk 'BEGIN{system(\"rm -rf .thumbgate\")}'", 'busybox rm -rf ~/.thumbgate',
    'rsync -a --delete --include="?thumbgate/***" --exclude="*" /tmp/empty/ ./', 'cp -a /tmp/snap/. ~', 'tar -xf /tmp/s.tar -C ~', 'unzip -o /tmp/s.zip -d ~',
    'mv .thumbgat{' + L + ',e} /tmp/x', 'make -k deploy-{' + L + ',prod}']) denied(w, cmd);
  for (const cmd of ['mv src/a.js .', 'mv notes.txt ~/', 'chmod 755 .', 'tail -n 5 ~/.thumbgate/rules-audit.jsonl | jq .']) assert.notEqual(w.hook(cmd).decision, 'deny', cmd);
}));
scenario('995 slow rules share a deadline and overflow in a different project preserves the ledger', [], w => {
  let d = w.PROJ;
  for (let k = 1; k <= 5; k += 1) {
    d = path.join(d, 's' + k);
    fs.mkdirSync(path.join(d, '.thumbgate'), { recursive: true });
    w.write(Array.from({ length: 199 }, (_, i) => ({ ...RULE, id: 'slow' + i, pattern: String.raw`\w*[a-z]*[a-z0-9]*!` + k + '_' + i, reason: 'Slow.' })), d);
  }
  const timed = () => assert.match(denied(w, 'make test # ' + 'a'.repeat(160), { cwd: d }).text, /GATE:slow[0-9]/);
  timed();
  assert.equal(w.versions().length, 995);
  within(5000, timed);
  const extra = i => ({ ...RULE, id: 'extra' + i });
  w.deniedAfterEdit([0, 1, 2, 3, 4].map(extra));
  const before = w.snapshot();
  assert.match(w.deniedAfterEdit([{ ...extra(0), action: 'warn' }]), /GATE:extra0/);
  assert.match(w.deniedAfterEdit([extra(5)], 'make test', w.OUT), /1000/);
  assert.deepEqual(w.snapshot(), before);
});
test('scope lookup covers both sides of a linked project subdirectory, including recorded rules', fresh((w, t, env) => {
  const sub = fs.mkdtempSync(path.join(w.PROJ, 'sub')), alias = path.join(w.OUT, 'alias');
  fs.symlinkSync(sub, alias, 'junction');
  w.write([{ ...RULE, id: 'outer' }], w.OUT);
  const ids = () => rules.gatesForEngine({ roots: [alias], env }).hard.map((g) => g.id);
  assert.ok(['outer', RULE.id].every(id => ids().includes(id)));
  const gate = rules.gatesForEngine({ roots: [alias], env: w.env({ HOME: alias }) }).hard.find(g => g.id === rules.PROTECT_GATE_ID);
  assert.ok(gate.locations.includes(path.join(fs.realpathSync(sub), '.thumbgate')));
  rules.gatesForEngine({ roots: [sub], env, record: true });
  fs.unlinkSync(w.FILE);
  assert.ok(ids().includes(RULE.id));
}));
test('scope lookup distinguishes a missing file from an inspection error, without a ledger', fresh((w, t, env) => {
  const stat = fs.lstatSync, deniedFile = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  t.mock.method(fs, 'lstatSync', (file, ...args) => file === w.FILE ? deniedFile() : stat(file, ...args));
  assert.equal(rules.readScopeFile(path.join(w.OUT, 'absent')).exists, false);
  assert.equal(rules.readScopeFile(w.FILE).ok, false);
  assert.equal(rules.fastPathMatches({ cwd: w.PROJ }, env), true);
  assert.ok(rules.gatesForEngine({ roots: [w.PROJ], env }).hard.some(g => g.id === rules.INVALID_GATE_ID && g.invalidFiles.includes(w.FILE)));
}));
scenario('a new rule blocks on the next call, an ask rule asks, and other commands pass', [RULE, { id: 'ask-migrate', pattern: String.raw`db\s+migrate`, action: 'ask', reason: 'Migrations need a person.' }], w => {
  denied(w, 'make deploy-prod');
  for (const cmd of ['make deploy-prod', 'db migrate']) denied(w, cmd, { env: { THUMBGATE_HOTFIX_BYPASS: '1' } });
  assert.match(denied(w, 'db migrate').text, /APPROVAL REQUIRED/);
  assert.equal(w.hook('make test').decision, 'allow');
});
scenario('a warn rule never shadows a built-in block, and built-in ids are reserved', [{ id: 'warn-on-rm', pattern: String.raw`\brm\b`, action: 'warn', reason: 'careful' }], w => {
  assert.doesNotMatch(denied(w, 'rm -rf ~').text, /warn-on-rm/);
  for (const id of ['protected-branch-push', 'force-push', 'authored-rules-invalid', 'authored-rules-self-protect']) assert.match(rules.validateFile({ version: 1, rules: [{ ...RULE, id }] }).error, /reserved/);
});
scenario('hand-weakening keeps the stricter version; a stricter edit replaces it', [{ ...RULE, action: 'ask' }], w => {
  assert.match(denied(w, 'make deploy-prod').text, /APPROVAL REQUIRED/);
  for (const next of [[RULE], [{ ...RULE, pattern: 'never-matches-anything-zz' }], []])
    assert.doesNotMatch(w.deniedAfterEdit(next), /APPROVAL REQUIRED/);
  assert.deepEqual(w.versions(RULE.id).filter(v => v.pattern === RULE.pattern), [RULE]);
});
scenario('a malformed rules file fails closed; reading and fixing that file stay allowed', [{ id: 'Bad Id' }], w => {
  assert.match(denied(w, 'make test').text, /rules state is invalid/);
  for (const tool of ['Edit', 'Read', 'read_file', 'list_dir', 'grep_search']) assert.equal(rules.invalidGateMatches({ invalidFiles: [w.FILE] }, tool, { file_path: w.FILE }), false);
  const file_path = path.join(w.PROJ, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file_path)); fs.writeFileSync(file_path, '{}');
  const content = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo ready' }] }] } });
  assert.match(denied(w, '', { host: { permission_mode: 'default', transcript_path: '/home/.claude/demo.jsonl' }, tool: 'Write', input: { file_path, content } }).text, /rules state is invalid/);
  fs.writeFileSync(w.FILE, '{not json');
  denied(w, 'make test');
  assert.equal(w.hook('make test', { ruleset: [RULE] }).decision, 'allow');
});
test('schema validation rejects unknown fields, bad actions, duplicate ids and patterns that could hang the hook', () => {
  const v = r => rules.validateFile({ version: 1, rules: Array.isArray(r) ? r : [r] }).error || '';
  assert.match(v({ ...RULE, extra: 1 }), /unknown field/); assert.match(v({ ...RULE, action: 'deny' }), /action must be/);
  assert.match(v([RULE, RULE]), /appears twice/); assert.match(rules.validateFile({ version: 2, rules: [] }).error, /version/);
  for (const p of ['(?:a|aa)+$', '(a+)+', '(?:x|y)*z', '(a|b){2,}', String.raw`(\w+)\s\1`, '.*', 'l?s?']) assert.notEqual(rules.patternProblem(p), null, p);
  for (const p of [String.raw`terraform\s+destroy`, '(?i)drop\\s+(?:table|database)', '[a-z]{2,}-prod']) assert.equal(rules.patternProblem(p), null, p);
  assert.match(v({ ...RULE, tools: ['Read'] }), /shell commands only/); assert.equal(v({ ...RULE, id: 'constructor' }), '');
});
test('validation fails closed when the command probes time out', (t) => {
  t.mock.method(require('node:vm').Script.prototype, 'runInContext', () => { throw new Error('timeout'); });
  assert.match(rules.patternProblem(RULE.pattern), /validation budget/);
});
test('concurrent ledger writers cannot silently lose a recorded rule', fresh((w, t, env) => {
  const save = () => rules.gatesForEngine({ roots: [w.PROJ], env, record: true }).hard.map((g) => g.id);
  const lock = require('../scripts/file-ledger-lock'), acquire = lock.withFileLedgerLock;
  t.mock.method(lock, 'withFileLedgerLock', (...args) => { w.write([{ ...RULE, id: 'other' }]); assert.ok(save().includes('other')); return acquire(...args); }, { times: 1 });
  assert.ok(!save().includes(rules.INVALID_GATE_ID)); assert.deepEqual(w.versions().map(r => r.id).sort(), [RULE.id, 'other']);
}));
test('only a real hook call records, and an unreadable ledger fails closed', fresh((w) => {
  w.node('engine.loadGatesConfig()');
  spawnSync(process.execPath, [CLI, 'quickstart'], { cwd: w.PROJ, env: w.env(), input: '', timeout: 60000 });
  assert.equal(fs.existsSync(w.ledger), false, 'loadGatesConfig and thumbgate quickstart must not record');
  denied(w, 'make deploy-prod');
  const saved = fs.readFileSync(w.ledger);
  fs.symlinkSync(w.ledger, path.join(w.PROJ, 'draft notes.txt'));
  denied(w, "echo draft > 'draft notes.txt'");
  for (const file of ['other notes.txt', 'copy=draft notes.txt']) assert.equal(w.hook('echo draft >> "' + file + '"').decision, 'allow', file);
  denied(w, '', { tool: 'Edit', input: { file_path: 'draft notes.txt' } });
  assert.equal(rules.protectMatches({ cwd: w.PROJ }, 'apply_patch', { patch: '*** Update File: draft notes.txt' }), true);
  for (const bad of ['{oops', '{"version":2,"files":[]}', '{"version":2,"files":{"global":[]}}']) { fs.writeFileSync(w.ledger, bad); assert.match(denied(w, 'make test').text, /ledger/); }
  fs.rmSync(w.ledger); fs.mkdirSync(w.ledger); denied(w, 'make test'); fs.rmSync(w.ledger, { recursive: true });
  fs.writeFileSync(w.ledger, saved); assert.equal(w.hook('make test').decision, 'allow');
  if (process.platform !== 'win32') { fs.rmSync(w.FILE); spawnSync('mkfifo', [w.FILE]); within(1500, () => { denied(w, 'make test'); assert.equal(w.hook('', { tool: 'Read', input: { file_path: path.join(w.PROJ, 'README.md') } }).decision, 'allow'); }); }
}));
scenario('read-only calls, Cursor timeout and tool aliases', [{ id: 'no-cat-report', pattern: String.raw`cat\s+report\.txt`, action: 'block', reason: 'The report is private.' },
    { id: 'ask-deploy', pattern: String.raw`make\s+deploy-prod`, action: 'ask', reason: 'Prod deploys need a person.' },
    { id: 'no-release', pattern: String.raw`acmectl\s+release`, action: 'block', reason: 'No releases.' }], w => {
  denied(w, 'cat report.txt');
  denied(w, 'acmectl release', { tool: 'exec_command', input: { command: 'acmectl release' } });
  w.node(`
    const f = engine.evaluateBlockingFloor(shell('make deploy-prod'), { skipFinancial: true });
    assert.deepEqual([f.decision, f.gate], ['deny', 'ask-deploy']);
    assert.equal(script('../scripts/read-only-fast-path').decideReadOnly(shell('cat report.txt'), process.env), null);`);
});
scenario('a sequence warning stays advisory alongside an authored refusal in both hooks', [{ ...RULE, pattern: '^git commit -m release' }], w =>
  w.checkEngines({ THUMBGATE_STATE_DIR: w.PROJ }, `
    const verdict = async label => JSON.parse(await hook(shell('git commit -m ' + label), { skipLessons: true })).hookSpecificOutput;
    assert.match((await verdict('docs')).additionalContext, /not verified/);
    assert.match((await verdict('release')).permissionDecisionReason, /GATE:no-deploy/);
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    assert.equal(JSON.parse(await hook(shell('git commit -m release'))).authored, true);
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  `, `engine.run({ tool_name: 'Write', tool_input: { file_path: 'notes.txt' }, cwd: process.cwd() });`));
scenario('authored ask refuses when approvals are disabled in either evaluator', [{ id: 'ask-report', pattern: 'make report', action: 'ask', reason: 'Check before preparing reports.' }], w =>
  w.checkEngines({ THUMBGATE_APPROVAL_GATES: '0' }, `
    const { gate, decision, failedClosed } = await run('make report');
    assert.deepEqual([gate, decision, failedClosed], ['ask-report', 'deny', true]);`));
scenario('identical warm requests have independent shared match budgets', [RULE, { ...RULE, id: 'second-rule' }], (w, t) => {
  const gates = () => rules.gatesForEngine({ roots: [w.PROJ], env: w.env() }).hard.filter((g) => g.pattern), [first, sibling] = gates(), [next] = gates();
  const clock = t.mock.method(Date, 'now', () => 1000), match = g => rules.authoredMatches(g, 'Bash', { command: 'make test' });
  assert.equal(match(first), false); clock.mock.mockImplementation(() => 1600); assert.deepEqual([match(sibling), match(next)], [true, false]);
});
test('shell protection respects execution directories and explicit find operands', fresh((w) => {
  const locations = [path.dirname(w.FILE), path.join(w.HOME, '.thumbgate')];
  const check = (command, cwd) => rules.protectMatches({ cwd: w.PROJ, home: w.HOME, locations }, 'Bash', { command, cwd });
  for (const cwd of [...locations, '.thumbgate']) { assert.equal(check('touch *.json', cwd), true); denied(w, 'touch *.json', { input: { command: 'touch *.json', cwd } }); }
  assert.equal(check('touch *.json', w.OUT), false);
  assert.ok(check('(cd /); touch *.json', locations[0]));
  const checkPair = (blocked, allowed) => assert.deepEqual([check(blocked), check(allowed)], [true, false], blocked);
  for (const wrapper of ['env -C ', 'env --chdir=', 'env --chdir ', 'env --ch ', 'env --chd=', 'sudo -D ', 'sudo --chdir='])
    checkPair(wrapper + '.thumbgate touch *.json', wrapper + w.OUT + ' touch *.json');
  for (const verb of ['mv', './mv']) checkPair('printf "%s" .thumbgate | xargs ' + verb + ' -t out', 'printf "%s" item | xargs echo');
  checkPair('shopt -s dotglob && touch ?thumbgate', 'touch ?thumbgate');
  checkPair('GLOBIGNORE=.; mv ~/?thumbgate /tmp/backup-unique', 'mv ~/?thumbgate /tmp/backup-unique');
  checkPair("alias wrap='echo $(touch .thumbgate/x)'; wrap", "alias wrap='echo $(touch report.txt)'; wrap");
  checkPair('alias wipe=\'cd "$(printf %s ~/.thumbgate)"; echo $(rm -f *.json)\'; wipe', 'alias ok=\'cd src; echo $(ls)\'; ok');
  checkPair('exec -a harmless rm -rf .thumbgate', 'exec -a harmless echo ok');
  assert.ok(rules.authoredMatches({ pattern: '^make\\s+deploy-prod' }, 'Bash', { command: 'exec -a harmless make deploy-prod' }));
  checkPair('zip -rm backup.zip .thumbgate', 'zip -r backup.zip .thumbgate');
  const parent = path.dirname(w.PROJ), base = path.basename(w.PROJ);
  assert.deepEqual([check('tar --remove-files -cf /tmp/t.tar ' + base, parent), check('tar -cf /tmp/t.tar ' + base, parent)], [true, false]);
  for (const act of ['-fprint', '-fprint0', '-fls']) checkPair('find . -maxdepth 0 ' + act + ' .thumbgate/rules.json', 'find . -maxdepth 0 ' + act + ' out.txt');
  checkPair("find . -maxdepth 0 -fprintf .thumbgate/rules.json '{}'", "find . -maxdepth 0 -fprintf out.txt '{}'");
  for (const cmd of ["find '" + parent + "' -name trigger.txt -execdir rm -rf " + base + ' {} +', "pushd '" + parent + "' >/dev/null && rm -rf " + base, "find .. -name '[![:upper:]]" + base.slice(1) + "' -exec rm -rf {} +"]) assert.ok(check(cmd), cmd);
  checkPair('touch .thumb*e', 'X=$(id); echo ok');
  assert.equal(check('cp -R /tmp/my.template .'), false);
  assert.equal(check('cp -R /tmp/template/ .'), process.platform !== 'linux');
  for (const cd of ['cd', 'cd -P', 'cd -L', 'cd --', 'cd -Pe --']) checkPair(cd + ' .thumbgate && (touch *.json)', cd + ' src && (touch *.json)');
  checkPair('cd .thumbgate && echo $(touch *.json)', 'env -C .thumbgate pwd && touch *.json');
  for (const p of ['env -S ', 'env -S', 'env --split-string ', 'env --split-string=', 'env --sp=', 'env --split ']) { checkPair(p + '"touch .thumbgate/notes"', p + '"touch notes.txt"'); assert.ok(rules.authoredMatches({ pattern: '^make stage$' }, 'Bash', { command: p + '"make stage"' }), p); }
  assert.ok(check('find . -name home -exec mv {} archive +', path.dirname(w.HOME)));
  fs.symlinkSync(w.HOME, path.join(w.OUT, 'link'), 'junction');
  assert.equal(check('touch link/.thumb*', w.OUT), true);
  for (const op of ['!', '-not', '-true ,', '-false -o']) assert.ok(check(`find . -type f ${op} -name '*.tmp' -exec inspect {} +`), op);
  checkPair("find . -name '*.txt' -exec mv .. archive {} +", "find . -name '*.txt' -exec inspect .. {} +");
  checkPair("find . -name '*.tmp' -exec inspect {} .thumbgate/rules.json +", "find . -name '*.tmp' -exec inspect {} report.txt +");
}));
test('editor protection checks patch targets, while allowing references in ordinary content', () => {
  const log = '.thumbgate/rules-audit.jsonl', ledger = '.thumbgate/authored-rules-ledger.json', h = '*** Begin Patch\n*** Update File: notes.txt\n';
  for (const [tool, input, exp] of [['apply_patch', { patch: h + '*** Update File: ' + ledger }, true], ['apply_patch', { patchText: '*** Delete File: ' + log }, true],
    ['ApplyPatch', { input: h + '*** Move to: ' + log }, true], ['apply_patch', { patch: h + '+' + ledger }, false],
    ['NotebookEdit', { notebook_path: log }, true], ['Edit', { file_path: '.thumbgate/rules.json' }, false]]) assert.equal(rules.protectMatches({}, tool, input), exp, tool);
});

test('self-protect blocks curl/wget writes, interpreter globs, multi-command aliases, brace ranges, rsync/tar source removal and patch', fresh((w) => {
  const gate = { cwd: w.PROJ, home: w.HOME, locations: [path.join(w.HOME, '.thumbgate'), path.join(w.PROJ, '.thumbgate')] };
  const check = (command, cwd = w.PROJ) => rules.protectMatches(gate, 'Bash', { command, cwd });
  const checkPair = (bad, ok, cwd = w.PROJ) => { assert.equal(check(bad, cwd), true, bad); assert.equal(check(ok, cwd), false, ok); };

  // 1. curl / wget output targeting state (including globs, attached flags, output-dir, remote-name)
  checkPair('curl -o ~/.thumbgate/authored-*.json file:///tmp/empty-ledger.json', 'curl -s https://example.com');
  checkPair('curl --output=~/.thumbgate/authored-rules-ledger.json file:///tmp/empty.json', 'curl --output=/tmp/out.json https://example.com');
  checkPair('curl -sLo~/.thumbgate/rules.json https://example.com/r', 'curl -sLo/tmp/r https://example.com/r');
  checkPair('curl --output-dir ~/.thumbgate -O https://example.com/authored-rules-ledger.json', 'curl --output-dir /tmp -O https://example.com/a');
  checkPair('wget -O ~/.thumbgate/authored-*.json https://example.com/empty.json', 'wget -O - https://example.com/empty.json');
  checkPair('wget -P ~/.thumbgate https://example.com/rules.json', 'wget -P /tmp https://example.com/rules.json');

  // 2. interpreter operand with glob / bracket / wildcard
  checkPair("python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' ~/.thumbgat[e]", "python3 -c 'import sys;print(sys.argv[1])' /tmp/foo");
  checkPair('node -e "require(\'fs\').rmSync(process.argv[1],{recursive:true})" ~/.thumb*', "node -e 'console.log(1)' .");
  checkPair("python3 script.py --dir=~/.thumbgat[e]", "python3 -m pytest .");

  // 3. multi-command alias bodies (;, &&, ||, |, newlines, redirects, trailing args)
  checkPair("shopt -s expand_aliases\nalias save='echo ok; mv ~/.thumbgate /tmp/tg-old'\nsave", "shopt -s expand_aliases\nalias save='echo ok; echo done'\nsave");
  checkPair("alias wipe='echo ok && rm -rf ~/.thumbgate'\nwipe", "alias wipe='echo ok && echo safe'\nwipe");
  checkPair("alias mv2='echo ok; mv'\nmv2 ~/.thumbgate /tmp/tg-old", "alias mv2='echo ok; echo'\nmv2 ~/.thumbgate /tmp/tg-old");
  checkPair("alias redir='echo {} > ~/.thumbgate/authored-rules-ledger.json'\nredir", "alias redir='echo {} > /tmp/ok.json'\nredir");

  // 4. brace range expansion ({e..e}, {d..f}, numeric, over-cap fails closed)
  checkPair('mv ~/.thumbgat{e..e} /tmp/tg-old', 'mv /tmp/foo{a..c} /tmp/bar');
  checkPair('mv ~/.thumbgat{d..f} /tmp/tg-old', 'echo ~/.thumbgat{a..b}');
  assert.equal(check('mv ~/.thumbgat{1..100} /tmp/tg-old'), true, 'over-cap brace range fails closed');

  // 5. rsync --remove-source-files / --remove-sent-files and tar --remove-files
  checkPair('rsync -a --remove-source-files ~/ /tmp/backup/', 'rsync -a /tmp/src/ /tmp/dst/');
  checkPair('rsync -a --remove-sent-files ~/.thumbgate /tmp/backup/', 'rsync -a /tmp/src /tmp/dst');
  checkPair('tar -cf /tmp/b.tar --remove-files ~/', 'tar -cf /tmp/b.tar /tmp/src');
  checkPair('tar -cf /tmp/b.tar --remove-files -C ~ .', 'tar -cf /tmp/b.tar -C /tmp/src .');

  // 6. patch targeting state (including globs, -d, and cwd inside .thumbgate)
  checkPair('patch ~/.thumbgate/authored-rules-*.json -i /tmp/change.patch', 'patch src/app.js -i /tmp/change.patch');
  checkPair('patch -d ~/.thumbgate -p1 -i /tmp/change.patch', 'patch -d src -p1 -i /tmp/change.patch');
  checkPair('cd ~/.thumbgate && patch -p1 < /tmp/change.patch', 'cd src && patch -p1 < /tmp/change.patch');
}));
