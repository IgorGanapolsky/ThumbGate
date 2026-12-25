'use strict';
// Opt-in profile (integrations/tool-inventory-gate): a new tool, connector, install or sign-up is refused until the
// agent has satisfied `tool_inventory_read` with an evidence file. Off unless THUMBGATE_EXTRA_GATES names the profile.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const PROFILE = path.join(ROOT, 'integrations', 'tool-inventory-gate', 'tool-inventory-read.json');

function world(t, optIn) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-inventory-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PWD: project, CLAUDE_PROJECT_DIR: project,
    THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state'),
    THUMBGATE_HOOK_BUDGET_MS: '60000', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_NUDGE: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1',
    THUMBGATE_CONTACT_GUARD: 'off' };
  for (const n of ['THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_HARD_BLOCK_GATES', 'THUMBGATE_GATES_CONFIG', 'THUMBGATE_EXTRA_GATES']) delete env[n];
  if (optIn) env.THUMBGATE_EXTRA_GATES = PROFILE;
  return { home, project, env };
}

function check(w, toolName, toolInput) {
  const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 90000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: w.project, tool_name: toolName, tool_input: toolInput }) });
  const out = String(res.stdout || '').trim();
  let v = {};
  try { v = JSON.parse(out.split('\n').pop() || '{}'); } catch { /* text */ }
  return { denied: res.status === 2 || v.hookSpecificOutput?.permissionDecision === 'deny' || v.decision === 'block', out: `${out} ${res.stderr || ''}` };
}

function satisfy(w, evidence, expectedStatus = 0) {
  const args = [CLI, 'satisfy', '--gate', 'tool_inventory_read'];
  if (evidence !== undefined) args.push('--evidence', evidence);
  const res = cp.spawnSync(process.execPath, args, { cwd: w.project, env: w.env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus, res.stderr);
  return JSON.parse(res.stdout);
}

const SUGGEST = ['mcp__hearthbot__suggest_connectors', {}];
const SIGNUP = ['Bash', { command: 'curl -s https://example.com/sign-up' }];
const INSTALL = ['Bash', { command: 'brew install some-poster-tool' }];
const NORMAL = ['Bash', { command: 'ls -la' }];

test('profile is valid JSON with the two opt-in gates', () => {
  const p = JSON.parse(fs.readFileSync(PROFILE, 'utf8'));
  assert.deepEqual(p.gates.map((g) => g.id).sort(), ['tool-inventory-read-install', 'tool-inventory-read-mcp', 'tool-inventory-read-signup']);
  for (const g of p.gates) { assert.equal(g.unless, 'tool_inventory_read'); assert.equal(g.unlessEvidenceFile, true); }
});

test('default install is unchanged: nothing is refused without the opt-in', (t) => {
  const w = world(t, false);
  for (const [tool, input] of [SUGGEST, SIGNUP, INSTALL]) assert.equal(check(w, tool, input).denied, false, tool);
});

test('opted in: suggestions, installs and sign-ups are refused, with the inventory named', (t) => {
  const w = world(t, true);
  for (const [tool, input] of [SUGGEST, SIGNUP, INSTALL]) {
    const r = check(w, tool, input);
    assert.equal(r.denied, true, `${tool} ${JSON.stringify(input)} ${r.out}`);
    assert.match(r.out, /tool inventory/i);
    assert.match(r.out, /Shared Memory doc/);
  }
  assert.equal(check(w, ...NORMAL).denied, false, 'ordinary commands are untouched');
});

test('free text or a missing file does not satisfy the gate', (t) => {
  const w = world(t, true);
  assert.equal(satisfy(w, 'I read the list', 1).satisfied, false);
  assert.equal(satisfy(w, path.join(w.home, 'missing.md'), 1).satisfied, false);
  assert.equal(check(w, ...SUGGEST).denied, true);
});

test('an evidence file naming what was checked lets the suggestion through', (t) => {
  const w = world(t, true);
  const proof = path.join(w.home, 'inventory-checked.md');
  fs.writeFileSync(proof, 'Inventory: Shared Memory doc sections 0-3\nChecked: ZyVOP (posts), Pally (X), Metricool (Threads). Nothing else needed.\n');
  satisfy(w, proof);
  for (const [tool, input] of [SUGGEST, SIGNUP, INSTALL]) assert.equal(check(w, tool, input).denied, false, tool);
});

// What this gate cannot see: the same words in a chat reply or a post are not a tool call.
test('limit: plain wording in a message is not a tool call and is not caught', (t) => {
  const w = world(t, true);
  const r = check(w, 'mcp__hearthbot__post_message', { text: 'You could try Buffer for scheduling.' });
  assert.equal(r.denied, false);
});

test('opted in: browser sign-up pages and other install orders are refused; inert text is not', (t) => {
  const w = world(t, true);
  const refused = [
    ['mcp__playwright__browser_navigate', { url: 'https://example.com/sign-up' }],
    ['mcp__claude-in-chrome__navigate', { url: 'https://example.com/register' }],
    ['Bash', { command: 'npm install poster-tool --global' }],
    ['Bash', { command: 'yarn global add poster-tool' }],
    ['Bash', { command: 'cd /tmp && sudo npm -g install poster-tool' }],
  ];
  for (const [tool, input] of refused) assert.equal(check(w, tool, input).denied, true, JSON.stringify(input));
  const allowed = [
    ['Bash', { command: "printf 'npm i -g poster-tool\\n' > notes.txt" }],
    ['Bash', { command: 'npm install poster-tool' }],
    ['mcp__playwright__browser_navigate', { url: 'https://example.com/pricing' }],
    ['mcp__playwright__browser_navigate', { url: 'https://www.theregister.com/2026/article' }],
    ['Bash', { command: 'curl -s https://www.theregister.com/2026/article' }],
  ];
  for (const [tool, input] of allowed) assert.equal(check(w, tool, input).denied, false, JSON.stringify(input));
});

test('only a file with the inventory and checked lines lifts the gate', (t) => {
  const w = world(t, true);
  const unrelated = path.join(w.project, 'package.json');
  fs.writeFileSync(unrelated, '{"name":"x"}\n');
  assert.equal(satisfy(w, unrelated, 1).satisfied, false, 'satisfy says so instead of reporting success');
  assert.equal(check(w, ...SUGGEST).denied, true, 'an unrelated file does not count');
  const note = path.join(w.project, 'checked.md');
  fs.writeFileSync(note, 'Inventory: Shared Memory doc sections 0-3\nChecked: ZyVOP already posts articles\n');
  satisfy(w, note);
  assert.equal(check(w, ...SUGGEST).denied, false);
  satisfy(w, unrelated, 1);
  assert.equal(check(w, ...SUGGEST).denied, false, 'a refused satisfy keeps the earlier one');
});
