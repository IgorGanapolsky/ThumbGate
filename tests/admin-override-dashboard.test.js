'use strict';
// Admin override page (`thumbgate dashboard --open`): the agent can open it, only the person can lift a gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-admin-override-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_API_KEY = 'test-api-key';
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.RAILWAY_ENVIRONMENT;
fs.mkdirSync(process.env.THUMBGATE_FEEDBACK_DIR, { recursive: true });

const ovr = require('../scripts/admin-override').dashboard;
const sessions = require('../scripts/admin-override').session;
const { startServer } = require('../src/api/server');
const ROOT = path.join(__dirname, '..');

let handle;
test.before(async () => { handle = await startServer({ port: 0, host: '127.0.0.1' }); });
test.after(async () => { if (handle) await new Promise((r) => handle.server.close(r)); });

function call(method, route, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port: handle.port, method, path: route,
      headers: { 'Content-Type': 'application/json', Host: `127.0.0.1:${handle.port}`, ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let b = raw; try { b = JSON.parse(raw); } catch { /* html */ } resolve({ status: res.statusCode, headers: res.headers, body: b }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function personCookie() {
  const token = sessions.issueLaunchToken();
  const r = await call('GET', `/override?t=${encodeURIComponent(token)}`);
  assert.equal(r.status, 303);
  const set = String(r.headers['set-cookie'] || '');
  assert.match(set, /tg_override_session=/);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  return set.split(';')[0];
}

const deny = (gate, reason = 'blocked') => JSON.stringify({ decision: 'block', reason: `${gate}: ${reason}`,
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${gate}: ${reason}` } });

test('dashboard --open hands the one-time token to the browser and never prints it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ovr-cli-'));
  const fakeBin = path.join(home, 'bin');
  fs.mkdirSync(fakeBin);
  const capture = path.join(home, 'opened.txt');
  for (const name of ['xdg-open', 'open']) {
    fs.writeFileSync(path.join(fakeBin, name), `#!/bin/sh\necho "$1" > ${capture}\n`, { mode: 0o755 });
  }
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'dashboard', '--open'], {
    cwd: home, timeout: 30000, encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${fakeBin}:${process.env.PATH}`, PORT: String(39000 + Math.floor(Math.random() * 2000)),
      THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_ALLOW_INSECURE: 'true', THUMBGATE_DASHBOARD_NO_OPEN: '' },
  });
  const pid = /pid (\d+)/.exec(res.stdout);
  try {
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const opened = fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim() : '';
    assert.match(opened, /\/override\?project=.*&next=dashboard&t=/, 'the browser trades the token, then lands on the dashboard');
    const token = new URL(opened).searchParams.get('t');
    assert.ok(token && token.length >= 40);
    assert.ok(!(res.stdout + res.stderr).includes(token), 'token never reaches stdout/stderr');
    assert.match(res.stdout + res.stderr, /\/dashboard\?project=/);
    const store = fs.readFileSync(path.join(home, '.thumbgate', 'override-sessions.json'), 'utf8');
    assert.ok(!store.includes(token), 'only the hash is stored');
  } finally {
    if (pid) { try { process.kill(Number(pid[1]), 'SIGTERM'); } catch { /* gone */ } }
  }
});

test('dashboard --open never says it opened when no browser could be launched', { skip: process.platform === 'darwin' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ovr-nobrowser-'));
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'dashboard', '--open'], {
    cwd: home, timeout: 30000, encoding: 'utf8',
    env: { HOME: home, USERPROFILE: home, PATH: home, PORT: String(41000 + Math.floor(Math.random() * 2000)),
      THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_ALLOW_INSECURE: 'true' },
  });
  const pid = /pid (\d+)/.exec(res.stdout);
  try {
    assert.match(res.stderr, /No browser opened\. Dashboard address: http:\S+\/dashboard/);
    assert.doesNotMatch(res.stdout + res.stderr, /Dashboard open:|opened in the browser/);
  } finally {
    if (pid) { try { process.kill(Number(pid[1]), 'SIGTERM'); } catch { /* gone */ } }
  }
});

test('a launch token works once, expires, and a bare visit gets the locked page', async () => {
  const token = sessions.issueLaunchToken();
  const first = await call('GET', `/override?t=${token}`);
  assert.equal(first.status, 303);
  assert.ok(first.headers['set-cookie']);
  const replay = await call('GET', `/override?t=${token}`);
  assert.equal(replay.status, 303);
  assert.equal(replay.headers['set-cookie'], undefined, 'a used token sets no session');

  const expired = sessions.issueLaunchToken({ now: Date.now() - sessions.TOKEN_TTL_MS - 1000 });
  assert.equal(sessions.redeemLaunchToken(expired), null);

  const bare = await call('GET', '/override');
  assert.equal(bare.status, 200);
  assert.match(String(bare.body), /This page is locked/);
  const state = await call('GET', '/override/state');
  assert.equal(state.status, 403);
  const act = await call('POST', '/override/action', { body: { action: 'release-holds', confirm: 'APPROVE' } });
  assert.equal(act.status, 403);
});

test('dashboard --open lands on the dashboard with the person session, and both pages link to each other', async () => {
  const token = sessions.issueLaunchToken();
  const go = await call('GET', `/override?next=dashboard&t=${token}`);
  assert.equal(go.status, 303);
  assert.equal(go.headers.location, '/dashboard');
  assert.ok(go.headers['set-cookie'], 'the approvals page is unlocked too');
  const outside = await call('GET', `/override?next=https://evil.example&t=${sessions.issueLaunchToken()}`);
  assert.equal(outside.headers.location, '/override', 'next accepts only the dashboard');
  const page = await call('GET', '/override', { headers: { Cookie: await personCookie() } });
  assert.match(String(page.body), /id="dashLink" href="\/dashboard"/);
  const dash = await call('GET', '/dashboard');
  assert.match(String(dash.body), /id="approvalsLink" hidden/, 'hidden until the browser confirms it is on this machine');
});

test('an action needs the person session and the typed APPROVE', async () => {
  const cookie = await personCookie();
  const page = await call('GET', '/override', { headers: { Cookie: cookie } });
  assert.match(String(page.body), /Recent blocks/);
  const noConfirm = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'release-holds', confirm: 'yes' } });
  assert.equal(noConfirm.status, 400);
  const crossSite = await call('POST', '/override/action', { headers: { Cookie: cookie, Origin: 'https://evil.example' }, body: { action: 'release-holds', confirm: 'APPROVE' } });
  assert.equal(crossSite.status, 403);
  const ok = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'release-holds', confirm: 'APPROVE' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('the page offers a per-hold release behind the typed APPROVE, and a single release needs an id', async () => {
  const cookie = await personCookie();
  const page = await call('GET', '/override', { headers: { Cookie: cookie } });
  assert.match(String(page.body), /release-hold/);
  assert.match(String(page.body), /stay off until you type APPROVE/);
  const noId = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'release-hold', confirm: 'APPROVE' } });
  assert.equal(noId.status, 400);
  const noApprove = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'release-hold', id: 'hold_x', confirm: '' } });
  assert.equal(noApprove.status, 400);
});

