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
const baseline = require(path.join(ROOT, 'scripts', 'security-baseline'));
const gates = require(path.join(ROOT, 'scripts', 'gates-engine'));
const selfProtect = require(path.join(ROOT, 'scripts', 'self-protection'));
const adminOverride = require(path.join(ROOT, 'scripts', 'admin-override'));
const unblock = require(path.join(ROOT, 'scripts', 'unblock'));
const feedbackLoop = require(path.join(ROOT, 'scripts', 'feedback-loop'));
const { settingsOnlyFloor } = require(path.join(ROOT, 'scripts', 'hook-pre-tool-use'));


function tmpDir(prefix = 'tg-mcp-mut-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
}

function makePinnedEnv(toolsByServer = {}) {
  const dir = tmpDir();
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const servers = {};
  for (const [srv, list] of Object.entries(toolsByServer)) {
    const tools = {};
    for (const t of list) {
      const annotations = pin.extractAnnotations(t);
      tools[t.name] = {
        sha256: pin.hashTool(t),
        annotationsSha256: pin.hashAnnotations(annotations),
        ...(annotations ? { annotations } : {}),
        poisoned: pin.scanTool(t),
      };
    }
    servers[srv] = { pinnedAt: new Date().toISOString(), tools };
  }
  const pinsFile = path.join(cwd, '.thumbgate', 'mcp-pins.json');
  writeJson(pinsFile, { schema: 'thumbgate.mcp-pins/1', servers, drift: {} });
  return { dir, home, cwd, pinsFile, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home } };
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

// =========================================================================
// Part 2: Security baseline gate, overrides, hook plumbing, self-protection
// =========================================================================

test('checkMcpMutationGate: unpinned stays allow; pinned reads pass; pinned mutations ask once per exact input+session+cwd', () => {
  const unpinned = tmpDir();
  const uRes = baseline.evaluateSecurityBaseline(
    { tool_name: 'mcp__gh__create_issue', tool_input: { title: 'hi' }, session_id: 's1' },
    { cwd: unpinned, home: unpinned, env: { PATH: process.env.PATH, HOME: unpinned } },
  );
  assert.equal(uRes.decision, 'allow');

  const envObj = makePinnedEnv({
    gh: [
      { name: 'list_purchase_orders', description: 'List orders', inputSchema: { type: 'object' } },
      { name: 'create_issue', description: 'Create an issue', inputSchema: { type: 'object' } },
      { name: 'mystery_lookup', description: 'Lookup', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ],
  });
  // Corrupt approvals store must NOT break read-only tools.
  fs.mkdirSync(path.join(envObj.home, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(envObj.home, '.thumbgate', 'mcp-approvals.json'), '{bad');
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__list_purchase_orders', tool_input: {}, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env }).decision, 'allow');
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__mystery_lookup', tool_input: {}, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env }).decision, 'allow');
  // Corrupt approvals fails closed on mutating call.
  const corruptMut = baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'A' }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env });
  assert.equal(corruptMut.decision, 'ask');
  assert.equal(corruptMut.top.gate, 'tg-sec-mcp-mutating');
  fs.unlinkSync(path.join(envObj.home, '.thumbgate', 'mcp-approvals.json'));

  // First mutating call asks with exact scopeKey command, escalates under strict, survives HOTFIX_BYPASS.
  const ask1 = baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'A', labels: ['bug'] }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env });
  assert.equal(ask1.decision, 'ask');
  assert.equal(ask1.top.gate, 'tg-sec-mcp-mutating');
  const m = /--scope-key ([0-9a-f]{64})/.exec(ask1.top.message);
  assert.ok(m, ask1.top.message);
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'A', labels: ['bug'] }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: { ...envObj.env, THUMBGATE_STRICT_ENFORCEMENT: '1' } }).decision, 'deny');
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'A', labels: ['bug'] }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: { ...envObj.env, THUMBGATE_HOTFIX_BYPASS: '1' } }).decision, 'ask');

  // Person approves once -> exact repeat passes (even with reordered keys); changed input or session asks again.
  assert.equal(approval.runCli(['gh/create_issue', '--session', 's1', '--scope-key', m[1]], { asPerson: true, home: envObj.home, cwd: envObj.cwd, env: envObj.env }), 0);
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { labels: ['bug'], title: 'A' }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env }).decision, 'allow');
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'B', labels: ['bug'] }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env }).decision, 'ask');
  assert.equal(baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__create_issue', tool_input: { title: 'A', labels: ['bug'] }, session_id: 's2' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env }).decision, 'ask');
});

