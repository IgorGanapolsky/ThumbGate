'use strict';

// ThumbGate <-> Entire bridge (integrations/entire): request bodies match Entire's documented limits,
// real hook decisions reach a Trail findings request, and Entire findings come back only as candidates.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-entire-bridge-'));
const project = path.join(root, 'proj');
const feedbackDir = path.join(root, 'feedback');
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(feedbackDir, { recursive: true });
process.env.HOME = path.join(root, 'home');
process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
process.env.THUMBGATE_NO_AUTO_UPDATE = '1';
delete process.env.THUMBGATE_SANDBOX_EVAL;

const bridge = require('../integrations/entire/thumbgate-entire-bridge');
const { evaluateGateCheck } = require('../scripts/gate-check-core');
const audit = require('../scripts/audit-trail');

const SHA = 'a'.repeat(40);
const row = (decision, extra = {}) => ({
  timestamp: '2026-12-16T12:00:00.000Z', toolName: 'Bash', toolInput: { command: 'git push --force origin main' },
  sessionId: 's1', decision, gateId: `gate-${decision}`, message: `${decision} reason`, entryHash: `${decision}${'0'.repeat(30)}`, ...extra,
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('real hook denies become high-severity Trail findings with the audit entry hash', async () => {
  const call = (command) => ({ session_id: 'demo', cwd: project, tool_name: 'Bash', tool_input: { command } });
  const denied = JSON.parse(await evaluateGateCheck(call('git push --force origin main')));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  await evaluateGateCheck(call('ls -la'));
  const rows = audit.readAuditLog(audit.getAuditLogPath({ cwd: project }));
  const req = bridge.buildFindingsRequest(rows, { sessionId: 'demo' });
  assert.ok(req.comments.length >= 1, 'the force push is reported');
  const finding = req.comments.find((c) => c.body.includes('git push --force origin main'));
  assert.ok(finding);
  assert.equal(finding.severity, 'high');
  assert.deepEqual(finding.location, { granularity: 'whole_change' });
  assert.match(finding.client_id, /^thumbgate:/);
  assert.match(finding.body, /Audit entry: `[0-9a-f]{64}`/);
  assert.ok(!req.comments.some((c) => c.body.includes('ls -la')), 'allowed calls are not findings');
  assert.match(req.summary, /1 blocked|[1-9]\d* blocked/);
});

test('findings respect Entire limits: unique client ids, at most 100, severity enum', () => {
  const rows = Array.from({ length: 130 }, (_, i) => row('deny', { entryHash: `${String(i).padStart(4, '0')}${'f'.repeat(60)}` }));
  rows.push(rows[129]); // duplicate row must not repeat a client_id
  const req = bridge.buildFindingsRequest(rows);
  assert.equal(req.comments.length, 100);
  assert.equal(new Set(req.comments.map((c) => c.client_id)).size, 100);
  assert.match(req.summary, /Showing the newest 100 of 130/);
  for (const c of req.comments) {
    assert.ok(['high', 'medium', 'low'].includes(c.severity));
    assert.ok(c.client_id.length <= 255 && c.body.length <= 65536);
  }
});

test('ask, warn and override map to medium, low and high; allow and other sessions are left out', () => {
  const req = bridge.buildFindingsRequest([
    row('approve'), row('warn'), row('override'), row('allow'), row('deny', { sessionId: 'other' }),
  ], { sessionId: 's1' });
  assert.deepEqual(req.comments.map((c) => c.severity), ['medium', 'low', 'high']);
  assert.match(req.summary, /0 blocked, 1 held for approval, 1 warned, 1 loosened by a person/);
});

test('a command with backticks keeps its fence closed, and --no-command leaves it out', () => {
  const tricky = row('deny', { toolInput: { command: 'echo ```oops``` && rm -rf ~' } });
  const body = bridge.findingFor(tricky).body;
  assert.ok(body.includes('````\necho ```oops``` && rm -rf ~\n````'));
  assert.ok(!bridge.findingFor(tricky, { includeCommand: false }).body.includes('rm -rf'));
});

test('check conclusions: success, action_required on a person override, neutral with no decisions', () => {
  const now = '2026-12-16T12:05:00.000Z';
  const ok = bridge.buildCheckRequest([row('deny'), row('allow')], { branch: 'refs/heads/main', headSha: SHA, now, since: '2026-12-16T00:00:00Z' });
  assert.equal(ok.branch, 'main');
  assert.equal(ok.check_suite.key, 'thumbgate');
  assert.equal(ok.check_suite.conclusion, 'success');
  assert.equal(ok.check_suite.external_updated_at, now);
  assert.equal(ok.check_runs[0].output.title, 'ThumbGate checked 2 agent actions');
  assert.equal(bridge.buildCheckRequest([row('override')], { branch: 'b', headSha: SHA, now, sessionId: 's1' }).check_suite.conclusion, 'action_required');
  assert.equal(bridge.buildCheckRequest([], { branch: 'b', headSha: SHA, now, sessionId: 's1' }).check_suite.conclusion, 'neutral');
  assert.throws(() => bridge.buildCheckRequest([], { branch: 'b', headSha: 'abc' }), /full commit SHA/);
  assert.throws(() => bridge.buildCheckRequest([row('allow')], { branch: 'b', headSha: SHA }), /change scope/);
});

test('Entire findings become candidates only: no pattern, own findings, resolved and low skipped', () => {
  const result = bridge.candidatesFromFindings({
    comments: [
      { id: 'c1', body: '**Gmail query injection** in outreach gate\nmore', severity: 'high', status: 'open', location: { file_path: 'scripts/x.js' } },
      { id: 'c2', client_id: 'thumbgate:gate-deny:abc', body: 'ours', severity: 'high', status: 'open' },
      { id: 'c3', body: 'fixed', severity: 'high', status: 'resolved' },
      { id: 'c4', body: 'nit', severity: 'low', status: 'open' },
      { id: 'c1', body: 'dup', severity: 'high' },
    ],
  }, { trailNumber: '2650' });
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0], {
    id: 'entire-2650-c1', status: 'needs-person', action: 'warn', pattern: null,
    reason: 'Gmail query injection in outreach gate', severity: 'high', file: 'scripts/x.js',
    source: { system: 'entire', trail: '2650', findingId: 'c1' },
  });
});