test('the old dashboard Unblock POST routes refuse callers without the person session', async () => {
  const r = await call('POST', '/v1/unblock', { headers: { Authorization: 'Bearer test-api-key' }, body: { gate: 'stateful-helper-script-bypass', reason: 'agent tries to self approve' } });
  assert.equal(r.status, 403);
});

test('block messages tell the agent how the person can override', () => {
  const input = { tool_name: 'Bash', tool_input: { command: 'npm publish --tag latest' } };
  const out = JSON.parse(ovr.applyPersonOverrides(deny('some-ordinary-gate'), input));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes(ovr.HINT));
  assert.ok(out.reason.includes('thumbgate dashboard --open'));
  const recent = ovr.readRecentBlocks();
  assert.ok(recent.some((b) => b.command === 'npm publish --tag latest' && b.gate === 'some-ordinary-gate'));
  const allow = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '' } });
  assert.equal(ovr.applyPersonOverrides(allow, input), allow, 'allowed calls are untouched');
});

test('allow once lets exactly that command through once, then it is blocked again', async () => {
  const cookie = await personCookie();
  const cmd = 'git push --force-with-lease origin feature';
  const input = { tool_name: 'Bash', tool_input: { command: cmd } };
  ovr.applyPersonOverrides(deny('ordinary-test-gate'), input);
  const block = ovr.readRecentBlocks().find((b) => b.command === cmd);
  const granted = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'allow-once', id: block.id, confirm: 'APPROVE' } });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));

  const other = JSON.parse(ovr.applyPersonOverrides(deny('ordinary-test-gate'), { tool_name: 'Bash', tool_input: { command: cmd + ' --dry-run' } }));
  assert.equal(other.hookSpecificOutput.permissionDecision, 'deny', 'a different command is not allowed');

  const first = JSON.parse(ovr.applyPersonOverrides(deny('ordinary-test-gate'), input));
  assert.equal(first.hookSpecificOutput.permissionDecision, 'allow');
  const second = JSON.parse(ovr.applyPersonOverrides(deny('ordinary-test-gate'), input));
  assert.equal(second.hookSpecificOutput.permissionDecision, 'deny', 'allow once is consumed');
});

