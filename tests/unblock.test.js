'use strict';
// `thumbgate unblock` (Igor, 1 Dec 2026: "remove the blocks ... create skills around that"). An owner override turns
// one non-catastrophic gate back into a warning even under strict mode; the default hard blocks never unblock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-home-'));
const savedEnv = { ...process.env };

function sandbox() {
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_FEEDBACK_DIR: path.join(home, 'feedback'),
    THUMBGATE_NO_TELEMETRY: '1',
  });
  for (const key of Object.keys(process.env)) {
    if (/^THUMBGATE_(STRICT|GOVERNANCE|HARD_BLOCK)/.test(key)) delete process.env[key];
  }
}

test.before(sandbox);
test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

const fresh = () => {
  for (const m of ['unblock', 'admin-override', 'gates-engine']) delete require.cache[require.resolve(path.join(ROOT, 'scripts', m))];
  return { unblock: require(path.join(ROOT, 'scripts', 'unblock')), engine: require(path.join(ROOT, 'scripts', 'gates-engine')) };
};

test('the default hard blocks are refused, with a hint to change the command', () => {
  const { unblock } = fresh();
  for (const gate of ['force-push', 'rm-rf-home-or-root', 'secret-exfiltration', 'self-protect-kill', 'canary-file']) {
    const r = unblock.unblockGate({ gateId: gate, reason: 'trying to get past a hard block' });
    assert.equal(r.ok, false, gate);
    assert.equal(r.refused, true, gate);
  }
});

test('an override needs a real reason and names exactly one gate', () => {
  const { unblock } = fresh();
  assert.equal(unblock.unblockGate({ gateId: 'task-scope-required', reason: 'x' }).ok, false);
  assert.equal(unblock.unblockGate({ gateId: 'task-*', reason: 'a wildcard is refused' }).ok, false);
  assert.equal(unblock.unblockGate({ reason: 'no gate named here' }).ok, false);
});

test('an override turns a strict-mode deny into a warning for that gate only', () => {
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    const { unblock, engine } = fresh();
    assert.equal(engine.gateBlocks('task-scope-required'), true);
    const r = unblock.unblockGate({ gateId: 'task-scope-required', reason: 'owner approved scope-free work for this fix', ttl: '30m' });
    assert.equal(r.ok, true, r.error);
    assert.ok(Date.parse(r.grant.expiresAt) - Date.now() <= 30 * 60_000 + 1000);
    assert.equal(engine.gateBlocks('task-scope-required'), false);
    assert.equal(engine.gateBlocks('permission-change-approval'), true, 'other gates stay strict');
    assert.equal(engine.gateBlocks('force-push'), true, 'hard blocks never move');
    const posture = engine.applyEnforcementPosture({ gate: 'task-scope-required', decision: 'deny', message: 'blocked' });
    assert.equal(posture.decision, 'warn');
    assert.equal(posture.ownerOverride, true);
    assert.equal(engine.applyEnforcementPosture({ gate: 'permission-change-approval', decision: 'deny', message: 'x' }).decision, 'deny');
  } finally {
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  }
});

test('an override also beats a THUMBGATE_HARD_BLOCK_GATES opt-in', () => {
  process.env.THUMBGATE_HARD_BLOCK_GATES = 'token-shunt';
  try {
    const { unblock, engine } = fresh();
    assert.equal(engine.gateBlocks('token-shunt'), true);
    assert.equal(unblock.unblockGate({ gateId: 'token-shunt', reason: 'need to read the whole generated file once' }).ok, true);
    assert.equal(engine.gateBlocks('token-shunt'), false);
    assert.equal(engine.isDefaultHardBlock({ gate: 'token-shunt', decision: 'deny' }), false);
  } finally {
    delete process.env.THUMBGATE_HARD_BLOCK_GATES;
  }
});

