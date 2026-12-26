'use strict';

// thumbgate adr-check: architecture decision records -> commands a decision forbids -> what the pre-action
// check would do (block, ask a person, warn, or no check). Read-only. Idea from InfoQ's December 2026
// Software Architects' Newsletter: translate architectural decisions into automated checks, and establish
// where human oversight belongs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const adr = require('../scripts/adr-check');
const BT = String.fromCharCode(96);
const c = (s) => BT + s + BT;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-check-test-'));
  const adrs = path.join(dir, 'docs', 'adr');
  fs.mkdirSync(adrs, { recursive: true });
  fs.writeFileSync(path.join(adrs, '0001-history.md'), [
    '# 1. Protect shared history', '', '## Status', 'Accepted', '', '## Context',
    'Someone once ran ' + c('npm publish') + ' by hand.', '', '## Decision',
    'Agents must never run ' + c('git push --force') + ' or ' + c('git push -f') + '. Use ' + c('git revert') + ' instead.', '',
    '## Consequences', 'Do not run ' + c('docker system prune -af') + ' either.', '',
  ].join('\n'));
  fs.writeFileSync(path.join(adrs, '0002-releases.md'), [
    '# 2. Releases and data', '', 'Status: Accepted', '', '## Decision Outcome',
    'Do not run ' + c('npm publish') + ' from an agent.', '', '- Never run ' + c('rm -rf node_modules') + '.',
    '- ' + c('DROP TABLE users') + ' is forbidden.', '- Agents must not run ' + c('psql') + ' against production.',
    '- Never edit ' + c('config/prod.json') + ' or set ' + c('API_KEY') + '.', '',
  ].join('\n'));
  fs.writeFileSync(path.join(adrs, '0003-old.md'), '# 3. Old\n\n## Status\nSuperseded\n\n## Decision\nNever run ' + c('git reset --hard') + '.\n');
  fs.writeFileSync(path.join(adrs, 'README.md'), '# ADRs\n');
  return dir;
}

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      if (name === '.git') continue;
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(path.relative(dir, p) + ':' + st.size);
    }
  };
  walk(dir);
  return out;
}

