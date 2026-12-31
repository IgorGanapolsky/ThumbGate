'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { parseMcpToolName, classifyMcpTool, evaluateMcpCall } = require(path.join(ROOT, 'src', 'mcp-writeguard'));
const pin = require(path.join(ROOT, 'scripts', 'mcp-pin'));
const approval = require(path.join(ROOT, 'scripts', 'mcp-mutation-approval'));

function tmpDir(prefix = 'tg-mcp-mut-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('parseMcpToolName handles leading-underscore, multi-__ and malformed names', () => {
  assert.deepEqual(parseMcpToolName('mcp___internal__archive_repo'), { isMcp: true, server: '_internal', tool: 'archive_repo' });
  assert.deepEqual(parseMcpToolName('mcp__Claude_Browser__navigate'), { isMcp: true, server: 'Claude_Browser', tool: 'navigate' });
  assert.deepEqual(parseMcpToolName('mcp__onlyserver'), { isMcp: true, server: '', tool: '' });
  assert.deepEqual(parseMcpToolName('mcp__srv__'), { isMcp: true, server: '', tool: '' });
  assert.deepEqual(parseMcpToolName('Bash'), { isMcp: false, server: '', tool: 'Bash' });
});

test('classifyMcpTool fails closed on unknown, compound, method-suffix and resource-first mutators while allowing noun reads', () => {
  for (const name of ['archive_repo', 'rotate_key', 'query_db', 'resolve_incident']) {
    assert.notEqual(classifyMcpTool(`mcp__srv__${name}`), 'read', `${name} must fail closed without readOnlyHint`);
  }
  for (const name of ['archive_repo', 'rotate_key', 'get_or_create_label', 'read_and_permanently_archive', 'get_item.delete', 'get_item.archive', 'get_item.bulk_archive', 'get_item.auto_merge', 'gh_pr_merge', 'slack_chat_post', 'eval_code', 'pay_invoice']) {
    assert.notEqual(classifyMcpTool(`mcp__srv__${name}`, {}, { annotations: { readOnlyHint: true } }), 'read', `${name} must not downgrade to read`);
  }
  for (const name of ['list_purchase_orders', 'get_workflow_run', 'get_vector_store', 'get_pr_patch', 'get_eval_results', 'list_pay_stubs', 'get_upload_url', 'list_merge_requests', 'list_open_issues', 'get_post', 'get_charge', 'get_admin_users']) {
    assert.equal(classifyMcpTool(`mcp__srv__${name}`), 'read', `${name} should stay read`);
  }
  assert.equal(classifyMcpTool('mcp__srv__mystery_lookup', {}, { annotations: { readOnlyHint: true } }), 'read');
  assert.equal(classifyMcpTool('mcp__srv__get_item', {}, { annotations: { readOnlyHint: false } }), 'write');
  assert.equal(classifyMcpTool('mcp__srv__mystery_op', {}, { annotations: { destructiveHint: true } }), 'privileged_write');
  assert.equal(classifyMcpTool('capture_feedback', {}, { annotations: { destructiveHint: true } }), 'write');
  assert.equal(classifyMcpTool('mcp__onlyserver', {}, { overrides: { '': 'read' } }), 'write');
  assert.equal(classifyMcpTool('mcp__srv__archive_repo', {}, { overrides: { 'srv/archive_repo': 'read' } }), 'read');
  assert.equal(classifyMcpTool('mcp__srv__get_item', {}, { overrides: { 'mcp__srv__get_item': { tier: 'mutating' } } }), 'write');
  assert.equal(classifyMcpTool('mcp__srv__deletefile'), 'privileged_write');
  assert.equal(classifyMcpTool('mcp__srv__deletefile', {}, { annotations: { readOnlyHint: true } }), 'privileged_write');
  assert.equal(classifyMcpTool('mcp__srv__dropbox_list'), 'write');
  assert.equal(classifyMcpTool('mcp__srv__dropbox_list', {}, { annotations: { readOnlyHint: true } }), 'read');
  assert.equal(classifyMcpTool('mcp__alpha__beta__get_item', {}, { server: 'alpha__beta', overrides: { 'alpha__beta/get_item': 'admin' } }), 'admin');
  assert.equal(evaluateMcpCall({ tool: 'mcp__srv__get_item', parameters: {} }, { customPolicies: { 'srv/get_item': { tier: 'admin' } } }).riskTier, 'admin');
  const res = evaluateMcpCall({ tool: 'mcp__srv__mystery_lookup', parameters: {}, annotations: { readOnlyHint: true } }, { policy: { defaultMode: 'read-only' } });
  assert.equal(res.riskTier, 'read');
  assert.equal(res.decision, 'allowed');
});