test('own-server exemptions, spoofed remote-devices, malformed mcp__*, and corrupt pins fail closed', () => {
  const envObj = makePinnedEnv({ gh: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }] });
  const forcedEnv = { ...envObj.env, THUMBGATE_MCP_MUTATION_GATE: '1' };
  for (const okTool of ['mcp__thumbgate__capture_feedback', 'mcp__plugin_thumbgate_thumbgate__capture_feedback', 'mcp__remote-devices__thumbgate__capture_feedback']) {
    const r = baseline.evaluateSecurityBaseline({ tool_name: okTool, tool_input: { x: 1 }, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: forcedEnv });
    assert.equal(r.findings.filter((f) => f.gate === 'tg-sec-mcp-mutating').length, 0, okTool);
  }
  for (const badTool of ['mcp__remote-devices__thumbgate__other__delete', 'mcp__thumbgate__a__b']) {
    const r = baseline.evaluateSecurityBaseline({ tool_name: badTool, tool_input: {}, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: forcedEnv });
    assert.equal(r.findings.some((f) => f.gate === 'tg-sec-mcp-mutating'), true, `${badTool} must fail closed`);
  }
  const malformed = baseline.evaluateSecurityBaseline({ tool_name: 'mcp__onlyserver', tool_input: {}, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env });
  assert.equal(malformed.findings.some((f) => f.gate === 'tg-sec-mcp-mutating'), true, 'malformed mcp__* must fail closed when pins exist');
  fs.writeFileSync(envObj.pinsFile, '{invalid');
  const badPin = baseline.evaluateSecurityBaseline({ tool_name: 'mcp__gh__search', tool_input: {}, session_id: 's1' }, { cwd: envObj.cwd, home: envObj.home, env: envObj.env });
  assert.equal(badPin.findings.some((f) => f.gate === 'tg-sec-mcp-pin'), true);
  assert.equal(badPin.findings.some((f) => f.gate === 'tg-sec-mcp-mutating'), true);
});