test('the CLI shows status, refuses hard blocks with exit 2, and revokes', () => {
  const env = { ...process.env };
  const run = (...args) => spawnSync(process.execPath, [CLI, 'unblock', ...args], { env, encoding: 'utf8', cwd: home });
  const status = run();
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Strict mode: off/);
  const refused = run('git-reset-hard', '--reason', 'want to throw away local changes');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /never unblocked/);
  // #6342: a caller with no terminal (an agent's Bash tool) cannot unblock; the person's own scripted call can.
  const agentTry = run('stateful-helper-script-bypass', '--reason', 'owner checked the mabl run by hand', '--ttl', '10m');
  assert.equal(agentTry.status, 2);
  assert.match(agentTry.stderr, /Only the person can unblock/);
  env.THUMBGATE_UNBLOCK_AS_PERSON = '1';
  const granted = run('stateful-helper-script-bypass', '--reason', 'owner checked the mabl run by hand', '--ttl', '10m');
  assert.equal(granted.status, 0, granted.stderr);
  assert.match(granted.stdout, /now warns instead of blocking/);
  const json = JSON.parse(run('--json').stdout);
  assert.ok(json.overrides.some((g) => g.gateId === 'stateful-helper-script-bypass'));
  assert.equal(run('--revoke', 'stateful-helper-script-bypass').status, 0);
  assert.ok(!JSON.parse(run('--json').stdout).overrides.some((g) => g.gateId === 'stateful-helper-script-bypass'));
  // A thumbs-down hold is the person's: a caller with no terminal (an agent) is refused and told to ask.
  const heldRefusal = spawnSync(process.execPath, [CLI, 'unblock', 'holds'], { env, encoding: 'utf8', cwd: home });
  assert.equal(heldRefusal.status, 2);
  assert.match(heldRefusal.stderr, /person's to release/);
  // An unreadable --ttl is an error, never a silent default.
  const badTtl = run('stateful-helper-script-bypass', '--reason', 'owner checked the mabl run by hand', '--ttl', 'soon');
  assert.equal(badTtl.status, 1);
  assert.match(badTtl.stderr, /Cannot read --ttl/);
});

test('ttl parsing', () => {
  const { unblock } = fresh();
  assert.equal(unblock.parseTtl('2h'), 7_200_000);
  assert.equal(unblock.parseTtl('15m'), 900_000);
  assert.equal(unblock.parseTtl('1d'), 86_400_000);
  assert.equal(unblock.parseTtl(undefined), undefined);
  assert.equal(unblock.parseTtl('soon'), undefined);
});

async function strictVerdict(command) {
  const { evaluateGateCheck } = require(path.join(ROOT, 'scripts', 'gate-check-core'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-work-'));
  spawnSync('git', ['init', '-q'], { cwd: work });
  const saved = process.cwd();
  process.chdir(work);
  try {
    const parsed = JSON.parse(await evaluateGateCheck({ tool_name: 'Bash', tool_input: { command } }, { env: process.env }));
    const hso = parsed.hookSpecificOutput || {};
    return { denied: parsed.decision === 'block' || hso.permissionDecision === 'deny', reason: String(hso.permissionDecisionReason || parsed.reason || '') };
  } finally {
    process.chdir(saved);
  }
}

test('overriding one gate does not let a later blocking gate through (strict mode)', async () => {
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    const { unblock } = fresh();
    const before = await strictVerdict('gh pr create --title x --body y');
    assert.equal(before.denied, true);
    assert.ok(unblock.unblockGate({ gateId: 'gh-pr-create-restricted', reason: 'owner allowed PR creation for this task' }).ok);
    const after = await strictVerdict('gh pr create --title x --body y');
    assert.equal(after.denied, true, 'branch-governance-required still applies');
    assert.doesNotMatch(after.reason, /gh-pr-create-restricted/);
  } finally {
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  }
});

test('an override clears an approval-required gate under strict mode', async () => {
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    const { unblock } = fresh();
    // chmod +x on a repo file is routine since #6344 rule 4; chown still needs approval.
    assert.equal((await strictVerdict('chown deploy example.sh')).denied, true);
    assert.ok(unblock.unblockGate({ gateId: 'permission-change-approval', reason: 'owner requested the permission change' }).ok);
    assert.equal((await strictVerdict('chown deploy example.sh')).denied, false);
  } finally {
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  }
});

