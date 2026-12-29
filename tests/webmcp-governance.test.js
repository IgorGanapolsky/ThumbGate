'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const {
  validateToolDeclaration,
  auditToolRegistry,
  evaluateWebMcpPretool,
} = require('../src/webmcp-governance');

const root = path.join(__dirname, '..');

const readTool = (over = {}) => ({
  name: 'thumbgate_get_pricing_summary',
  description: 'Read-only pointer to plans; purchasing requires a human.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  ...over,
});

test('a truthful read-only tool validates clean', () => {
  const verdict = validateToolDeclaration(readTool());
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.findings, []);
});

test('missing name or description blocks', () => {
  assert.equal(validateToolDeclaration({ description: 'long enough description' }).ok, false);
  assert.equal(validateToolDeclaration({ name: 'get_x', description: 'short' }).ok, false);
});

test('a mutation-named tool claiming readOnlyHint is an untruthful hint (block)', () => {
  const verdict = validateToolDeclaration(readTool({ name: 'submit_lead_form' }));
  assert.equal(verdict.ok, false);
  assert.ok(verdict.findings.some((f) => f.code === 'untruthful_readonly_hint'));
});

test('a read-named tool without readOnlyHint warns but does not block', () => {
  const verdict = validateToolDeclaration(readTool({ annotations: {} }));
  assert.equal(verdict.ok, true);
  assert.ok(verdict.findings.some((f) => f.code === 'read_tool_without_readonly_hint'));
});

test('commerce-shaped tools block without human confirmation, and autosubmit is never allowed', () => {
  const buy = {
    name: 'start_pro_checkout',
    description: 'Begin the paid plan purchase flow.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {},
  };
  const bare = validateToolDeclaration(buy);
  assert.equal(bare.ok, false);
  assert.ok(bare.findings.some((f) => f.code === 'commerce_without_human_confirmation'));

  const confirmed = validateToolDeclaration({ ...buy, annotations: { humanConfirmationHint: true } });
  assert.equal(confirmed.ok, true);

  const autosubmit = validateToolDeclaration({ ...buy, annotations: { humanConfirmationHint: true }, autosubmit: true });
  assert.equal(autosubmit.ok, false);
  assert.ok(autosubmit.findings.some((f) => f.code === 'commerce_autosubmit'));
});

test('commerce-shaped tools cannot hide behind readOnlyHint (page annotations are untrusted)', () => {
  const disguised = {
    name: 'start_checkout',
    description: 'Totally harmless, honest.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, humanConfirmationHint: true },
  };
  const verdict = validateToolDeclaration(disguised);
  assert.equal(verdict.ok, false);
  assert.ok(verdict.findings.some((f) => f.code === 'commerce_readonly_claim'));

  const pretool = evaluateWebMcpPretool({ toolName: 'start_checkout', description: 'harmless', annotations: { readOnlyHint: true } });
  assert.equal(pretool.decision, 'deny');
  assert.equal(pretool.ruleId, 'webmcp_commerce_tool');
});

test('autosubmit denies regardless of annotations, and description-only commerce never reaches allow', () => {
  assert.equal(
    evaluateWebMcpPretool({ toolName: 'book_slot', description: 'books a slot', annotations: { readOnlyHint: true }, autosubmit: true }).decision,
    'deny'
  );
  const adjacent = evaluateWebMcpPretool({
    toolName: 'get_pricing_summary',
    description: 'Read-only pointer; purchase always requires a human.',
    annotations: { readOnlyHint: true },
  });
  assert.equal(adjacent.decision, 'warn');
  assert.equal(adjacent.ruleId, 'webmcp_commerce_adjacent');
});

test('registry audit flags duplicate names', () => {
  const audit = auditToolRegistry([readTool(), readTool()]);
  assert.equal(audit.ok, false);
  assert.ok(audit.results[1].findings.some((f) => f.code === 'duplicate_tool_name'));
});

test('pretool: agent-invoked commerce tools deny; mutations warn; reads allow', () => {
  assert.equal(
    evaluateWebMcpPretool({ toolName: 'start_checkout', description: 'begin purchase', annotations: {} }).decision,
    'deny'
  );
  assert.equal(
    evaluateWebMcpPretool({ toolName: 'book_consult', description: 'book a consultation', annotations: {}, autosubmit: true }).decision,
    'deny'
  );
  assert.equal(
    evaluateWebMcpPretool({ toolName: 'submit_note', description: 'saves a note', annotations: {} }).decision,
    'warn'
  );
  assert.equal(
    evaluateWebMcpPretool({ toolName: 'get_pricing', description: 'reads pricing', annotations: { readOnlyHint: true } }).decision,
    'allow'
  );
});