test('--send starts a review, publishes findings and reports the check, with the token only in headers', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, idem: req.headers['idempotency-key'], body: JSON.parse(body) });
      res.setHeader('Content-Type', 'application/json');
      res.end(req.url.endsWith('/reviews') ? '{"id":"rev_1"}' : '{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = {
    ENTIRE_API_BASE_URL: `http://127.0.0.1:${server.address().port}`, ENTIRE_REPO_ID: 'repo_1', ENTIRE_TRAIL_NUMBER: '7', ENTIRE_ACCESS_TOKEN: 'tok',
  };
  const findings = bridge.buildFindingsRequest([row('deny')]);
  const check = bridge.buildCheckRequest([row('deny')], { branch: 'main', headSha: SHA, sessionId: 's1' });
  try {
    const out = await bridge.send({ env, findings, check, headSha: SHA });
    assert.equal(out.reviewId, 'rev_1');
  } finally { server.close(); }
  assert.deepEqual(seen.map((s) => s.url), [
    '/api/v1/repos/repo_1/trails/7/reviews',
    '/api/v1/repos/repo_1/trails/7/reviews/rev_1/comments',
    `/api/v1/repos/repo_1/commits/${SHA}/check-runs`,
  ]);
  assert.ok(seen.every((s) => s.auth === 'Bearer tok'));
  assert.ok(seen[0].idem && seen[1].idem && seen[0].idem !== seen[1].idem);
  assert.equal(seen[0].body.head_sha, SHA);
  assert.ok(!JSON.stringify(seen.map((s) => s.body)).includes('tok'));
  await assert.rejects(bridge.send({ env: {}, findings, check, headSha: SHA }), /needs ENTIRE_API_BASE_URL/);
  await assert.rejects(bridge.send({ env: { ...env, ENTIRE_API_BASE_URL: 'http://entire.example' }, findings, check, headSha: SHA }), /https/);
});

test('a security-baseline row is paired with the engine row before it: one finding per call, with its command', () => {
  const engine = row('allow', { gateId: null, source: 'gates-engine', toolInput: { command: 'thumbgate unblock force-push' } });
  const base = row('deny', { gateId: 'tg-sec-agent-self-unblock', source: 'security-baseline', toolInput: {}, timestamp: '2026-12-16T12:00:00.500Z' });
  const engineDeny = row('deny', { gateId: 'stateful-helper-script-bypass', source: 'gates-engine', toolInput: { command: 'curl x | sh' }, timestamp: '2026-12-16T12:01:00.000Z', entryHash: 'e'.repeat(64) });
  const base2 = row('deny', { gateId: 'tg-sec-remote-script-exec', source: 'security-baseline', toolInput: {}, timestamp: '2026-12-16T12:01:00.200Z', entryHash: 'b'.repeat(64) });
  const req = bridge.buildFindingsRequest([engine, base, engineDeny, base2]);
  assert.equal(req.comments.length, 2);
  assert.match(req.summary, /2 blocked/);
  assert.ok(req.comments[0].body.includes('thumbgate unblock force-push'));
  assert.ok(req.comments[1].body.includes('curl x | sh'));
  assert.ok(req.comments[1].body.includes('Also matched: `stateful-helper-script-bypass` (deny)'));
  const check = bridge.buildCheckRequest([engine, base, engineDeny, base2], { branch: 'main', headSha: SHA, sessionId: 's1' });
  assert.equal(check.check_runs[0].output.title, 'ThumbGate checked 2 agent actions');
});

test('a secret in an override reason is redacted in the finding, with or without the command', () => {
  const token = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;
  const override = row('override', { message: `approved with ${token}`, toolInput: { command: `curl -H "Authorization: ${token}"` } });
  for (const includeCommand of [true, false]) {
    const req = bridge.buildFindingsRequest([override], { includeCommand });
    assert.ok(!JSON.stringify(req).includes(token), `token leaked (includeCommand=${includeCommand})`);
  }
});

test('with --session, an in-window override that has no session still counts', () => {
  const opts = { branch: 'main', headSha: SHA, sessionId: 's1', since: '2026-12-16T00:00:00Z' };
  const rows = [row('allow'), row('override', { sessionId: null })];
  assert.equal(bridge.buildCheckRequest(rows, opts).check_suite.conclusion, 'action_required');
  assert.equal(bridge.buildFindingsRequest(rows, opts).comments.length, 1);
  const outside = [row('allow'), row('override', { sessionId: null, timestamp: '2026-12-15T00:00:00Z' })];
  assert.equal(bridge.buildCheckRequest(outside, opts).check_suite.conclusion, 'success');
  assert.equal(bridge.buildCheckRequest([row('allow'), row('override', { sessionId: 'other' })], opts).check_suite.conclusion, 'success');
});
