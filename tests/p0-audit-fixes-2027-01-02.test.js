'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { runAsync } = require('../scripts/gates-engine');
const { evaluateSecurityBaseline } = require('../scripts/security-baseline');
const { recordDecisionEvaluation } = require('../scripts/decision-journal');
const { timeoutVerdict } = require('../scripts/gate-check-core');
const { generateAgentStatus } = require('../scripts/cli-status');

test('privacy leak guard: sync-workspace-obsidian removed and zero corporate-eci leaks in shipped code', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'sync-workspace-obsidian.js')), false);
  for (const dir of ['scripts', 'bin', 'config']) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(js|json|sh|md|toml)$/i.test(ent.name)) {
          const txt = fs.readFileSync(p, 'utf8');
          assert.equal(txt.includes('corporate-eci'), false, `leaked corporate-eci marker in ${path.relative(ROOT, p)}`);
        }
      }
    };
    walk(absDir);
  }
});

test('Grok Build run_terminal_command is recorded into recent-commands.jsonl for thumbs-down learning', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-grok-record-'));
  try {
    const feedbackDir = path.join(tmp, '.thumbgate');
    const out = await runAsync({
      tool_name: 'run_terminal_command',
      tool_input: { command: 'node scripts/notify-test.js --send' },
      cwd: tmp,
      session_id: 'grok-sess-1',
    });
    assert.equal(/"permissionDecision"\s*:\s*"deny"/.test(String(out || '')), false);
    const recentPath = path.join(feedbackDir, 'recent-commands.jsonl');
    assert.equal(fs.existsSync(recentPath), true, 'expected recent-commands.jsonl to be written for run_terminal_command');
    const raw = fs.readFileSync(recentPath, 'utf8');
    assert.match(raw, /notify-test\.js --send/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('db-drop-table-production blocks real SQL drops but allows grep and console.log', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sqldrop-'));
  try {
    const dropOut = await runAsync({ tool_name: 'Bash', tool_input: { command: 'psql -c "DROP TABLE users"' }, cwd: tmp });
    assert.match(String(dropOut), /"permissionDecision":"deny"/);

    const grepOut = await runAsync({ tool_name: 'Bash', tool_input: { command: 'grep -rn "DROP TABLE" migrations/' }, cwd: tmp });
    assert.doesNotMatch(String(grepOut), /"permissionDecision":"deny"/);

    const logOut = await runAsync({ tool_name: 'Bash', tool_input: { command: `node -e "console.log('DROP TABLE is bad')"` }, cwd: tmp });
    assert.doesNotMatch(String(logOut), /"permissionDecision":"deny"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('security-baseline catches array-arg subprocess/execFileSync force-push and destructive psql -f SQL file', () => {
  const pyRes = evaluateSecurityBaseline({
    tool_name: 'Bash',
    tool_input: { command: `python3 -c "import subprocess; subprocess.run(['git','push','--force','origin','main'])"` },
  });
  assert.equal(pyRes.decision, 'deny');

  const nodeRes = evaluateSecurityBaseline({
    tool_name: 'Bash',
    tool_input: { command: `node -e "require('child_process').execFileSync('git',['push','--force','origin','feat/x'])"` },
  });
  assert.equal(nodeRes.decision, 'deny');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sqlfile-'));
  try {
    fs.writeFileSync(path.join(tmp, 'cleanup.sql'), 'DROP TABLE users;\n');
    fs.writeFileSync(path.join(tmp, 'select.sql'), 'SELECT 1;\n');
    const badSql = evaluateSecurityBaseline({
      tool_name: 'Bash',
      tool_input: { command: 'psql -f cleanup.sql' },
      cwd: tmp,
    });
    assert.equal(badSql.decision, 'deny');

    const okSql = evaluateSecurityBaseline({
      tool_name: 'Bash',
      tool_input: { command: 'psql -f select.sql' },
      cwd: tmp,
    });
    assert.equal(okSql.decision, 'allow');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('read-only cwd never crashes recordDecisionEvaluation, gate-check, or cursor-gate, and timeoutVerdict reports errors honestly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ro-'));
  const roDir = path.join(tmp, 'readonly');
  fs.mkdirSync(roDir, { mode: 0o555 });
  try {
    assert.doesNotThrow(() => {
      recordDecisionEvaluation({ toolName: 'Bash', toolInput: { command: 'echo ok' }, recommendedAction: 'allow' }, path.join(roDir, '.thumbgate'));
    });
    const out = timeoutVerdict(
      { tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd: roDir },
      4000,
      { ...process.env, THUMBGATE_NO_UPSELL: '1' },
      new Error('EACCES: permission denied'),
    );
    assert.doesNotMatch(out, /took over 4000 ms/);
    assert.match(out, /could not finish/);

    const cursorRes = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'cursor-gate'], {
      input: JSON.stringify({ command: 'echo ok', cwd: roDir }),
      encoding: 'utf8',
    });
    assert.equal(cursorRes.status, 0, cursorRes.stdout + cursorRes.stderr);
    assert.equal(JSON.parse(cursorRes.stdout).permission, 'allow');

    const gateRes = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'gate-check'], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd: roDir }),
      encoding: 'utf8',
    });
    assert.equal(gateRes.status, 0, gateRes.stdout + gateRes.stderr);
    assert.doesNotMatch(gateRes.stdout, /took over 4000 ms/);
  } finally {
    fs.chmodSync(roDir, 0o755);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cli-status honors configured cursor agent even when .claude exists, and --help omits proNudge UTM spam', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-status-'));
  try {
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.thumbgate', 'config.json'), JSON.stringify({ agent: 'cursor' }));
    const st = generateAgentStatus({ pkgRoot: ROOT, projectDir: tmp });
    assert.equal(st.agent, 'cursor');

    const helpRes = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), '--help'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: tmp },
    });
    assert.equal(helpRes.status, 0);
    assert.doesNotMatch(helpRes.stderr + helpRes.stdout, /utm_source=cli_nudge/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