test('money and outbound-send floors are never unblockable either', () => {
  const { unblock, engine } = fresh();
  for (const gate of ['financial-control', 'outbound-email-send', 'outbound-off-brand-vertical-block', 'oneshot-control']) {
    const r = unblock.unblockGate({ gateId: gate, reason: 'agent trying to clear a money or send gate' });
    assert.equal(r.refused, true, gate);
    assert.equal(engine.isNeverUnblockable(gate), true, gate);
  }
  // Even an override written straight to the store does not demote them.
  const adminOverride = require(path.join(ROOT, 'scripts', 'admin-override'));
  assert.equal(adminOverride.grantOverride({ gateId: 'financial-control', grantedBy: 'test', reason: 'written directly to the store' }).ok, true);
  assert.equal(engine.overriddenByOwner('financial-control'), false);
  adminOverride.revokeOverride('financial-control', 'test');
});

test('secret-path pins one file\'s flagged lines; a new key in the same file still blocks', () => {
  const { scanStagedForCommit } = require(path.join(ROOT, 'scripts', 'staged-secret-gate'));
  const { unblock } = fresh();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-secret-allow-'));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const fake = 'AKIA' + 'IOSFODNN7EXAMPLQ';
  fs.writeFileSync(path.join(repo, 'install-hooks.mjs'), `const pattern = "${fake}";\n`);
  spawnSync('git', ['add', '.'], { cwd: repo });
  const commit = { command: 'git commit -m fix' };
  assert.ok(scanStagedForCommit('Bash', commit, repo), 'flagged before the allow');
  assert.equal(unblock.unblockGate({ gateId: 'secret-path', file: 'install-hooks.mjs', reason: 'x', cwd: repo }).ok, false, 'needs a reason');
  const r = unblock.unblockGate({ gateId: 'secret-path', file: 'install-hooks.mjs', reason: 'regex fixture in the hook installer, not a key', cwd: repo });
  assert.equal(r.ok, true, r.error);
  assert.equal(scanStagedForCommit('Bash', commit, repo), null, 'the pinned line passes');
  fs.appendFileSync(path.join(repo, 'install-hooks.mjs'), `const real = "AKIA${'Q'.repeat(16)}";\n`);
  spawnSync('git', ['add', '.'], { cwd: repo });
  const again = scanStagedForCommit('Bash', commit, repo);
  assert.ok(again && again.findings.length === 1, 'a new key line in the same file is still caught');
  fs.writeFileSync(path.join(repo, 'k.pem'), ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ') + '\nabc\n');
  assert.equal(unblock.unblockGate({ gateId: 'secret-path', file: 'k.pem', reason: 'trying to allow a private key file', cwd: repo }).refused, true);
});

test('secret-path allows stay in their own repository and match files added from a subfolder', () => {
  const { scanStagedForCommit } = require(path.join(ROOT, 'scripts', 'staged-secret-gate'));
  const { unblock } = fresh();
  const fake = 'AKIA' + 'IOSFODNN7EXAMPLR';
  const mk = () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-secret-scope-'));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'k.js'), `const pattern = "${fake}";\n`);
    return repo;
  };
  const a = mk();
  const b = mk();
  assert.ok(unblock.unblockGate({ gateId: 'secret-path', file: 'src/k.js', reason: 'regex fixture, not a key', cwd: a }).ok);
  // add-and-commit from src/: the allowed line passes in A
  assert.equal(scanStagedForCommit('Bash', { command: 'git add k.js && git commit -m t' }, path.join(a, 'src')), null);
  // A's allow never covers B, even in one command that commits both
  spawnSync('git', ['add', '.'], { cwd: a });
  spawnSync('git', ['add', '.'], { cwd: b });
  const both = scanStagedForCommit('Bash', { command: `git -C ${a} commit -m t; git -C ${b} commit -m t` }, a);
  assert.ok(both && both.findings.length === 1, 'B\'s identical line is still caught');
});

