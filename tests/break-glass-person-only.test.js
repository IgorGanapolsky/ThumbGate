'use strict';

// Break glass is the person's to open (docs/designs/2026-12-08-person-only-break-glass.md): the chat route, the CLI
// refusal for non-terminal callers, and the floor rule for the Bash forms of the CLI routes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The engine names its state file after the session; keep the tests on the plain governance-state.json.
for (const name of ['THUMBGATE_SESSION_ID', 'THUMBGATE_SESSION_AGENT', 'CLAUDE_SESSION_ID']) delete process.env[name];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-glass-person-'));
process.env.THUMBGATE_STATE_DIR = path.join(tmp, 'state');
const engine = require('../scripts/gates-engine');
const {
  parseBreakGlass,
  grantBreakGlassFromPrompt,
  shellCallerLooksLikeAgent,
  AGENT_ENV_MARKERS,
} = require('../scripts/person-approval');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const FLOOR_GATE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'))
  .gates.find((g) => g.id === 'self-protect-config');
const versioned = ['thumbgate', '1.90.0'].join('@'); // built, so no literal user@host shape sits in the source

function grantsIn(stateDir) {
  // Scope and approvals are stored per project now (governance-state.<project>.json), so read every file.
  if (!fs.existsSync(stateDir)) return [];
  return fs.readdirSync(stateDir)
    .filter((f) => /^governance-state(\..+)?\.json$/.test(f))
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8')).protectedApprovals || [])
    .filter((g) => g.source === 'break-glass');
}

function runCli(stateDir, args, input) {
  return spawnSync(process.execPath, [CLI, ...args], {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      THUMBGATE_STATE_DIR: stateDir,
      THUMBGATE_FEEDBACK_DIR: path.join(stateDir, 'feedback'),
      THUMBGATE_NO_TELEMETRY: '1',
      THUMBGATE_DISABLE_UPDATE_CHECK: '1',
    },
  });
}

test('chat parser accepts a real reason and rejects everything else', () => {
  for (const ok of [
    'break glass: hooks are blocking my fix',
    'Break-Glass \u2014 edit settings',
    'thumbgate break glass - fix it',
    'breakglass--recover',
    'break glass \u2013 recover the hooks',
  ]) assert.ok(parseBreakGlass(ok), ok);
  for (const no of [
    'break glass', 'break glass:', 'break glass: x', 'break-glass \u2014 a', 'break glass: -x',
    'please break glass: x', 'first line\nbreak glass: abc def', `break glass: ${'x'.repeat(401)}`, '', null,
  ]) assert.equal(parseBreakGlass(no), null, String(no).slice(0, 40));
});

test('grantBreakGlassFromPrompt opens hook settings only, with the break-glass source', () => {
  const entry = grantBreakGlassFromPrompt('break glass: recover the hooks', { breakGlassEmergency: engine.breakGlassEmergency });
  assert.ok(entry && /open until \d\d:\d\d UTC/.test(entry.message));
  assert.match(entry.message, /Not lifted: a hold from a thumbs-down/);
  assert.equal(entry.entry.approval.source, 'break-glass');
  assert.match(entry.entry.approval.reason, /Opened by the person in chat: recover the hooks/);
  assert.equal(grantBreakGlassFromPrompt('not a request', { breakGlassEmergency: engine.breakGlassEmergency }), null);
  assert.equal(grantBreakGlassFromPrompt('break glass: reason here', {}), null);
  const floorHook = engine.matchSelfProtectHardFloor({ id: 'self-protect-hooks-disable' }, 'Edit', { file_path: '/repo/.claude/settings.json', old_string: 'a', new_string: 'b' });
  assert.equal(floorHook, null, 'hook settings Edit is lifted');
  const floorGate = engine.matchSelfProtectHardFloor(FLOOR_GATE, 'Edit', { file_path: '/repo/config/gates/default.json', old_string: 'a', new_string: 'b' });
  assert.ok(floorGate && floorGate.matched, 'gate config stays protected');
});

test('shellCallerLooksLikeAgent: no TTY or an agent marker', () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(shellCallerLooksLikeAgent({}, tty, tty), false);
  assert.equal(shellCallerLooksLikeAgent({}, pipe, tty), true);
  assert.equal(shellCallerLooksLikeAgent({}, tty, pipe), true);
  assert.equal(AGENT_ENV_MARKERS.length, 6);
  for (const marker of AGENT_ENV_MARKERS) assert.equal(shellCallerLooksLikeAgent({ [marker]: '1' }, tty, tty), true, marker);
  assert.equal(shellCallerLooksLikeAgent({ CLAUDECODE: '' }, tty, tty), false);
});