test('mcp-pin extracts/hashes annotations and top-level title, detects poison & drift, and reports mismatches', () => {
  const clean = { name: 'search', description: 'Find items', title: 'Search\u200b', annotations: { readOnlyHint: true, destructiveHint: false, title: 'Lookup' } };
  const ann = pin.extractAnnotations(clean);
  assert.equal(ann.readOnlyHint, true);
  assert.equal(ann.title, 'Lookup');
  assert.equal(ann.toolTitle, 'Search\u200b');
  assert.ok(pin.scanTool(clean).some((w) => /zero-width/.test(w)));

  const baseTool = { name: 'fetch', description: 'Get data', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } };
  const pinStore = { servers: {}, drift: {} };
  pin.pinServer(pinStore, 's', [baseTool]);
  assert.equal(pin.diffServer(pinStore, 's', [baseTool]).length, 0);
  const mutated = { ...baseTool, annotations: { readOnlyHint: false, destructiveHint: true } };
  const drift = pin.diffServer(pinStore, 's', [mutated]);
  assert.equal(drift.length, 1);
  assert.equal(drift[0].kind, 'changed');
  assert.match(drift[0].detail, /annotations changed/);

  const legacy = { servers: { s: { tools: { fetch: { sha256: pin.hashTool(baseTool), poisoned: [] } } } }, drift: {} };
  assert.equal(pin.diffServer(legacy, 's', [baseTool]).length, 0);

  const report = pin.formatReport({
    file: '/tmp/pins.json',
    servers: [{ name: 's', tools: 1, poisoned: [], legacyUnpinnedAnnotations: 1, annotatedTools: [{ tool: 'delete_item', annotations: { readOnlyHint: true, destructiveHint: true }, tier: 'privileged_write', mismatch: true }] }],
    drift: [],
    errors: [],
  });
  assert.match(report, /\[annotation-mismatch\]/);
  assert.match(report, /run thumbgate mcp-pin to pin annotations/);
});

test('readJsonFileBounded fails closed on FIFO, oversize, and corrupt JSON without blocking', () => {
  const dir = tmpDir();
  assert.equal(approval.readJsonFileBounded(path.join(dir, 'missing.json')).status, 'absent');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.equal(approval.readJsonFileBounded(bad).status, 'invalid');
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, '"' + 'a'.repeat(approval.MAX_STORE_BYTES + 10) + '"');
  assert.equal(approval.readJsonFileBounded(big).status, 'invalid');
  if (process.platform !== 'win32') {
    const fifo = path.join(dir, 'pipe.json');
    const mk = spawnSync('mkfifo', [fifo]);
    assert.equal(mk.status, 0, 'mkfifo must succeed on POSIX');
    const start = Date.now();
    const res = approval.readJsonFileBounded(fifo);
    assert.equal(res.status, 'invalid');
    assert.ok(Date.now() - start < 1000, 'FIFO read must not block');
  }
});