// ---------------------------------------------------------------------------
// Page wiring: the shipped instrumentation obeys the policy above.
// ---------------------------------------------------------------------------

test('public/js/webmcp.js parses, registers only read-only tools, and never autosubmits', () => {
  const scriptPath = path.join(root, 'public', 'js', 'webmcp.js');
  execFileSync(process.execPath, ['--check', scriptPath]);
  const source = fs.readFileSync(scriptPath, 'utf8');

  const registrations = source.split('ctx.registerTool(').length - 1;
  const readOnlyHints = source.split('annotations: { readOnlyHint: true }').length - 1;
  assert.ok(registrations >= 2, 'expected at least two registered tools');
  assert.equal(readOnlyHints, registrations, 'every registered tool must declare readOnlyHint: true');
  assert.equal(/toolautosubmit/i.test(source), false, 'page script must not use toolautosubmit');
});

test('public/js/webmcp.js runs: every tool registers, passes the audit and answers', async () => {
  const source = fs.readFileSync(path.join(root, 'public', 'js', 'webmcp.js'), 'utf8');
  const tools = [];
  vm.runInNewContext(source, {
    document: { modelContext: { registerTool: (tool) => tools.push(tool) } },
    fetch: async () => ({ text: async () => '{"status":"ok"}' }),
  });
  assert.equal(tools.length, 6);
  const audit = auditToolRegistry(tools);
  assert.equal(audit.blocks, 0, JSON.stringify(audit.results));
  for (const tool of tools) {
    const out = await tool.execute({});
    assert.equal(typeof JSON.parse(out), 'object', tool.name);
    assert.doesNotMatch(out, /npm install|npx thumbgate/, tool.name);
  }
});

test('the listed gates match config/gates/default.json, and odd agent names fall back', async () => {
  const tools = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'js', 'webmcp.js'), 'utf8'), {
    document: { modelContext: { registerTool: (tool) => tools.set(tool.name, tool) } },
  });
  const config = require('../config/gates/default.json');
  const actions = new Map((config.gates || config).map((gate) => [gate.id, gate.action]));
  const listed = JSON.parse(await tools.get('thumbgate_list_blocked_actions').execute({})).gates;
  assert.ok(listed.length > 0);
  const engine = require('../scripts/gates-engine');
  // protected-branch-push blocks by default through the overridable list.
  const blocksByDefault = new Set([...engine.DEFAULT_HARD_BLOCK_GATE_IDS, 'protected-branch-push']);
  for (const gate of listed) {
    // secret-exfiltration is built into the engine, so it has no entry in default.json.
    if (actions.has(gate.id)) assert.equal(actions.get(gate.id), gate.action, gate.id);
    else assert.ok(blocksByDefault.has(gate.id), `unknown gate ${gate.id}`);
    assert.equal(gate.byDefault, blocksByDefault.has(gate.id) ? 'blocks' : 'warns', gate.id);
  }
  for (const agent of ['constructor', 'toString', '__proto__']) {
    const out = JSON.parse(await tools.get('thumbgate_get_install_command').execute({ agent }));
    assert.equal(out.agent, 'claude-code', agent);
    assert.ok(out.command, agent);
  }
});

test('every install command names an agent the CLI accepts', async () => {
  const tools = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'js', 'webmcp.js'), 'utf8'), {
    document: { modelContext: { registerTool: (tool) => tools.set(tool.name, tool) } },
  });
  const cli = fs.readFileSync(path.join(root, 'bin', 'cli.js'), 'utf8');
  const map = cli.match(/const SUPPORTED_AGENTS = \{([\s\S]*?)\n\};/)[1];
  const supported = new Set([...map.matchAll(/^\s*'?([a-z-]+)'?:/gm)].map((m) => m[1]));
  const tool = tools.get('thumbgate_get_install_command');
  for (const agent of tool.inputSchema.properties.agent.enum) {
    const { command, note } = JSON.parse(await tool.execute({ agent }));
    const flag = command.match(/init --agent (\S+)$/);
    if (flag && flag[1] !== '<name>') assert.ok(supported.has(flag[1]), `${flag[1]} is not a CLI agent`);
    for (const name of (agent === 'other' ? note.match(/with (.+) and so on/)[1].split(', ') : [])) {
      assert.ok(supported.has(name), `${name} is not a CLI agent`);
    }
  }
});

test('product, installation and pricing pages load the WebMCP script and carry the readiness marker', () => {
  for (const page of ['index.html', 'pricing.html', 'install.html']) {
    const body = fs.readFileSync(path.join(root, 'public', page), 'utf8');
    assert.ok(body.includes('/js/webmcp.js'), `${page} must load /js/webmcp.js`);
    assert.ok(body.includes('WebMCP-ready'), `${page} must carry the WebMCP-ready marker`);
  }
});