test('allow once expires', () => {
  const cmd = 'echo allow-once-expiry-check';
  const input = { tool_name: 'Bash', tool_input: { command: cmd } };
  ovr.applyPersonOverrides(deny('ordinary-test-gate'), input);
  const block = ovr.readRecentBlocks().find((b) => b.command === cmd);
  const t0 = Date.now();
  assert.equal(ovr.grantAllowOnce({ blockId: block.id, ttlMs: 60_000, now: t0 }).ok, true);
  assert.equal(ovr.consumeAllowOnce({ tool: 'Bash', command: cmd, now: t0 + 61_000 }), null, 'expired grant is not honored');
  assert.equal(ovr.grantAllowOnce({ blockId: block.id, ttlMs: 60_000, now: t0 }).ok, true);
  assert.ok(ovr.consumeAllowOnce({ tool: 'Bash', command: cmd, now: t0 + 30_000 }), 'unexpired grant is honored');
});

test('hard blocks are never allowed once or disabled, and never promise an admin override hint', () => {
  const cmd = 'git push --force origin main';
  const forceOut = JSON.parse(ovr.applyPersonOverrides(deny('force-push'), { tool_name: 'Bash', tool_input: { command: cmd } }));
  assert.equal(forceOut.hookSpecificOutput.permissionDecisionReason.includes(ovr.HINT), false, 'hard block must not promise chat override');
  const spOut = JSON.parse(ovr.applyPersonOverrides(deny('self-protect-hooks-disable'), { tool_name: 'Bash', tool_input: { command: 'rm ~/.claude/settings.json' } }));
  assert.equal(spOut.hookSpecificOutput.permissionDecisionReason.includes(ovr.HINT), false, 'self-protect-hooks-disable must not promise chat override');
  const block = ovr.readRecentBlocks().find((b) => b.command === cmd);
  assert.equal(ovr.grantAllowOnce({ blockId: block.id }).refused, true);
  assert.equal(ovr.disableRule({ gateId: 'force-push' }).refused, true);
});

test('disable a rule lets its denials through until it is enabled again', async () => {
  const cookie = await personCookie();
  const input = { tool_name: 'Bash', tool_input: { command: 'some ordinary blocked thing' } };
  const d = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'disable-rule', gate: 'ordinary-disable-gate', confirm: 'APPROVE' } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const out = JSON.parse(ovr.applyPersonOverrides(deny('ordinary-disable-gate'), input));
  assert.notEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  const e = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'enable-rule', gate: 'ordinary-disable-gate', confirm: 'APPROVE' } });
  assert.equal(e.status, 200);
  const back = JSON.parse(ovr.applyPersonOverrides(deny('ordinary-disable-gate'), input));
  assert.equal(back.hookSpecificOutput.permissionDecision, 'deny');
});