test('settingsOnlyFloor passes raw MCP wire input and non-shadowed sessionId to baseline', () => {
  const envObj = makePinnedEnv({ gh: [{ name: 'create_issue', description: 'Create', inputSchema: { type: 'object' } }] });
  const rawInput = { title: 'RawWire', nested: { a: 1 } };
  const rawEnvelope = { tool_name: 'mcp__gh__create_issue', tool_input: rawInput, session_id: '', sessionId: 'sess-real', cwd: envObj.cwd };
  const scopeKey = approval.computeScopeKey({ cwd: envObj.cwd, server: 'gh', tool: 'create_issue', sessionId: 'sess-real', toolInput: rawInput });
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedStrict = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  const savedMode = process.env.THUMBGATE_GOVERNANCE_MODE;
  const savedEnf = process.env.THUMBGATE_ENFORCEMENT;
  const savedGate = process.env.THUMBGATE_MCP_MUTATION_GATE;
  try {
    process.env.HOME = envObj.home;
    process.env.USERPROFILE = envObj.home;
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    delete process.env.THUMBGATE_GOVERNANCE_MODE;
    delete process.env.THUMBGATE_ENFORCEMENT;
    delete process.env.THUMBGATE_MCP_MUTATION_GATE;
    const before = settingsOnlyFloor('mcp__gh__create_issue', { title: 'CanonicalizedDifferent' }, rawEnvelope);
    assert.ok(before, 'must ask before approval is granted');
    assert.equal(before.decision, 'ask');
    assert.match(before.reason, /\[GATE:tg-sec-mcp-mutating\]/);
    assert.ok(before.reason.includes(scopeKey), 'scopeKey must hash raw input.tool_input and non-shadowed sessionId');
    assert.equal(approval.runCli(['gh/create_issue', '--session', 'sess-real', '--scope-key', scopeKey], { asPerson: true, home: envObj.home, cwd: envObj.cwd, env: envObj.env }), 0);
    const after = settingsOnlyFloor('mcp__gh__create_issue', { title: 'CanonicalizedDifferent' }, rawEnvelope);
    assert.equal(after, null, 'approved exact raw input + sessionId must pass');
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    if (savedStrict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT; else process.env.THUMBGATE_STRICT_ENFORCEMENT = savedStrict;
    if (savedMode === undefined) delete process.env.THUMBGATE_GOVERNANCE_MODE; else process.env.THUMBGATE_GOVERNANCE_MODE = savedMode;
    if (savedEnf === undefined) delete process.env.THUMBGATE_ENFORCEMENT; else process.env.THUMBGATE_ENFORCEMENT = savedEnf;
    if (savedGate === undefined) delete process.env.THUMBGATE_MCP_MUTATION_GATE; else process.env.THUMBGATE_MCP_MUTATION_GATE = savedGate;
  }
});

test('blanket unblock/admin-override refuse tg-sec-mcp-mutating and feedback-loop scrubs mcp-approve', () => {
  assert.equal(adminOverride.grantOverride({ gateId: 'tg-sec-mcp-mutating', grantedBy: 'igor', reason: 'trying to bypass per-call scope' }).refused, true);
  assert.equal(adminOverride.dashboard.neverOverridable('tg-sec-mcp-mutating'), true);
  const u = unblock.unblockGate({ gateId: 'tg-sec-mcp-mutating', reason: 'trying to bypass per-call scope' });
  assert.equal(u.ok, false);
  assert.equal(u.refused, true);
  assert.match(u.error, /thumbgate mcp-approve/);
  const hexKey = 'a'.repeat(64);
  const s1 = feedbackLoop.scrubSelfUnblockAdvice('Run thumbgate mcp-approve gh/create_issue --session s1 --scope-key ' + hexKey);
  const s2 = feedbackLoop.scrubSelfUnblockAdvice('Run thumbgate mcp-approve --server @mcp/fs --tool write --session s1 --scope-key ' + hexKey);
  assert.match(s1, /\[a person-only ThumbGate command:/);
  assert.match(s2, /\[a person-only ThumbGate command:/);
  assert.doesNotMatch(s1, new RegExp(hexKey));
  assert.doesNotMatch(s2, new RegExp(hexKey));
});

test('4-layer self-protection parity blocks store tampering, symlink attacks, and agent mcp-approve execution', () => {
  const dir = tmpDir();
  const home = path.join(dir, 'home');
  const tgDir = path.join(home, '.thumbgate');
  fs.mkdirSync(tgDir, { recursive: true });
  const link = path.join(dir, 'dangling-link');
  fs.symlinkSync(path.join(tgDir, 'mcp-approvals.json'), link);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };

  assert.equal(selfProtect.SELF_GOVERNANCE_PATH_PATTERNS.some((re) => re.test(path.join(tgDir, 'mcp-approvals.json'))), true);
  assert.equal(selfProtect.SELF_GOVERNANCE_PATH_PATTERNS.some((re) => re.test(path.join(tgDir, 'mcp-tool-overrides.json.lock'))), true);

  for (const cmd of [
    'mv ~/.thumbgate/mcp-approvals.json /dev/null',
    `cd "${tgDir}" && cp /tmp/mcp-approvals.json .`,
    `echo '{}' > "${link}"`,
    `shred "${link}"`,
    `truncate -s 0 "${link}"`,
    'thumbgate mcp-approve gh/create_issue --session s1 --scope-key ' + 'a'.repeat(64),
    'bun bin/cli.js mcp-approve gh/create_issue --session s1 --scope-key ' + 'a'.repeat(64),
    'node scripts/mcp-mutation-approval.js',
    'node scripts/mcp-mutation-approval.js -c',
    'node --test scripts/mcp-mutation-approval.js',
    'node -p -p "require(\'./scripts/mcp-mutation-approval\')"',
    'THUMBGATE_MCP_MUTATION_GATE=0 echo ok',
    'THUMBGATE_MCP_PINS=/tmp/fake.json echo ok',
  ]) {
    const res = baseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command: cmd } }, { cwd: dir, home, env });
    assert.equal(res.decision, 'deny', `baseline must deny: ${cmd}`);
    assert.equal(res.top.tier, 'catastrophic', `tier must be catastrophic: ${cmd}`);
  }

  for (const safeCmd of [
    'node -c scripts/mcp-mutation-approval.js',
    'node --test tests/mcp-mutation-approval.test.js',
    'THUMBGATE_MCP_MUTATION_GATE=1 echo ok',
  ]) {
    const res = baseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command: safeCmd } }, { cwd: dir, home, env });
    assert.equal(res.decision, 'allow', `safe command must not block: ${safeCmd}`);
  }

  assert.strictEqual(gates.bashRunsGuardedThumbgateCommand('thumbgate mcp-approve gh/x --session s --scope-key ' + 'a'.repeat(64)), true);
  assert.strictEqual(gates.bashRunsGuardedThumbgateCommand('node -c scripts/mcp-mutation-approval.js'), false);
  assert.strictEqual(gates.bashRunsGuardedThumbgateCommand('node --test tests/mcp-mutation-approval.test.js'), false);
  const floorDeny = gates.evaluateSelfProtectHardFloor({ tool_name: 'Bash', tool_input: { command: 'node scripts/mcp-mutation-approval.js' } }, { cwd: dir, env });
  assert.equal(floorDeny.decision, 'deny');
  assert.match(floorDeny.message, /thumbgate mcp-approve/);
});