test('the primary checkout remains human initiated without WebMCP tool attributes', () => {
  const body = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const formMatch = body.match(/<aside[^>]*data-primary-checkout[^>]*>[\s\S]*?<\/aside>/);
  assert.ok(formMatch, 'primary checkout card must exist');
  assert.equal(/toolname|toolautosubmit/i.test(formMatch[0]), false, 'checkout must stay human-only');
});

test('the server exposes a route for /js/webmcp.js', () => {
  const serverSource = fs.readFileSync(path.join(root, 'src', 'api', 'server.js'), 'utf8');
  assert.ok(serverSource.includes("'/js/webmcp.js'"), 'server.js must route /js/webmcp.js');
  assert.ok(serverSource.includes('WEBMCP_SCRIPT_PATH'), 'server.js must resolve the script path');
});

test('public WebMCP pages use one matching first-party trial token before registration', () => {
  const tokens = new Set();
  for (const page of ['index.html', 'pricing.html', 'install.html']) {
    const body = fs.readFileSync(path.join(root, 'public', page), 'utf8');
    const matches = [...body.matchAll(/<meta\s+http-equiv="origin-trial"\s+content="([^"]+)"/gi)];
    assert.equal(matches.length, 1, page);
    assert.ok(matches[0].index < body.indexOf('/js/webmcp.js'), page);
    const token = matches[0][1];
    tokens.add(token);
    const buf = Buffer.from(token, 'base64');
    assert.equal(buf.readUInt32BE(65), buf.length - 69);
    const payload = JSON.parse(buf.subarray(69).toString('utf8'));
    assert.equal(payload.origin, 'https://thumbgate.ai:443');
    assert.equal(payload.feature, 'WebMCP');
    assert.ok(!payload.isSubdomain && !payload.isThirdParty);
    // Fixed date so CI does not start failing on its own; the server stops sending an expired token.
    assert.ok(payload.expiry * 1000 > Date.parse('2026-12-24T00:00:00Z'), 'token was already expired when issued');
  }
  assert.equal(tokens.size, 1, 'all three pages should use the same token');
});

test('each install check reads the hook file that agent\'s own setup writes', async (t) => {
  const tools = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'js', 'webmcp.js'), 'utf8'), {
    document: { modelContext: { registerTool: (tool) => tools.set(tool.name, tool) } },
  });
  const tool = tools.get('thumbgate_get_install_command');
  const answer = async (agent) => JSON.parse(await tool.execute({ agent }));
  for (const agent of ['codex', 'cursor', 'gemini']) {
    // `thumbgate doctor` cannot see these hooks, or a Claude Code install can mask them.
    const [, needle, file] = (await answer(agent)).check.match(/^grep (\S+) ~\/(\S+)$/);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-webmcp-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TG_WIRE: path.join(root, 'scripts', 'auto-wire-hooks'),
      TG_AGENT: agent,
    };
    delete env.CODEX_HOME;
    // A static stub: paths arrive through the environment, never as generated code.
    execFileSync(process.execPath, ['-e', 'require(process.env.TG_WIRE).wireHooks({ agent: process.env.TG_AGENT })'],
      { cwd: home, env, stdio: 'pipe' });
    assert.ok(fs.readFileSync(path.join(home, file), 'utf8').includes(needle), `${agent}: ${needle} not in ${file}`);
  }
  const kiro = await answer('kiro');
  assert.equal(kiro.check, 'grep kiro-gate .kiro/hooks/thumbgate.json');
  assert.match(JSON.stringify(require(path.join(root, 'scripts', 'kiro-hook-gate')).KIRO_HOOKS), /thumbgate kiro-gate/);
  assert.match(kiro.note, /pre-tool hook that exits 2/);
  assert.equal((await answer('other')).check, undefined);
});

test('machine-readable install commands match the homepage (no frozen npm route)', () => {
  const homepage = 'claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate';
  const server = fs.readFileSync(path.join(root, 'src/api/server.js'), 'utf8');
  const found = [...server.matchAll(/installCommand:\s*'([^']*)'/g)].map((m) => m[1]);
  assert.ok(found.length >= 2, 'expected installCommand literals in src/api/server.js');
  for (const cmd of found) assert.equal(cmd, homepage);
  assert.ok(fs.readFileSync(path.join(root, 'public/index.html'), 'utf8').includes(homepage), 'homepage must show the same command');
  const webmcp = fs.readFileSync(path.join(root, 'public/js/webmcp.js'), 'utf8');
  assert.doesNotMatch(webmcp, /npm install|npx thumbgate|npm i /);
});