test('reads only the Decision section, only prohibition sentences, and skips README and superseded records', () => {
  const dir = fixture();
  try {
    const result = adr.runAdrCheck({ projectDir: dir });
    assert.equal(result.ok, true);
    assert.equal(result.adrCount, 3);
    const byCmd = Object.fromEntries(result.rows.filter((r) => r.command).map((r) => [r.command, r.verdict]));
    assert.deepEqual(Object.keys(byCmd).sort(), ['DROP TABLE users', 'git push --force', 'git push -f', 'npm publish', 'psql', 'rm -rf node_modules'].sort());
    assert.equal(byCmd['git push --force'], 'block');
    assert.equal(byCmd['git push -f'], 'block');
    assert.equal(byCmd['npm publish'], 'ask');
    assert.equal(byCmd['DROP TABLE users'], 'block');
    assert.equal(byCmd['psql'], 'no check');
    assert.ok(!('git revert' in byCmd), 'the recommended alternative is not a forbidden command');
    assert.ok(!('docker system prune -af' in byCmd), 'Consequences are not the decision');
    assert.ok(result.rows.some((r) => r.file.endsWith('0003-old.md') && r.verdict === 'skipped'));
    const all = adr.runAdrCheck({ projectDir: dir, includeInactive: true });
    assert.ok(all.rows.some((r) => r.command === 'git reset --hard' && r.verdict === 'block'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prose in backticks is not mistaken for a command', () => {
  const text = 'A central ' + c('allow') + ' can never override a local hard ' + c('deny') + '. Never change ' + c('scripts/x.js') + ' or ' + c('cli_limit_hit') + '. Never run ' + c('psql') + '.';
  assert.deepEqual(adr.forbiddenCommands(text), ['psql']);
});

test('read-only: the project gets no new files, and --check exits 2 when a forbidden command has no check', () => {
  const dir = fixture();
  try {
    const before = snapshot(dir);
    const cli = path.join(root, 'bin', 'cli.js');
    const run = spawnSync(process.execPath, [cli, 'adr-check', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stdout, /no check\s+psql/);
    assert.doesNotMatch(run.stdout, /npx\s+thumbgate/);
    const json = spawnSync(process.execPath, [cli, 'adr-check', '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.totals['no check'], 1);
    assert.deepEqual(snapshot(dir), before);
    assert.ok(!fs.existsSync(path.join(dir, '.thumbgate')), 'no .thumbgate folder is created in the project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a learned rule in the project store counts, and the store is not modified', () => {
  const dir = fixture();
  try {
    fs.mkdirSync(path.join(dir, '.thumbgate'));
    const store = path.join(dir, '.thumbgate', 'auto-promoted-gates.json');
    fs.writeFileSync(store, JSON.stringify({ version: 1, gates: [{ id: 'learned-psql-prod', pattern: '\\bpsql\\b', action: 'block', hardDeny: true, scope: 'project', projectKey: 'unassigned', message: 'Learned: no psql' }] }));
    const before = fs.readFileSync(store, 'utf8');
    const snap = snapshot(dir);
    const result = adr.runAdrCheck({ projectDir: dir });
    const psql = result.rows.find((r) => r.command === 'psql');
    assert.notEqual(psql.verdict, 'no check');
    assert.equal(psql.gate, 'learned-psql-prod');
    assert.equal(fs.readFileSync(store, 'utf8'), before);
    assert.deepEqual(snapshot(dir), snap);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no ADR folder says where it looked; a missing folder is an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-check-empty-'));
  try {
    const result = adr.runAdrCheck({ projectDir: dir });
    assert.equal(result.adrCount, 0);
    assert.match(adr.format(result), /docs\/adr/);
    const missing = adr.runAdrCheck({ projectDir: dir, dir: 'nope' });
    assert.equal(missing.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the command is wired into the CLI and shipped in the package', () => {
  const cli = fs.readFileSync(path.join(root, 'bin', 'cli.js'), 'utf8');
  assert.match(cli, /case 'adr-check'/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('scripts/adr-check.js'));
});

test('a prohibition soft-wrapped across lines still finds its command', () => {
  const text = 'Agents must never run\n' + c('psql') + ' against production.\n\n- Never run\n  ' + c('mysql') + ' either.\n- Do not run ' + c('redis-cli') + '.';
  assert.deepEqual(adr.forbiddenCommands(text), ['psql', 'mysql', 'redis-cli']);
  const separate = 'Agents must never run\n\n' + c('psql') + ' is a client.';
  assert.deepEqual(adr.forbiddenCommands(separate), [], 'a blank line ends the paragraph');
});

test('policy environment settings are kept, so the verdict matches the hook', () => {
  const dir = fixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-check-home-'));
  const saved = { ...process.env };
  try {
    fs.mkdirSync(path.join(home, '.config', 'thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'thumbgate', 'extra-gates.json'), JSON.stringify({ gates: [{ id: 'extra-psql', pattern: '\\bpsql\\b', action: 'block', message: 'no psql' }] }));
    for (const k of Object.keys(process.env)) if (k.startsWith('THUMBGATE_')) delete process.env[k];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const plain = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'psql');
    assert.equal(plain.verdict, 'warn');
    process.env.THUMBGATE_HARD_BLOCK_GATES = 'extra-psql';
    const hard = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'psql');
    assert.equal(hard.verdict, 'block');
    delete process.env.THUMBGATE_HARD_BLOCK_GATES;
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    const strict = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'psql');
    assert.equal(strict.verdict, 'block');
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('two commands that trip the same warning gate are both reported as warn', () => {
  const dir = fixture();
  try {
    fs.mkdirSync(path.join(dir, '.thumbgate'));
    fs.writeFileSync(path.join(dir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [{ id: 'learned-db-cli', pattern: '\\b(psql|mysql)\\b', action: 'warn', scope: 'project', projectKey: 'unassigned', message: 'Learned: db cli' }] }));
    fs.appendFileSync(path.join(dir, 'docs', 'adr', '0002-releases.md'), '- Never run ' + c('mysql') + '.\n');
    const rows = adr.runAdrCheck({ projectDir: dir }).rows;
    assert.equal(rows.find((r) => r.command === 'psql').verdict, 'warn');
    assert.equal(rows.find((r) => r.command === 'mysql').verdict, 'warn');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--check fails when the command limit leaves forbidden commands unevaluated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-check-limit-'));
  try {
    const adrs = path.join(dir, 'docs', 'adr');
    fs.mkdirSync(adrs, { recursive: true });
    const lines = ['# 1. Many', '', '## Decision', ''];
    for (let i = 0; i < 200; i += 1) lines.push('- Never run ' + c('git push --force origin branch-' + i) + '.');
    lines.push('- Never run ' + c('psql') + '.');
    fs.writeFileSync(path.join(adrs, '0001-many.md'), lines.join('\n') + '\n');
    const result = adr.runAdrCheck({ projectDir: dir });
    assert.equal(result.truncated, true);
    assert.equal(result.totals['not checked'], 1);
    const run = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'adr-check', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 2, run.stdout + run.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a recommended alternative in the same sentence is not treated as forbidden', () => {
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('git push --force') + ', use ' + c('git revert') + ' instead.'), ['git push --force']);
  assert.deepEqual(adr.forbiddenCommands('Do not run ' + c('git push --force') + ', ' + c('git push -f') + ', or ' + c('git reset --hard') + '.'), ['git push --force', 'git push -f', 'git reset --hard']);
  assert.deepEqual(adr.forbiddenCommands('Never use ' + c('rm -rf /') + '.'), ['rm -rf /']);
});

test('a learned rule past the free cap gets the same verdict as the hook on this install', () => {
  const dir = fixture();
  try {
    fs.appendFileSync(path.join(dir, 'docs', 'adr', '0002-releases.md'), '- Never run ' + c('mysql') + '.\n');
    fs.mkdirSync(path.join(dir, '.thumbgate'));
    const names = ['psql', 'redis-cli', 'mongosh', 'mysql'];
    const gates = names.map((t, i) => ({ id: 'learned-' + t, pattern: '\\b' + t + '\\b', action: 'warn', scope: 'project', projectKey: 'unassigned', message: 'Learned: ' + t, createdAt: new Date(Date.now() - i * 1000).toISOString() }));
    fs.writeFileSync(path.join(dir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates }));
    const hook = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'gate-check'], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'mysql' }, session_id: 'adr-check-entitlement-' + Date.now(), cwd: dir }) });
    const expected = adr.classify(hook.stdout || '');
    const row = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'mysql');
    assert.equal(row.verdict, expected.verdict, 'hook said ' + expected.verdict + ', adr-check said ' + row.verdict);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('status written as a Markdown list item is read, and shell redirections stay commands', () => {
  assert.equal(adr.statusOf('# 1. Old\n\n- **Status:** Superseded\n'), 'Superseded');
  assert.equal(adr.statusOf('# 1. New\n\n* **Status**: Accepted\n'), 'Accepted');
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('psql < seed.sql') + '.'), ['psql < seed.sql']);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('git push <remote>') + '.'), []);
  const parsed = adr.parseAdr;
  assert.equal(typeof parsed, 'function');
});

test('a satisfied unless condition is copied, so adr-check matches the hook after approval', () => {
  const dir = fixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-check-state-'));
  const saved = { ...process.env };
  try {
    fs.mkdirSync(path.join(home, '.config', 'thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'thumbgate', 'extra-gates.json'), JSON.stringify({
      version: 1,
      gates: [{ id: 'owner-psql', toolNames: ['Bash'], pattern: 'psql', action: 'block', hardDeny: true, unless: 'owner_psql_ok', message: 'psql needs owner approval' }],
    }));
    for (const k of Object.keys(process.env)) if (k.startsWith('THUMBGATE_') || k === 'XDG_STATE_HOME') delete process.env[k];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const before = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'psql');
    assert.equal(before.verdict, 'block');
    const satisfy = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'satisfy', '--gate', 'owner_psql_ok', '--evidence', 'owner approved'], { cwd: dir, encoding: 'utf8', env: process.env });
    assert.equal(satisfy.status, 0, satisfy.stderr || satisfy.stdout);
    const stateFile = path.join(home, '.thumbgate', 'gate-state.json');
    assert.ok(fs.existsSync(stateFile), 'satisfy writes gate-state.json');
    const beforeState = fs.readFileSync(stateFile, 'utf8');
    const hook = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'gate-check'], {
      cwd: dir,
      encoding: 'utf8',
      env: process.env,
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'psql' }, session_id: 'adr-check-unless-' + Date.now(), cwd: dir }),
    });
    const expected = adr.classify(hook.stdout || '');
    const after = adr.runAdrCheck({ projectDir: dir }).rows.find((r) => r.command === 'psql');
    assert.equal(expected.verdict, 'no check', 'hook should allow psql once owner_psql_ok is satisfied, got ' + expected.verdict + ' ' + (hook.stdout || '').slice(0, 200));
    assert.equal(after.verdict, expected.verdict, 'hook said ' + expected.verdict + ', adr-check said ' + after.verdict);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), beforeState, 'adr-check must not modify gate-state.json');
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('script paths named as commands count, a file passed as a folder fails, and same-clause alternatives stay out', () => {
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('./deploy.sh') + '.'), ['./deploy.sh']);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('scripts/deploy.sh') + '.'), ['scripts/deploy.sh']);
  assert.deepEqual(adr.forbiddenCommands('Never edit ' + c('./deploy.sh') + '.'), []);
  assert.deepEqual(adr.forbiddenCommands('Never edit ' + c('config/prod.json') + '.'), []);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('git push --force') + ' but use ' + c('git revert') + ' instead.'), ['git push --force']);
  assert.deepEqual(adr.forbiddenCommands('Do not run ' + c('git push --force') + ' or ' + c('git push -f') + '.'), ['git push --force', 'git push -f']);
  const dir = fixture();
  try {
    const file = path.join(dir, 'docs', 'adr', '0001-history.md');
    const result = adr.runAdrCheck({ projectDir: dir, dir: file });
    assert.equal(result.ok, false);
    assert.match(result.error, /Not a folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a strict hook timeout is an incomplete evaluation, not a policy block', () => {
  const timed = adr.classify(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: "hook-budget-strict: ThumbGate's full check did not answer within 1500 ms, and strict mode is on, so this call was blocked." } }));
  assert.equal(timed.verdict, 'error');
  const failed = adr.classify(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'ThumbGate could not check this call in time (boom), so it was blocked.' } }));
  assert.equal(failed.verdict, 'error');
  const init = adr.classify(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[ThumbGate Error] ThumbGate could not check this call (boom), so it was blocked.' } }));
  assert.equal(init.verdict, 'error');
  const blocked = adr.classify(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:force-push] Force push blocked.' } }));
  assert.equal(blocked.verdict, 'block');
});

test('Decision Drivers is not a decision, and nor-clauses keep their forbidden commands', () => {
  const text = ['# 1. Storage', '', '## Decision Drivers', '', 'The offline option cannot run ' + c('psql') + '.', '', '## Decision Outcome', '', 'Never run ' + c('mysql') + '.', ''].join('\n');
  const decision = adr.decisionText(text);
  assert.match(decision.text, /mysql/);
  assert.doesNotMatch(decision.text, /psql/);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('git push --force') + ', nor use ' + c('psql') + '.'), ['git push --force', 'psql']);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('git push --force') + ', use ' + c('git revert') + ' instead.'), ['git push --force']);
});

test('shell commands with parentheses or braces are kept, standalone code is not', () => {
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c("psql -c 'DROP DATABASE production WITH (FORCE)'") + '.'), ["psql -c 'DROP DATABASE production WITH (FORCE)'"]);
  assert.deepEqual(adr.forbiddenCommands('Never run ' + c('rm -rf /{etc,usr}') + '.'), ['rm -rf /{etc,usr}']);
  assert.deepEqual(adr.forbiddenCommands('Never change ' + c('foo()') + '.'), []);
});
