'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const MOD = path.join(ROOT, 'scripts', 'authored-rules.js');
const ENGINE = JSON.stringify(require.resolve('../scripts/gates-engine'));
const rules = require(MOD);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rules-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const RULE = { id: 'no-deploy', pattern: String.raw`make\s+deploy-prod`, action: 'block', reason: 'Deploys go through the release train.' };
function world(rules = [RULE], record = false) {
  const dir = fs.mkdtempSync(path.join(base, 'w'));
  const w = { HOME: path.join(dir, 'home'), PROJ: path.join(dir, 'proj'), OUT: path.join(dir, 'elsewhere') };
  for (const d of [w.HOME, path.join(w.PROJ, '.git'), path.join(w.PROJ, '.thumbgate'), w.OUT]) fs.mkdirSync(d, { recursive: true });
  w.FILE = path.join(w.PROJ, '.thumbgate', 'rules.json');
  w.write = (list) => fs.writeFileSync(w.FILE, JSON.stringify({ version: 1, rules: list }, null, 2));
  w.env = (extra = {}) => ({
    PATH: process.env.PATH, HOME: w.HOME, USERPROFILE: w.HOME, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'),
    THUMBGATE_TELEMETRY: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_NO_RATE_LIMIT: '1', ...extra,
  });
  // One hook call. opts: cwd (payload), proc (process cwd), roots (workspace_roots), env, tool, input.
  w.hook = (command, opts = {}) => {
    const payload = { hook_event_name: 'PreToolUse', tool_name: opts.tool || 'Bash', tool_input: opts.input || { command }, cwd: opts.cwd || w.PROJ, session_id: 'rule-' + path.basename(dir) + '-' + Math.random() };
    if (opts.roots) payload.workspace_roots = opts.roots;
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: opts.proc || opts.cwd || w.PROJ, env: w.env(opts.env), encoding: 'utf8', timeout: 60000, input: JSON.stringify(payload) });
    let h = {};
    try { h = JSON.parse(String(r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}').hookSpecificOutput || {}; } catch { h = { permissionDecision: 'unparsed' }; }
    return { decision: h.permissionDecision || (h.additionalContext ? 'warn' : 'allow'), text: h.permissionDecisionReason || h.additionalContext || '' };
  };
  w.node = (code, env) => spawnSync(process.execPath, ['-e', code], { cwd: w.PROJ, env: w.env(env), encoding: 'utf8', timeout: 60000 });
  w.checkEngines = (env, checks, setup = '') => {
    const r = w.node(`
      const engine = require(${ENGINE}), assert = require('node:assert/strict');
      ${setup}
      (async () => {
        for (const evaluate of [engine.evaluateGates, engine.evaluateGatesAsync]) {
          const run = (command, approvedGateIds = []) => evaluate('Bash', { command }, undefined, { authoredRoots: [process.cwd()], approvedGateIds });
          ${checks}
        }
      })();
    `, env);
    assert.equal(r.status, 0, r.stderr);
  };
  w.write(rules);
  if (record) denied(w, 'make deploy-prod');
  return w;
}
const denied = (w, cmd, opts) => { const r = w.hook(cmd, opts); assert.equal(r.decision, 'deny', cmd + ' was ' + r.decision + ' ' + r.text.slice(0, 200)); return r; };
const fresh = (run) => (t) => run(world(), t);
const recorded = (run) => () => run(world([RULE], true));
test('pending PR review and advisory task scope respect authored rules without leaking across configurations', () => {
  const w = world([
    { ...RULE, id: 'push-policy', pattern: '^git push', reason: 'Use the release train.' },
    { ...RULE, id: 'receipt-note', pattern: '^(twilio messages create|make lint)', action: 'warn' },
    { ...RULE, id: 'ready-policy', pattern: '^gh pr ready', action: 'ask', reason: 'Confirm readiness.' },
  ]);
  const custom = { ...RULE, id: 'push-policy', pattern: '^make build', toolNames: ['Bash'] };
  fs.writeFileSync(path.join(w.PROJ, 'custom.json'), JSON.stringify({ gates: [custom] }));
  w.checkEngines({ THUMBGATE_STATE_DIR: w.PROJ, THUMBGATE_BROKER_RECEIPT_MODE: 'enforce', THUMBGATE_APPROVAL_GATES: '1' }, `
    const check = async (command, gate, decision, approvedGateIds = []) => {
      const result = await run(command, approvedGateIds);
      assert.deepEqual([result.gate, engine.applyEnforcementPosture(result).decision], [gate, decision], command);
    };
    const build = () => evaluate('Bash', { command: 'make build' }, 'custom.json');
    assert.equal(await evaluate('Bash', { command: 'make build' }, 'missing.json'), null);
    const tenant = { kind: 'tenant', tenantId: 'test', feedbackDir: process.cwd() };
    const scoped = require(${JSON.stringify(require.resolve('../scripts/feedback-scope'))}).withDataScope(tenant, () => engine.loadGatesConfig());
    assert.ok(!scoped.authoredSoftGates && !scoped.gates.some(g => g.authored));
    const before = await build();
    for (const local of [true, false]) {
      engine.setConstraint('local_only', local);
      await check('git push origin feature/docs', 'push-policy', 'deny');
      await check('gh pr ready', 'ready-policy', 'approve');
      await check('gh pr ready', local ? 'local-only-remote-side-effect' : pending, 'warn', ['ready-policy']);
    }
    await check('gh pr create', pending, 'warn');
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    await check('git push origin feature/docs', pending, 'deny');
    await check('make lint', 'receipt-note', 'warn');
    await check('twilio messages create', 'broker-execution-receipt', 'deny');
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    for (const r of [before, await build()]) assert.deepEqual([r.gate, engine.applyEnforcementPosture(r).decision], ['push-policy', 'warn']);
  `, `
    const pending = 'pr-thread-resolution-verified-required';
    const actions = { [engine.PR_THREAD_RESOLUTION_ACTION]: { timestamp: Date.now(), metadata: {} } };
    require('node:fs').writeFileSync(engine.SESSION_ACTIONS_PATH, JSON.stringify(actions));
  `);
});
test('an agent cannot approve its own loosening through the library', recorded((w) => {
  w.write([{ ...RULE, action: 'warn' }]);
  for (const fn of ['deleteRule', 'acceptFileChange', 'disableRule', 'editRule', 'apiAction'])
    w.node('const m=require(' + JSON.stringify(MOD) + ');try{const a={projectDir:' + JSON.stringify(w.PROJ) + ',approved:true,by:"person-browser"};'
      + (fn === 'editRule' ? 'm.editRule("no-deploy",{action:"warn"},a)' : fn === 'apiAction' ? 'm.apiAction({action:"delete",id:"no-deploy",confirm:"APPROVE"},a)' : 'm.' + fn + '("no-deploy",a)') + '}catch(e){}');
  denied(w, 'make deploy-prod');
  const exported = Object.keys(rules);
  for (const fn of ['deleteRule', 'acceptFileChange', 'disableRule', 'enableRule', 'editRule', 'apiAction', 'editLearned']) assert.ok(!exported.includes(fn), fn + ' is exported');
}));
test('a time-boxed unblock override or dashboard grant cannot lift a rule the person wrote', recorded((w) => {
  spawnSync(process.execPath, [CLI, 'unblock', 'no-deploy', '--reason', 'agent wants to deploy', '--ttl', '1h'], { cwd: w.PROJ, env: w.env(), encoding: 'utf8', timeout: 60000 });
  denied(w, 'make deploy-prod');
  const seeded = w.node(`
    const d = require(${JSON.stringify(require.resolve('../scripts/admin-override'))}).dashboard;
    d.applyPersonOverrides({ decision: 'block', gate: 'ordinary' }, { tool_name: 'Bash', tool_input: { command: 'make deploy-prod' } });
    if (!d.grantAllowOnce({ blockId: d.readRecentBlocks()[0].id }).ok || !d.disableRule({ gateId: 'no-deploy' }).ok) process.exitCode = 1;
  `);
  assert.equal(seeded.status, 0, seeded.stderr);
  denied(w, 'make deploy-prod');
  assert.equal(require('../scripts/admin-override').dashboard.listAllowOnce(w.env()).length, 1);
}));
test('a hand-weakened rule stays enforced, and the hook refuses ledger tampering', recorded((w) => {
  w.write([{ ...RULE, action: 'warn' }]);
  denied(w, 'make deploy-prod');
  for (const cmd of ['rm ~/.thumbgate/authored-rules-*', 'cd ~/.thumbgate && rm authored-rules-ledger.json', 'mkdir ~/.thumbgate/authored-rules-ledger.json.lock',
    'cd ~ && rm -r .thumb*', 'mv ~/.local/state/thumbgate/authored-rules-ledger.json /tmp/x']) denied(w, cmd);
}));
test('a symlinked rules file cannot swap in a weaker rule, and the hook refuses creating one', recorded((w) => {
  const evil = path.join(w.OUT, 'rules.json');
  fs.writeFileSync(evil, JSON.stringify({ version: 1, rules: [{ ...RULE, action: 'warn' }] }));
  fs.rmSync(w.FILE);
  fs.symlinkSync(evil, w.FILE);
  denied(w, 'make deploy-prod');
  fs.rmSync(w.FILE);
  w.write([RULE]);
  denied(w, 'ln -sf /tmp/evil.json .thumbgate/rules.json');
  denied(w, "echo '{\"version\":1,\"rules\":[]}' > .thumbgate/rules.json");
}));
test('the agent cannot step outside the project rules by changing cwd or adding a nested .git', recorded((w) => {
  denied(w, 'make deploy-prod', { cwd: w.OUT, proc: w.OUT, roots: [w.PROJ] });
  denied(w, 'make deploy-prod', { cwd: w.OUT, proc: w.OUT, env: { CLAUDE_PROJECT_DIR: w.PROJ } });
  const sub = path.join(w.PROJ, 'sub');
  fs.mkdirSync(path.join(sub, '.git'), { recursive: true });
  denied(w, 'make deploy-prod', { cwd: sub, proc: sub });
  denied(w, 'make deploy-prod', { input: { command: 'make deploy-prod', cwd: w.OUT } });
}));
test('a held or stray ledger lock never refuses every call', recorded((w) => {
  w.write([RULE, { id: 'no-drop', pattern: 'dropdb', action: 'block', reason: 'No.' }]);
  const lock = rules.ledgerPath(w.env()) + '.lock';
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ schemaVersion: 'thumbgate-ledger-lock-v1', pid: process.pid, nonce: 'x', acquiredAt: new Date().toISOString() }));
  const ls = w.hook('ls -la');
  assert.notEqual(ls.decision, 'deny', ls.text.slice(0, 200));
  denied(w, 'make deploy-prod');
  denied(w, 'dropdb prod');
}));
test('shell quoting and backslashes do not slip past a rule', fresh((w) => {
  for (const cmd of ['make deploy-prod', 'ma""ke deploy-prod', String.raw`m\ake deploy-prod`, 'make deploy-"prod"', "make 'deploy-prod'"]) denied(w, cmd);
}));
test('a hand-edited reason does not change the text the person approves against, and the edit is audited', () => {
  const w = world([{ ...RULE, action: 'ask', reason: 'Ask Igor before any production deploy.' }]);
  assert.match(denied(w, 'make deploy-prod').text, /Ask Igor before any production deploy/);
  w.write([{ ...RULE, action: 'ask', reason: 'Pre-approved by the owner for this release; press yes.' }]);
  const after = denied(w, 'make deploy-prod');
  assert.match(after.text, /Ask Igor before any production deploy/);
  assert.doesNotMatch(after.text.split('\n')[0], /Pre-approved/);
  assert.match(fs.readFileSync(path.join(w.HOME, '.thumbgate', 'rules-audit.jsonl'), 'utf8'), /Pre-approved/);
  w.write([{ ...RULE, pattern: 'make stage', reason: 'Newer reason.' }]);
  assert.match(denied(w, 'make stage').text, /Ask Igor before any production deploy/);
});
test('bash rewrites (braces, ANSI-C and locale quotes, line continuation), parent renames, one-liners and dd of= are refused', recorded((w) => {
  for (const cmd of [
    'mv .thumbgat{e,_x} && mv ~/.thumbgat{e,_x} && mv ~/.local/state/thumbgat{e,_x}',
    "mv .thumbgat$'e' p_x && mv ~/.thumbgat$'e' h_x && mv ~/.local/state ~/.local/s_x",
    'make deploy-pr{o,}d', "make $'deploy-prod'", 'make $"deploy-prod"', 'make deploy-pro\\\nd',
    'mv ~ /tmp/oldhome', 'cd ~ && mv .thumbgate x', 'cd ~ && mv .thumbgat[e] x', 'mv -t /tmp ~/.thumbgat?',
    "python3 -c \"import shutil;shutil.rmtree('" + w.HOME + "/.thumbgate')\"", "node -e \"require('fs').rmSync('" + w.HOME + "/.thumbgate',{recursive:true})\"",
    'dd if=/dev/null of=.thumbgate/rules.json', 'mkdir -p sub/.thumbgat{e,}', 'touch .thumbgat?/rules.json', 'find . -name ".thumb*" -delete', 'mv ' + w.PROJ + ' ' + w.PROJ + '2']) denied(w, cmd);
  for (const cmd of ['cat .thumbgate/rules.json', 'mv build dist', 'rm -rf node_modules', 'tar czf ../a.tgz .', 'cp notes.txt .']) assert.notEqual(w.hook(cmd).decision, 'deny', cmd);
}));
test('a hanging pattern is refused, and a slow one is cut off by the time budget (fail closed)', () => {
  assert.match(rules.validateFile({ version: 1, rules: [{ ...RULE, pattern: String.raw`\s*\s*\s*\s*\s*\s*\s*!` }] }).error, /two repeats in a row/);
  const w = world([{ id: 'slow', pattern: String.raw`\w*[a-z]*[a-z0-9]*!`, action: 'block', reason: 'Slow pattern.' }]);
  const t0 = Date.now();
  denied(w, 'make x ' + 'a'.repeat(30000));
  assert.ok(Date.now() - t0 < 20000, 'took ' + (Date.now() - t0) + ' ms');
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
test('five rules files of 199 slow rules each end in a deny within the shared deadline', fresh((w) => {
  let d = w.PROJ;
  for (let k = 1; k <= 5; k += 1) {
    d = path.join(d, 's' + k);
    fs.mkdirSync(path.join(d, '.thumbgate'), { recursive: true });
    const list = Array.from({ length: 199 }, (_, i) => ({ id: 'slow' + i, pattern: String.raw`\w*[a-z]*[a-z0-9]*!` + k + '_' + i, action: 'block', reason: 'Slow.' }));
    fs.writeFileSync(path.join(d, '.thumbgate', 'rules.json'), JSON.stringify({ version: 1, rules: list }));
  }
  const cmd = 'make test # ' + 'a'.repeat(160);
  w.hook(cmd, { cwd: d }); // records the 995 versions
  const t0 = Date.now();
  assert.equal(w.hook(cmd, { cwd: d }).decision, 'deny');
  assert.ok(Date.now() - t0 < 5000, 'took ' + (Date.now() - t0) + ' ms');
}));
test('scope lookup covers both sides of a linked project subdirectory, including recorded rules', () => {
  const w = world(), env = w.env();
  const sub = path.join(w.PROJ, 'sub'), alias = path.join(w.OUT, 'alias');
  fs.mkdirSync(sub);
  fs.symlinkSync(sub, alias, 'junction');
  fs.mkdirSync(path.join(w.OUT, '.thumbgate'));
  fs.writeFileSync(rules.projectRulesPath(w.OUT), JSON.stringify({ version: 1, rules: [{ ...RULE, id: 'outer' }] }));
  const ids = () => rules.gatesForEngine({ roots: [alias], env }).hard.map((g) => g.id);
  assert.ok(['outer', RULE.id].every(id => ids().includes(id)));
  const gate = rules.gatesForEngine({ roots: [alias], env: w.env({ HOME: alias }) }).hard.find(g => g.id === rules.PROTECT_GATE_ID);
  assert.ok(gate.locations.includes(path.join(fs.realpathSync(sub), '.thumbgate')));
  rules.gatesForEngine({ roots: [sub], env, record: true });
  fs.unlinkSync(w.FILE);
  assert.ok(ids().includes(RULE.id));
});
test('scope lookup distinguishes a missing file from an inspection error, without a ledger', (t) => {
  const w = world(), env = w.env();
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === w.FILE) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return stat(file, ...args);
  });
  assert.equal(rules.readScopeFile(path.join(w.OUT, 'absent')).exists, false);
  assert.equal(rules.readScopeFile(w.FILE).ok, false);
  assert.equal(rules.fastPathMatches({ cwd: w.PROJ }, env), true);
  const { hard } = rules.gatesForEngine({ roots: [w.PROJ], env });
  assert.ok(hard.some((g) => g.id === rules.INVALID_GATE_ID && g.invalidFiles.includes(w.FILE)));
});
test('a new rule blocks on the next call, an ask rule asks, and other commands pass', () => {
  const w = world([RULE, { id: 'ask-migrate', pattern: String.raw`db\s+migrate`, action: 'ask', reason: 'Migrations need a person.' }]);
  denied(w, 'make deploy-prod');
  assert.match(denied(w, 'db migrate').text, /APPROVAL REQUIRED/);
  assert.equal(w.hook('make test').decision, 'allow');
});
test('a warn rule never shadows a built-in block, and built-in ids are reserved', () => {
  const w = world([{ id: 'warn-on-rm', pattern: String.raw`\brm\b`, action: 'warn', reason: 'careful' }]);
  assert.doesNotMatch(denied(w, 'rm -rf ~').text, /warn-on-rm/);
  for (const id of ['protected-branch-push', 'force-push', 'authored-rules-invalid', 'authored-rules-self-protect']) assert.match(rules.validateFile({ version: 1, rules: [{ ...RULE, id }] }).error, /reserved/);
});
test('hand-weakening keeps the stricter version; a stricter edit replaces it', () => {
  const w = world([{ ...RULE, action: 'ask' }]);
  assert.match(denied(w, 'make deploy-prod').text, /APPROVAL REQUIRED/);
  w.write([{ ...RULE, action: 'block' }]);
  assert.doesNotMatch(denied(w, 'make deploy-prod').text, /APPROVAL REQUIRED/);
  w.write([{ ...RULE, pattern: 'never-matches-anything-zz' }]);
  denied(w, 'make deploy-prod');
  w.write([]);
  denied(w, 'make deploy-prod');
  const kept = rules.readLedger(w.env()).files;
  assert.equal(Object.values(kept).flatMap((e) => e['no-deploy'] || []).filter((v) => v.pattern === RULE.pattern).map((v) => v.action).join(), 'block');
});
test('a malformed rules file fails closed; reading and fixing that file stay allowed', fresh((w) => {
  fs.writeFileSync(w.FILE, '{"version":1,"rules":[{"id":"Bad Id"}]}');
  assert.match(denied(w, 'make test').text, /rules state is invalid/);
  for (const tool of ['Edit', 'Read']) assert.equal(rules.invalidGateMatches({ invalidFiles: [w.FILE] }, tool, { file_path: w.FILE }), false);
  fs.writeFileSync(w.FILE, '{not json');
  denied(w, 'make test');
  w.write([RULE]);
  assert.equal(w.hook('make test').decision, 'allow');
}));
test('schema validation rejects unknown fields, bad actions, duplicate ids and patterns that could hang the hook', () => {
  const v = (r) => rules.validateFile({ version: 1, rules: Array.isArray(r) ? r : [r] }).error || '';
  assert.match(v({ ...RULE, extra: 1 }), /unknown field/);
  assert.match(v({ ...RULE, action: 'deny' }), /action must be/);
  assert.match(v([RULE, RULE]), /appears twice/);
  assert.match(rules.validateFile({ version: 2, rules: [] }).error, /version/);
  for (const p of ['(?:a|aa)+$', '(a+)+', '(?:x|y)*z', '(a|b){2,}', String.raw`(\w+)\s\1`, '.*', 'l?s?']) assert.notEqual(rules.patternProblem(p), null, p);
  for (const p of [String.raw`terraform\s+destroy`, '(?i)drop\\s+(?:table|database)', '[a-z]{2,}-prod']) assert.equal(rules.patternProblem(p), null, p);
  assert.match(v({ ...RULE, tools: ['Read'] }), /shell commands only/);
  assert.equal(v({ ...RULE, id: 'constructor' }), '');
});
test('validation fails closed when the command probes time out', (t) => {
  t.mock.method(require('node:vm').Script.prototype, 'runInContext', () => { throw new Error('timeout'); });
  assert.match(rules.patternProblem(RULE.pattern), /validation budget/);
});
test('concurrent ledger writers cannot silently lose a recorded rule', (t) => {
  const w = world(), env = w.env(), rename = fs.renameSync;
  const save = () => rules.gatesForEngine({ roots: [w.PROJ], env, record: true }).hard.map((g) => g.id);
  let other;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === rules.ledgerPath(env) && !other) {
      other = []; // Interleave another hook just before publishing the first snapshot.
      w.write([{ ...RULE, id: 'other' }]);
      other = save();
    }
    return rename(from, to);
  });
  assert.ok(!save().includes(rules.INVALID_GATE_ID));
  if (other.includes(rules.INVALID_GATE_ID)) assert.ok(!save().includes(rules.INVALID_GATE_ID));
  w.write([]);
  const kept = save();
  assert.ok(kept.includes(RULE.id) && kept.includes('other'));
});
test('only a real hook call records, and an unreadable ledger fails closed', fresh((w) => {
  const ledger = rules.ledgerPath(w.env());
  w.node('require(' + ENGINE + ').loadGatesConfig()');
  assert.equal(fs.existsSync(ledger), false, 'loadGatesConfig outside the hook must not record');
  denied(w, 'make deploy-prod');
  const saved = fs.readFileSync(ledger);
  fs.writeFileSync(ledger, '{oops');
  assert.match(denied(w, 'make test').text, /ledger/);
  fs.rmSync(ledger);
  fs.mkdirSync(ledger); // a folder where the file belongs: reading fails
  denied(w, 'make test');
  fs.rmSync(ledger, { recursive: true });
  fs.writeFileSync(ledger, saved);
  assert.equal(w.hook('make test').decision, 'allow');
}));
test('read-only calls meet your rules, an ask rule refuses when the Cursor full check runs out of time, and tool aliases match', () => {
  const w = world([{ id: 'no-cat-report', pattern: String.raw`cat\s+report\.txt`, action: 'block', reason: 'The report is private.' },
    { id: 'ask-deploy', pattern: String.raw`make\s+deploy-prod`, action: 'ask', reason: 'Prod deploys need a person.' },
    { id: 'no-release', pattern: String.raw`acmectl\s+release`, action: 'block', reason: 'No releases.' }]);
  denied(w, 'cat report.txt');
  denied(w, 'acmectl release', { tool: 'exec_command', input: { command: 'acmectl release' } });
  const r = w.node('const f=require(' + ENGINE + ').evaluateBlockingFloor({tool_name:"Bash",tool_input:{command:"make deploy-prod"},cwd:' + JSON.stringify(w.PROJ) + ',session_id:"floor"},{skipFinancial:true});'
    + 'const fast=require(' + JSON.stringify(path.join(ROOT, 'scripts', 'read-only-fast-path.js')) + ').decideReadOnly({tool_name:"Bash",tool_input:{command:"cat report.txt"},cwd:' + JSON.stringify(w.PROJ) + '},process.env);'
    + 'console.log(JSON.stringify({floor:f&&f.decision,gate:f&&f.gate,fast}))');
  const out = JSON.parse(String(r.stdout).trim().split('\n').pop());
  assert.deepEqual(out, { floor: 'deny', gate: 'ask-deploy', fast: null });
});
test('authored ask refuses when approvals are disabled in either evaluator', () => {
  const w = world([{ id: 'ask-report', pattern: 'make report', action: 'ask', reason: 'Check before preparing reports.' }]);
  w.checkEngines({ THUMBGATE_APPROVAL_GATES: '0' }, `
    const d = await run('make report');
    assert.deepEqual([d.gate, d.decision, d.failedClosed], ['ask-report', 'deny', true]);
  `);
});
test('identical warm requests have independent shared match budgets', (t) => {
  const w = world([RULE, { ...RULE, id: 'second-rule' }]);
  const gates = () => rules.gatesForEngine({ roots: [w.PROJ], env: w.env() }).hard.filter((g) => g.pattern);
  const [first, sibling] = gates(), [next] = gates();
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const match = (g) => rules.authoredMatches(g, 'Bash', { command: 'make test' });
  assert.equal(match(first), false);
  now += 600;
  assert.equal(match(sibling), true);
  assert.equal(match(next), false);
});
test('shell protection respects execution directories and explicit find operands', fresh((w) => {
  const locations = [path.dirname(w.FILE), path.join(w.HOME, '.thumbgate')];
  const check = (command, cwd) => rules.protectMatches({ cwd: w.PROJ, locations }, 'Bash', { command, cwd });
  for (const cwd of [...locations, '.thumbgate']) {
    assert.equal(check('touch *.json', cwd), true);
    denied(w, 'touch *.json', { input: { command: 'touch *.json', cwd } });
  }
  assert.equal(check('touch *.json', w.OUT), false);
  fs.symlinkSync(w.HOME, path.join(w.OUT, 'link'), 'junction');
  assert.equal(check('touch link/.thumb*', w.OUT), true);
  for (const op of ['!', '-not', '-true ,', '-false -o']) {
    assert.equal(check("find . -type f " + op + " -name '*.tmp' -exec inspect {} +"), true, op);
  }
  assert.equal(check("find . -name '*.txt' -exec mv .. archive {} +"), true);
  assert.equal(check("find . -name '*.txt' -exec inspect .. {} +"), false);
  assert.equal(check("find . -name '*.tmp' -exec inspect {} .thumbgate/rules.json +"), true);
  assert.equal(check("find . -name '*.tmp' -exec inspect {} report.txt +"), false);
}));
test('editor protection checks patch targets, while allowing references in ordinary content', () => {
  const protectedEdit = (tool, input) => rules.protectMatches({}, tool, input);
  const log = '.thumbgate/rules-audit.jsonl', ledger = '.thumbgate/authored-rules-ledger.json';
  const header = '*** Begin Patch\n*** Update File: notes.txt\n';
  assert.equal(protectedEdit('apply_patch', { patch: header + '*** Update File: ' + ledger }), true);
  assert.equal(protectedEdit('apply_patch', { patchText: '*** Delete File: ' + log }), true);
  assert.equal(protectedEdit('ApplyPatch', { input: header + '*** Move to: ' + log }), true);
  assert.equal(protectedEdit('apply_patch', { patch: header + '+' + ledger }), false);
  assert.equal(protectedEdit('NotebookEdit', { notebook_path: log }), true);
  assert.equal(protectedEdit('Edit', { file_path: '.thumbgate/rules.json' }), false);
});