test('a bare --ttl or an empty --ttl= is refused instead of silently using the default', () => {
  const { unblock } = fresh();
  for (const ttl of [true, '']) {
    const r = unblock.unblockGate({ gateId: 'push-without-thread-check', reason: 'x', ttl });
    assert.equal(r.ok, false);
    assert.match(r.error, /Cannot read --ttl/);
  }
});

test('19 Dec 2026 findings 1, 3 & 6: --help, --dry-run, 7-day default window with --all, redacted last command, and unified overrides', () => {
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-7d-'));
  const blockLog = path.join(isoHome, '.thumbgate', 'blocks.log');
  fs.mkdirSync(path.dirname(blockLog), { recursive: true });
  const now = Date.now();
  const oldTs = new Date(now - 20 * 86_400_000).toISOString();
  const recentTs = new Date(now - 2 * 3_600_000).toISOString();
  fs.writeFileSync(blockLog, [
    `${oldTs} BLOCK old-only-gate claude-code Bash "echo ancient" | why: old block`,
    `${recentTs} BLOCK tg-sec-persistence claude-code Edit "~/.zshenv" | why: shell startup`,
    `${recentTs} BLOCK tg-sec-persistence claude-code Edit "~/.zshrc" | why: shell startup`,
  ].join('\n') + '\n');

  const env = { ...process.env, HOME: isoHome, USERPROFILE: isoHome, THUMBGATE_FEEDBACK_DIR: path.join(isoHome, 'fb'), THUMBGATE_BLOCK_LOG: blockLog, THUMBGATE_NO_TELEMETRY: '1' };
  const run = (...args) => spawnSync(process.execPath, [CLI, 'unblock', ...args], { env, encoding: 'utf8', cwd: isoHome });

  // --help and --dry-run work even for non-TTY/agent callers
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--all/);
  assert.match(help.stdout, /--dry-run/);

  const dryOk = run('tg-sec-persistence', '--dry-run');
  assert.equal(dryOk.status, 0, dryOk.stderr);
  assert.match(dryOk.stdout, /overridable by the person/);

  const dryHard = run('force-push', '--dry-run');
  assert.equal(dryHard.status, 2);
  assert.match(dryHard.stderr, /never unblocked/);

  // Default 7d window shows recent gate + redacted last command and excludes 20-day-old block
  const status7d = JSON.parse(run('--json').stdout);
  assert.equal(status7d.window, '7d');
  const recentGate = status7d.blockedGates.find((g) => g.gate === 'tg-sec-persistence');
  assert.ok(recentGate);
  assert.equal(recentGate.blocked, 2);
  assert.equal(recentGate.lastCommand, '~/.zshrc');
  assert.ok(!status7d.blockedGates.some((g) => g.gate === 'old-only-gate'));

  // Chat/browser override appears in unblock status with expiry and can be revoked with --revoke
  const ao = require(path.join(ROOT, 'scripts', 'admin-override')).dashboard;
  ao.disableRule({ gateId: 'tg-sec-persistence', reason: 'cleanup', source: 'person-chat', env });
  const textOut = run().stdout;
  assert.match(textOut, /Active overrides \(all expire\):/);
  assert.match(textOut, /tg-sec-persistence until /);
  assert.match(textOut, /last refused: ~\/\.zshrc/);
  assert.equal(run('--revoke', 'tg-sec-persistence').status, 0);
  assert.equal(JSON.parse(run('--json').stdout).overrides.length, 0);
});