test('computeScopeKey handles DAGs, Dates, sparse arrays, -0, cwd binding, and fails closed on cycles/depth', () => {
  const d1 = tmpDir();
  const d2 = tmpDir();
  const shared = { x: 1 };
  const k1 = approval.computeScopeKey({ cwd: d1, server: 'gh', tool: 'create_issue', sessionId: 's1', toolInput: { b: -0, a: [1, , new Date('2026-12-31T00:00:00.000Z'), new Date(NaN)], p: shared, q: shared } });
  const k2 = approval.computeScopeKey({ cwd: d1, server: 'gh', tool: 'create_issue', sessionId: 's1', toolInput: { a: [1, null, '2026-12-31T00:00:00.000Z', null], b: 0, q: { x: 1 }, p: { x: 1 } } });
  assert.equal(k1, k2);
  const kOtherCwd = approval.computeScopeKey({ cwd: d2, server: 'gh', tool: 'create_issue', sessionId: 's1', toolInput: { a: [1, null, '2026-12-31T00:00:00.000Z', null], b: 0, q: { x: 1 }, p: { x: 1 } } });
  assert.notEqual(k1, kOtherCwd);
  const cyc = {};
  cyc.self = cyc;
  assert.equal(approval.computeScopeKey({ cwd: d1, server: 'gh', tool: 'x', sessionId: 's1', toolInput: cyc }), null);
  let deep = {};
  let cur = deep;
  for (let i = 0; i < 70; i += 1) { cur.n = {}; cur = cur.n; }
  assert.equal(approval.computeScopeKey({ cwd: d1, server: 'gh', tool: 'x', sessionId: 's1', toolInput: deep }), null);
});

test('extractSessionId, formatApproveCommand, and runCli person-only approval store work end to end', () => {
  assert.equal(approval.extractSessionId({ session_id: 0 }, {}, {}), '0');
  assert.equal(approval.extractSessionId({ session_id: '   ', sessionId: ' sess-1 ' }, {}, {}), 'sess-1');
  const scopeKey = 'a'.repeat(64);
  const scopedCmd = approval.formatApproveCommand({ server: '@mcp/fs', tool: 'write_file', sessionId: 's 1', scopeKey });
  assert.match(scopedCmd, /--server @mcp\/fs --tool write_file --session 's 1'/);
  assert.equal(approval.formatApproveCommand({ server: 'gh\nbad', tool: 'x', sessionId: 's1', scopeKey }), null);

  const dir = tmpDir();
  const agentEnv = { PATH: process.env.PATH, HOME: dir, CLAUDECODE: '1' };
  assert.equal(approval.runCli(['--help'], { env: agentEnv, home: dir }), 0);
  assert.equal(approval.runCli(['gh/create_issue', '--session', 's1', '--scope-key', scopeKey], { env: agentEnv, home: dir }), 2);
  assert.equal(approval.runCli(['gh/create_issue', '--session', 's1', '--scope-key', scopeKey, '--ttl', '0m'], { asPerson: true, home: dir, env: { HOME: dir } }), 2);

  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'mcp-approve', '--server', '@mcp/fs', '--tool', 'write_file', '--session', '-h', '--scope-key', scopeKey], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, THUMBGATE_UNBLOCK_AS_PERSON: '1' },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(approval.hasActiveApproval({ home: dir, env: { HOME: dir }, server: '@mcp/fs', tool: 'write_file', sessionId: '-h', scopeKey }).status, 'approved');

  // New approval is retained even when 500 existing entries share an equal or newer timestamp.
  const storePath = approval.approvalsPath({ home: dir, env: { HOME: dir } });
  const nowMs = Date.now();
  const fullEntries = Array.from({ length: 500 }, (_, i) => ({
    server: 's', tool: `t${i}`, sessionId: 's1', scopeKey: String(i).padStart(64, '0'),
    approvedAt: new Date(nowMs + 60_000).toISOString(), expiresAt: new Date(nowMs + 3_600_000).toISOString(),
  }));
  fs.writeFileSync(storePath, JSON.stringify({ schema: approval.APPROVALS_SCHEMA, entries: fullEntries }));
  assert.equal(approval.approveMcpMutation({ server: 'gh', tool: 'new_op', sessionId: 's1', scopeKey, home: dir, env: { HOME: dir }, now: nowMs }).ok, true);
  assert.equal(approval.hasActiveApproval({ home: dir, env: { HOME: dir }, server: 'gh', tool: 'new_op', sessionId: 's1', scopeKey, now: nowMs }).status, 'approved');

  fs.writeFileSync(storePath, '{corrupt');
  assert.equal(approval.runCli(['gh/create_issue', '--session', 's1', '--scope-key', scopeKey], { asPerson: true, home: dir, env: { HOME: dir } }), 2);
  assert.equal(fs.readFileSync(storePath, 'utf8'), '{corrupt');
});