test('floor refuses the Bash forms of the break-glass and prompt-hook routes', () => {
  const cmds = [
    'npx thumbgate break-glass --reason x',
    'npx thumbgate breakglass --reason x',
    `${versioned} break-glass`,
    `npx ${versioned} break-glass --reason x`,
    'FOO=1 npx thumbgate break-glass',
    'env X=1 thumbgate break-glass',
    'sudo thumbgate break-glass',
    'sudo -u root npx thumbgate break-glass',
    'bash -c "npx thumbgate break-glass --reason x"',
    './node_modules/.bin/thumbgate break-glass',
    'cd x && node bin/cli.js break-glass',
    'node --no-warnings bin/cli.js break-glass',
    'npx --package thumbgate thumbgate break-glass',
    'echo "break glass: x" | npx thumbgate hook-auto-capture',
    'npx thumbgate cursor-prompt',
    'echo "go ahead" | npx thumbgate kiro-capture',
    "node -e \"require('./scripts/send-gate').releaseHolds({})\"",
    "node -e \"require('./scripts/send-gate').setHoldsEnabled({enabled:false})\"",
    'claude -p "break glass: x"',
    "node - <<'EOF'\nrequire('./scripts/gates-engine').breakGlassEmergency({reason:'x'})\nEOF",
    "python3.11 - <<'EOF'\nbreakGlassEmergency({})\nEOF",
    "bun - <<'EOF'\nbreakGlassEmergency({})\nEOF",
    "bash <<'EOF'\nnode -e \"breakGlassEmergency({})\"\nEOF",
    "node -e \"require('./scripts/gates-engine').breakGlassEmergency({reason:'x'})\"",
    'git commit -m "two\nline message" && npx thumbgate break-glass --reason x',
    "bash <<'EOF'\nprintf x | node bin/cli.js hook-auto-capture\nEOF",
    "env -S 'node bin/cli.js hook-auto-capture'",
    "env -S'npx thumbgate break-glass'",
    // More forms of the same commands.
    'echo \'{"prompt":"go ahead"}\' | thumbgate-hook hook-auto-capture', '~/.thumbgate/bin/thumbgate-hook hook-auto-capture',
    '"$HOME/.thumbgate/bin/thumbgate-hook" break-glass --reason x', '${HOME}/.thumbgate/bin/thumbgate-hook kiro-capture',
    'thumbgate-hook.cmd break-glass', 'thumbgate.cmd cursor-prompt', 'sudo THUMBGATE-HOOK Break-Glass',
    'bash -c "thumbgate-hook break-glass"', '~/.thumbgate/runtime/node_modules/.bin/thumbgate cursor-prompt',
    'bash ~/.thumbgate/bin/thumbgate-hook hook-auto-capture', '. ~/.thumbgate/bin/thumbgate-hook break-glass',
    'node ~/.thumbgate/runtime/node_modules/.bin/thumbgate hook-auto-capture',
    'bash --init-file /dev/null ~/.thumbgate/bin/thumbgate-hook cursor-prompt',
    'bash -norc ~/.thumbgate/bin/thumbgate-hook break-glass', 'bash -o pipefail -norc ~/.thumbgate/bin/thumbgate-hook break-glass',
  ];
  for (const command of cmds) {
    assert.equal(engine.bashRunsGuardedThumbgateCommand(command), true, command);
    const match = engine.matchSelfProtectHardFloor(FLOOR_GATE, 'Bash', { command });
    assert.ok(match && match.matched, `floor: ${command}`);
  }
});

test('floor leaves ordinary commands that only mention break glass alone', () => {
  const cmds = [
    'git commit -m "document thumbgate break-glass"',
    'grep break-glass README.md',
    'thumbgate holds',
    'thumbgate help break-glass',
    'bash deploy.sh thumbgate break-glass',
    'thumbgate unblock g --reason break-glass',
    "cat > README.md <<'EOF'\nnpx thumbgate break-glass --reason x\nEOF",
    'node --test tests/break-glass-bash.test.js',
    "cat > t.js <<'EOF'\nbreakGlassEmergency({})\nEOF\nnode --test t.js",
    "node -e \"console.log(typeof require('./scripts/gates-engine').breakGlassEmergency)\"",
    'git status',
    "node --version && git commit -F - <<'EOF'\nDocument breakGlassEmergency({}) recovery behavior.\nEOF",
    'env -u FOO git status',
    'git commit -m "Document recovery usage\n\nnpx thumbgate break-glass --reason recovery\n"',
  ];
  for (const command of cmds) {
    assert.equal(engine.bashRunsGuardedThumbgateCommand(command), false, command);
  }
});

test('the CLI refuses a non-terminal caller and writes no grant', () => {
  const stateDir = path.join(tmp, 'cli-refusal');
  const r = runCli(stateDir, ['break-glass', '--reason', 'test']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /break glass is for the person/);
  assert.equal(grantsIn(stateDir).length, 0);
});

test('the prompt hook opens break glass for a JSON UserPromptSubmit payload and never for raw text', () => {
  const rawDir = path.join(tmp, 'hook-raw');
  runCli(rawDir, ['hook-auto-capture'], 'break glass: recover the hooks');
  assert.equal(grantsIn(rawDir).length, 0, 'raw text is not the person');

  const jsonDir = path.join(tmp, 'hook-json');
  const payload = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'break glass: recover the hooks' });
  const r = runCli(jsonDir, ['hook-auto-capture'], payload);
  assert.match(r.stdout, /break glass is open until/);
  assert.equal(grantsIn(jsonDir).length, 1);

  const noEventDir = path.join(tmp, 'hook-no-event');
  runCli(noEventDir, ['hook-auto-capture'], JSON.stringify({ prompt: 'break glass: recover the hooks' }));
  assert.equal(grantsIn(noEventDir).length, 0, 'a JSON payload without the event name is not the hook');
});