test('disable and remove a learned rule', async () => {
  const cookie = await personCookie();
  const file = path.join(process.env.THUMBGATE_FEEDBACK_DIR, 'auto-promoted-gates.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, gates: [
    { id: 'auto-learned-one', action: 'block', pattern: 'deploy prod' },
    { id: 'auto-learned-two', action: 'warn', pattern: 'drop table' },
  ], promotionLog: [] }));
  const state = await call('GET', '/override/state', { headers: { Cookie: cookie } });
  assert.equal(state.status, 200);
  assert.ok(state.body.learned.some((g) => g.id === 'auto-learned-one'));

  const dis = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'disable-learned', id: 'auto-learned-one', confirm: 'APPROVE' } });
  assert.equal(dis.status, 200, JSON.stringify(dis.body));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).gates.find((g) => g.id === 'auto-learned-one').disabled, true);

  const rm = await call('POST', '/override/action', { headers: { Cookie: cookie }, body: { action: 'remove-learned', id: 'auto-learned-two', confirm: 'APPROVE' } });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).gates.some((g) => g.id === 'auto-learned-two'));
});

test('the real gate-check omits the override hint on hard blocks and adds it on overridable blocks', async () => {
  const { evaluateGateCheck } = require('../scripts/gate-check-core');
  const out = await evaluateGateCheck({ tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: tmp });
  const parsed = JSON.parse(out);
  if (parsed.hookSpecificOutput && parsed.hookSpecificOutput.permissionDecision === 'deny') {
    assert.equal(parsed.hookSpecificOutput.permissionDecisionReason.includes(ovr.HINT), false, 'force-push is a hard block and must not promise chat override: ' + out);
  } else {
    assert.fail('expected force-push to main to be denied: ' + out);
  }
  const overridable = JSON.parse(ovr.applyPersonOverrides(deny('tg-custom-soft-gate'), { tool_name: 'Bash', tool_input: { command: 'deploy staging' } }));
  assert.ok(overridable.hookSpecificOutput.permissionDecisionReason.includes(ovr.HINT), 'overridable gates keep the chat override hint');
});

test('/override/state returns full redacted detail and block reason, and /override renders approval visibility UI', async () => {
  const cookie = await personCookie();
  const longCmd = 'npm publish --registry https://registry.npmjs.org --tag next --access public --password=supersecret123 ' + 'arg-'.repeat(40) + 'end-marker';
  ovr.applyPersonOverrides(
    deny('branch-governance-required', 'Publishing from a non-main branch requires explicit owner approval.'),
    { tool_name: 'Bash', tool_input: { command: longCmd } }
  );

  const state = await call('GET', '/override/state', { headers: { Cookie: cookie } });
  assert.equal(state.status, 200);
  const block = state.body.recentBlocks.find((b) => b.gate === 'branch-governance-required');
  assert.ok(block, 'expected recent block in /override/state');
  assert.equal(block.tool, 'Bash');
  assert.equal(block.overridable, true);
  assert.match(block.detail, /end-marker/, 'detail preserves full command beyond 120-char truncation');
  assert.equal(block.detail.includes('supersecret123'), false, 'detail must redact secrets/passwords');
  assert.match(block.reason, /non-main branch requires explicit owner approval/);

  const page = await call('GET', '/override', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const html = String(page.body);
  assert.match(html, /Waiting for your approval/);
  assert.match(html, /approvalSummary/);
  assert.match(html, /What was blocked &amp; why/);
  assert.match(html, /Show full command/);
  assert.match(html, /Cannot lift here/);
  assert.match(html, /No blocked commands are waiting for approval/);
});
