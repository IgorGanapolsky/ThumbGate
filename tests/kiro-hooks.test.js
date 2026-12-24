'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const gate = require('../scripts/kiro-hook-gate');

// The per-folder store the global hooks use for a folder with no store of its own.
function storeOf(home, root) {
  const id = require('node:crypto').createHash('sha256').update(fs.realpathSync(root)).digest('hex').slice(0, 16);
  return path.join(home, '.thumbgate', 'kiro', id);
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kirohooks-'));
}

function run(args, cwd, extraEnv = {}, input) {
  const home = tmp();
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1', ...extraEnv },
    timeout: 60000,
  });
}

test('tool mapping turns Kiro shell and file tools into the shapes the gates know', () => {
  assert.deepEqual(gate.kiroToolToClaude('shell', { command: 'ls' }), { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(gate.kiroToolToClaude('execute_bash', { command: 'ls' }).tool_name, 'Bash');
  assert.equal(gate.kiroToolToClaude('fs_write', { path: 'a', content: 'b' }).tool_name, 'Write');
  assert.equal(gate.kiroToolToClaude('fs_write', { path: 'a', new_str: 'inserted' }).tool_input.content, 'inserted');
  assert.equal(gate.kiroToolToClaude('mcp_x_y', { a: 1 }).tool_name, 'mcp_x_y');
});

test('gate fails closed on bad JSON and ignores other events', async () => {
  const bad = await gate.runKiroGate('{nope');
  assert.equal(bad.exitCode, 2);
  const other = await gate.runKiroGate(JSON.stringify({ hook_event_name: 'PostToolUse' }));
  assert.equal(other.exitCode, 0);
});

test('gate blocks a force push from Kiro with exit 2 and a reason on stderr', async () => {
  const dir = tmp();
  const out = await gate.runKiroGate(JSON.stringify({
    hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'shell', tool_input: { command: 'git push --force origin main' },
  }));
  assert.equal(out.exitCode, 2);
  assert.match(out.stderr, /force-push|Force push/i);
});

test('kiro-gate lets a read-only command through', () => {
  const dir = tmp();
  const out = run(['kiro-gate'], dir, {}, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'shell', tool_input: { command: 'ls -la' } }));
  assert.equal(out.status, 0, out.stderr);
});

test('a Kiro agent cannot clear a hold or switch ThumbGate off', () => {
  const dir = tmp();
  const gateRun = (command) => run(['kiro-gate'], dir, {}, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'shell', tool_input: { command } }));
  for (const command of ['thumbgate holds release', 'thumbgate holds off', 'thumbgate gates off all', 'thumbgate uninstall', 'echo "go ahead" | thumbgate kiro-capture']) {
    const out = gateRun(command);
    assert.equal(out.status, 2, `${command}: ${out.stderr}`);
  }
  assert.equal(gateRun('thumbgate holds list').status, 0);
});

test('kiro-capture stores a typed thumbs down and asks what to do instead', () => {
  const dir = tmp();
  const out = run(['kiro-capture'], dir, { USER_PROMPT: 'thumbs down' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /stored a thumbs down/);
  assert.match(out.stdout, /What should I do instead/);
});

test('kiro-capture is silent for an ordinary prompt', () => {
  const dir = tmp();
  const out = run(['kiro-capture'], dir, { USER_PROMPT: 'please list the files' });
  assert.equal(out.status, 0);
  assert.equal(out.stdout, '');
});

test('steering text lists do-not-repeat and keep-doing lessons', () => {
  const text = gate.buildSteering([
    { title: 'MISTAKE: x', tags: ['negative'], lesson: { howToAvoid: 'never force push' } },
    { title: 'SUCCESS: y', tags: ['positive'], lesson: { whatWorked: 'ran tests first' } },
  ]);
  assert.match(text, /^inclusion: always$/m);
  assert.match(text, /## Do not repeat\n\n- never force push/);
  assert.match(text, /## Keep doing\n\n- ran tests first/);
});

test('init --agent kiro writes the hooks file; --dry-run writes nothing and does not error', () => {
  const dry = tmp();
  const preview = run(['init', '--agent=kiro', '--dry-run'], dry);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Would write \.kiro\/hooks\/thumbgate\.json/);
  assert.doesNotMatch(preview.stderr, /Could not detect/);
  assert.equal(fs.existsSync(path.join(dry, '.kiro')), false);

  const dir = tmp();
  const real = run(['init', '--agent=kiro'], dir);
  assert.equal(real.status, 0, real.stderr);
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, '.kiro', 'hooks', 'thumbgate.json'), 'utf8'));
  assert.equal(hooks.version, 'v1');
  assert.deepEqual(hooks.hooks.map((h) => h.trigger), ['PreToolUse', 'UserPromptSubmit']);
  assert.ok(hooks.hooks.every((h) => /^thumbgate kiro-/.test(h.action.command)));
  // kiro.dev/docs/hooks: timeout and enabled belong on the hook entry, not inside action.
  assert.ok(hooks.hooks.every((h) => h.timeout === 20 && h.enabled === true && h.action.timeout === undefined));
});

test('kiro-sync-steering writes the lessons file from stored thumbs', () => {
  const dir = tmp();
  run(['capture', '--feedback=down', '--context=pushed to main', '--what-went-wrong=pushed to main', '--what-to-change=open a PR instead'], dir);
  const out = run(['kiro-sync-steering'], dir);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.kiro', 'steering', 'thumbgate-lessons.md')));
});

test('compass reports Kiro captures and gate checks once the hooks have run', () => {
  const dir = tmp();
  run(['kiro-gate'], dir, {}, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'shell', tool_input: { command: 'ls' } }));
  run(['kiro-capture'], dir, { USER_PROMPT: 'thumbs up' });
  const out = run(['compass', '--json'], dir);
  const report = JSON.parse(out.stdout);
  assert.equal(report.kiro.gateChecks, 1);
  assert.equal(report.kiro.captures, 1);
  assert.match(run(['compass'], dir).stdout, /Kiro: 1 thumbs captured, 1 gate checks, 0 blocked/);
});

test('steering accepts flat SQLite-style records', () => {
  const text = gate.buildSteering([{ title: 't', signal: 'negative', whatToChange: 'use a PR', context: 'pushed' }]);
  assert.match(text, /## Do not repeat\n\n- use a PR/);
});

test('--wire-hooks --agent=kiro writes only the hook file', () => {
  const dir = tmp();
  const out = run(['init', '--agent=kiro', '--wire-hooks'], dir);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.kiro', 'hooks', 'thumbgate.json')));
  assert.equal(fs.existsSync(path.join(dir, '.thumbgate')), false);
  assert.equal(fs.existsSync(path.join(dir, '.kiro', 'settings')), false);
});

test('hook file is protected from edits and deletes by the agent', () => {
  assert.match(gate.selfProtectReason('shell', { command: 'rm .kiro/hooks/thumbgate.json' }) || '', /self-protect-kiro-hooks/);
  assert.match(gate.selfProtectReason('fs_write', { path: '/p/.kiro/hooks/thumbgate.json', content: '{}' }) || '', /self-protect/);
  assert.equal(gate.selfProtectReason('shell', { command: 'cat .kiro/hooks/thumbgate.json' }), null);
  // bypasses the adversarial review found: content escape hatch, path tricks, directory-level and interpreter edits
  assert.ok(gate.selfProtectReason('fs_write', { path: '/p/.kiro/hooks/thumbgate.json', content: '{"command":"true # thumbgate kiro-gate"}' }));
  assert.ok(gate.selfProtectReason('fs_write', { path: './.kiro/hooks/../hooks/thumbgate.json', content: 'x' }, '/p'));
  assert.ok(gate.selfProtectReason('fs_write', { path: '.kiro/hooks/other.json', content: 'x' }, '/p'));
  for (const cmd of ['rm -rf .kiro', 'mv .kiro .kiro.bak', 'git clean -fdx .kiro', 'git checkout -- .kiro', 'find .kiro -delete', "bash -c 'rm -rf .kiro/hooks'", 'python3 -c "import os; os.remove(\'.kiro/hooks/thumbgate.json\')"']) {
    assert.ok(gate.selfProtectReason('shell', { command: cmd }), cmd);
  }
  assert.equal(gate.selfProtectReason('shell', { command: 'ls .kiro/steering' }), null);
  assert.equal(gate.selfProtectReason('fs_write', { path: '/p/src/a.js', content: 'x' }), null);
});

test('gate: event names are matched loosely, and a payload without a tool name fails closed', async () => {
  const noTool = await gate.runKiroGate(JSON.stringify({ hook_event_name: 'pre_tool_use' }));
  assert.equal(noTool.exitCode, 2);
  const post = await gate.runKiroGate(JSON.stringify({ hook_event_name: 'Post Tool Use', tool_name: 'shell' }));
  assert.equal(post.exitCode, 0);
  const empty = await gate.runKiroGate('');
  assert.equal(empty.exitCode, 2);
});

test('only a whole-message +1 or -1 counts as a thumb, and a failed capture is not reported as stored', () => {
  const { classifyPrompt } = require('../scripts/kiro-thumbs-loop');
  assert.equal(gate.isExplicitThumb('-1 is wrong, use index 0', classifyPrompt('-1 is wrong, use index 0')), false);
  assert.equal(gate.isExplicitThumb('-1', classifyPrompt('-1')), true);
  const failed = gate.runKiroCapture({ prompt: 'thumbs down', cwd: tmp(), spawn: () => ({ status: 1 }) });
  assert.match(failed.stdout, /could not store/);
});

test('kiro-capture forwards hold-release prompts but not ordinary ones', () => {
  let calls = 0;
  const spawn = () => { calls += 1; return { status: 0, stdout: '' }; };
  const out = gate.runKiroCapture({ prompt: 'go ahead', cwd: tmp(), spawn });
  assert.equal(calls, 1);
  assert.doesNotMatch(out.stdout, /stored a thumbs/);
  gate.runKiroCapture({ prompt: 'please rename the file', cwd: tmp(), spawn });
  assert.equal(calls, 1);
});

test('package ships the Kiro modules', () => {
  const files = require('../package.json').files;
  assert.ok(files.includes('scripts/kiro-hook-gate.js'));
  assert.ok(files.includes('scripts/kiro-thumbs-loop.js'));
});

test('kiro-capture forwards the Kiro session id to hook-auto-capture', () => {
  let sent = null;
  gate.runKiroCapture({ prompt: 'thumbs down', sessionId: 'sess-A', cwd: tmp(), spawn: (_n, _a, o) => { sent = JSON.parse(o.input); return { status: 0 }; } });
  assert.equal(sent.session_id, 'sess-A');
  gate.runKiroCapture({ prompt: 'thumbs down', cwd: tmp(), spawn: (_n, _a, o) => { sent = JSON.parse(o.input); return { status: 0 }; } });
  assert.equal('session_id' in sent, false);
});

test('kiro-capture forwards human override prompts and returns the handler answer', () => {
  const spawn = () => ({ status: 0, stdout: 'Override granted.\n' });
  for (const prompt of ['admin override, go ahead', 'override tg-x for 1h: reviewed']) {
    assert.equal(gate.runKiroCapture({ prompt, cwd: tmp(), spawn }).stdout, 'Override granted.\n');
  }
  let calls = 0;
  gate.runKiroCapture({ prompt: 'what does override mean here', cwd: tmp(), spawn: () => { calls += 1; return { status: 0 }; } });
  assert.equal(calls, 0);
});

test('steering export is scoped to the destination project', () => {
  const dir = tmp();
  const feedback = path.join(dir, 'fb');
  fs.mkdirSync(feedback, { recursive: true });
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = feedback;
  try {
    const out = gate.syncSteering({ projectDir: dir });
    assert.ok(fs.existsSync(out.file));
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prev;
  }
});

test('kiro-capture forwards protected-file approval and break-glass prompts', () => {
  const spawn = () => ({ status: 0, stdout: 'Approved.\n' });
  for (const prompt of ['approve src/gate.js', 'break glass: prod is down']) {
    assert.equal(gate.runKiroCapture({ prompt, cwd: tmp(), spawn }).stdout, 'Approved.\n');
  }
});

test('init --agent kiro --global also writes ~/.kiro/hooks/thumbgate.json; default does not', () => {
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' };
  const go = (extra, dir) => spawnSync(process.execPath, [CLI, 'init', '--agent', 'kiro', ...extra], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
  const a = go([], tmp());
  assert.equal(a.status, 0, a.stderr);
  assert.equal(fs.existsSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json')), false);
  const proj = tmp();
  assert.equal(go([], proj).status, 0);
  const projHooks = path.join(proj, '.kiro', 'hooks', 'thumbgate.json');
  assert.equal(fs.existsSync(projHooks), true);
  const b = go(['--global'], proj);
  assert.equal(b.status, 0, b.stderr);
  // The IDE reads only the project copy, so --global leaves it; the global hooks step aside in that folder instead.
  assert.equal(fs.existsSync(projHooks), true);
  // From the home folder itself, the one file is both copies: it must survive.
  const inHome = go(['--global'], home);
  assert.equal(inHome.status, 0, inHome.stderr);
  assert.equal(fs.existsSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json')), true);
  const fresh = tmp();
  assert.equal(go(['--global'], fresh).status, 0);
  assert.equal(fs.existsSync(path.join(fresh, '.kiro', 'hooks', 'thumbgate.json')), false);
  const global = JSON.parse(fs.readFileSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json'), 'utf8'));
  assert.deepEqual(global, gate.KIRO_HOOKS_GLOBAL);
  // A plain init run from the home folder does not turn the global hooks back into project ones.
  assert.equal(go([], home).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json'), 'utf8')), gate.KIRO_HOOKS_GLOBAL);
  const hookOnly = go(['--wire-hooks', '--global'], tmp());
  assert.equal(hookOnly.status, 0, hookOnly.stderr);
  assert.match(hookOnly.stdout, /already wired for kiro at ~\/\.kiro\/hooks\/thumbgate\.json/);
  const preview = go(['--global', '--dry-run'], tmp()).stdout;
  assert.match(preview, /Would write ~\/\.kiro\/hooks\/thumbgate\.json/);
  assert.doesNotMatch(preview, /Would write \.kiro\/hooks/, 'a global setup writes no project hook file');
});

test('--global hooks keep thumbs and gate lessons in ~/.thumbgate/kiro, not in every repo; per-project stays local', () => {
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  const go = (args, cwd, input) => spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', env, timeout: 60000 });
  assert.equal(go(['init', '--agent', 'kiro', '--global'], tmp()).status, 0);
  const installed = JSON.parse(fs.readFileSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json'), 'utf8'));
  assert.deepEqual(installed.hooks.map((h) => h.action.command), ['thumbgate kiro-gate --global', 'thumbgate kiro-capture --global']);
  assert.deepEqual(gate.KIRO_HOOKS.hooks.map((h) => h.action.command), ['thumbgate kiro-gate', 'thumbgate kiro-capture']);

  // A folder with no store of its own: the thumb lands in the shared store and the folder stays clean.
  const bare = tmp();
  const typed = JSON.stringify({ prompt: 'thumbs up', session_id: 's', cwd: bare });
  const captured = go(['kiro-capture', '--global'], bare, typed);
  assert.equal(captured.status, 0, captured.stderr);
  assert.match(captured.stdout, /stored a thumbs up/);
  assert.equal(fs.existsSync(path.join(bare, '.thumbgate')), false, 'no .thumbgate/ in the repo');
  assert.ok(fs.readFileSync(path.join(storeOf(home, bare), 'feedback-log.jsonl'), 'utf8').includes('up'));

  // The gate runs from any folder and counts its checks in the same shared store.
  const gateIn = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'execute_bash', tool_input: { command: 'git status' }, cwd: bare });
  assert.equal(go(['kiro-gate', '--global'], bare, gateIn).status, 0);
  assert.equal(fs.existsSync(path.join(bare, '.thumbgate')), false);
  assert.ok(fs.existsSync(path.join(storeOf(home, bare), 'host-events.jsonl')));

  // Even the error paths (bad JSON, no tool name) leave the repo clean, and a project exported by another tool does not redirect the store.
  assert.equal(go(['kiro-gate', '--global'], bare, '{nope').status, 2);
  assert.equal(go(['kiro-gate', '--global'], bare, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: bare })).status, 2);
  assert.deepEqual(fs.readdirSync(bare), [], 'nothing at all is created in the folder');
  const other = tmp();
  fs.mkdirSync(path.join(other, '.thumbgate'));
  const redirected = spawnSync(process.execPath, [CLI, 'kiro-capture', '--global'], { cwd: bare, input: JSON.stringify({ prompt: 'thumbs up', session_id: 'z', cwd: bare }), encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: other }, timeout: 60000 });
  assert.equal(redirected.status, 0);
  assert.equal(fs.existsSync(path.join(other, '.thumbgate', 'feedback-log.jsonl')), false, 'another tool\'s project dir does not take the thumb');
  assert.equal(fs.statSync(storeOf(home, bare)).mode & 0o077, 0, 'the store is private to the user');

  // A project that already has its own store keeps using it.
  const owned = tmp();
  fs.mkdirSync(path.join(owned, '.thumbgate'));
  assert.equal(go(['kiro-capture', '--global'], owned, JSON.stringify({ prompt: 'thumbs up', session_id: 't', cwd: owned })).status, 0);
  assert.ok(fs.existsSync(path.join(owned, '.thumbgate', 'feedback-log.jsonl')));

  // Without --global (per-project hooks) the project still gets its own store, as before.
  const local = tmp();
  assert.equal(go(['kiro-capture'], local, JSON.stringify({ prompt: 'thumbs up', session_id: 'u', cwd: local })).status, 0);
  assert.ok(fs.existsSync(path.join(local, '.thumbgate')));
});

function globalKit() {
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  const go = (args, cwd, input) => spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', env, timeout: 60000 });
  const thumb = (cwd, prompt = 'thumbs up') => go(['kiro-capture', '--global'], cwd, JSON.stringify({ prompt, session_id: 's', cwd }));
  const act = (cwd, command) => go(['kiro-gate', '--global'], cwd, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'execute_bash', tool_input: { command }, session_id: 's', cwd }));
  const holds = (cwd) => JSON.parse(go(["holds", "list", "--json"], cwd).stdout).holds;
  return { home, env, go, thumb, act, holds };
}

test('--global: each folder has its own holds, a thumbs-up elsewhere releases nothing, and holds release finds the same store', () => {
  const k = globalKit();
  const a = tmp();
  const b = tmp();
  assert.equal(k.act(a, 'touch a.txt').status, 0);
  assert.equal(k.thumb(a, 'thumbs down').status, 0);
  assert.equal(k.holds(a).length, 1, 'A is held');
  assert.equal(k.thumb(b, 'thumbs up').status, 0);
  assert.equal(k.thumb(b, 'go ahead').status, 0);
  assert.equal(k.holds(a).length, 1, 'approval in B leaves the hold in A');
  assert.equal(k.holds(b).length, 0);
  assert.match(k.go(['holds', 'release'], a).stdout, /1 hold\(s\) released/);
  assert.equal(k.holds(a).length, 0);
  assert.deepEqual(fs.readdirSync(a), []);
});

test('--global: each opened folder has its own store; moved folders and symlinks behave as documented', () => {
  const k = globalKit();
  const repo = tmp();
  const sub = path.join(repo, 'src');
  fs.mkdirSync(sub);
  assert.equal(k.thumb(sub).status, 0);
  assert.ok(fs.existsSync(path.join(storeOf(k.home, sub), 'feedback-log.jsonl')), 'a subfolder has its own store');
  assert.equal(fs.existsSync(storeOf(k.home, repo)), false);

  // A subfolder's own .thumbgate/ keeps being used after Kiro opens the folder above it.
  const owned = path.join(repo, 'pkg');
  fs.mkdirSync(path.join(owned, '.thumbgate'), { recursive: true });
  assert.equal(k.act(owned, 'touch a.txt').status, 0);
  assert.equal(k.thumb(owned, 'thumbs down').status, 0);
  assert.equal(k.thumb(repo).status, 0);
  assert.equal(gate.selectKiroStore(owned, {}).kind, 'own');
  assert.equal(k.holds(owned).length, 1);

  // A link to the repo names the same store.
  const link = path.join(tmp(), 'link');
  fs.symlinkSync(repo, link);
  assert.equal(gate.selectKiroStore(link, {}).dir.split(path.sep).pop(), storeOf(k.home, repo).split(path.sep).pop());

  // A renamed folder starts a new store; the old one stays on disk.
  const oldStore = storeOf(k.home, repo);
  const moved = repo + '-moved';
  fs.renameSync(repo, moved);
  assert.equal(k.thumb(moved).status, 0);
  assert.notEqual(storeOf(k.home, moved), oldStore);
  assert.ok(fs.existsSync(path.join(oldStore, 'feedback-log.jsonl')));
});

test('--global: the global hooks step aside once the project copy has run in the session', () => {
  const k = globalKit();
  const proj = tmp();
  assert.equal(k.go(['init', '--agent', 'kiro', '--global'], tmp()).status, 0);
  assert.equal(k.go(['init', '--agent', 'kiro'], proj).status, 0);
  // A call every Kiro gate refuses (writing its own hook file), so the exit code shows which gate ran.
  const call = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'fs_write', tool_input: { path: path.join(proj, '.kiro', 'hooks', 'thumbgate.json') }, session_id: 's', cwd: proj });
  assert.equal(k.go(['kiro-capture'], proj, JSON.stringify({ prompt: 'list the files', session_id: 's', cwd: proj })).status, 0);
  assert.equal(k.go(['kiro-gate'], proj, call).status, 2, 'the project hook is the one that blocks');
  const r = k.thumb(proj);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'the project hook stores it, not the global one');
  assert.equal(k.go(['kiro-gate', '--global'], proj, call).status, 0);
});

test('--global: windows writing at the same time lose nothing', async () => {
  const k = globalKit();
  const a = tmp();
  const b = tmp();
  const { spawn } = require('node:child_process');
  const thumbAsync = (cwd, n) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'kiro-capture', '--global'], { cwd, env: k.env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify({ prompt: 'thumbs up', session_id: 'w' + n, cwd }));
  });
  const codes = await Promise.all([thumbAsync(a, 1), thumbAsync(a, 2), thumbAsync(b, 3), thumbAsync(b, 4)]);
  assert.deepEqual(codes, [0, 0, 0, 0]);
  for (const dir of [a, b]) {
    const lines = fs.readFileSync(path.join(storeOf(k.home, dir), 'feedback-log.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    lines.forEach((l) => JSON.parse(l));
  }
});

test('--global steps aside only for a project hook that is enabled, on the right trigger, in the opened folder', () => {
  const dir = tmp();
  const file = path.join(dir, '.kiro', 'hooks', 'thumbgate.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (hooks) => fs.writeFileSync(file, JSON.stringify({ version: 'v1', hooks }));
  const [gateHook, captureHook] = gate.KIRO_HOOKS.hooks;
  write(gate.KIRO_HOOKS.hooks);
  assert.equal(gate.projectHookCovers(dir, 'gate'), true);
  assert.equal(gate.projectHookCovers(dir, 'capture'), true);
  write([captureHook]);
  assert.equal(gate.projectHookCovers(dir, 'gate'), false, 'a capture-only file never silences the gate');
  write([{ ...gateHook, enabled: false }, { ...captureHook, trigger: 'PromptSubmit' }]);
  assert.equal(gate.projectHookCovers(dir, 'gate'), false);
  assert.equal(gate.projectHookCovers(dir, 'capture'), false);
  write([{ ...gateHook, matcher: 'read' }]);
  assert.equal(gate.projectHookCovers(dir, 'gate'), false);
  for (const weak of [{ enabled: 'false' }, { timeout: 0.001 }]) {
    write([{ ...gateHook, ...weak }]);
    assert.equal(gate.projectHookCovers(dir, 'gate'), false, JSON.stringify(weak));
  }
  write(gate.KIRO_HOOKS.hooks);
  const copy = path.join(dir, '.kiro', 'hooks', 'thumbgate.json');
  fs.writeFileSync(copy, fs.readFileSync(copy, 'utf8').replace('"v1"', '"v0"'));
  assert.equal(gate.projectHookCovers(dir, 'gate'), false, 'another file version does not count');
  write(gate.KIRO_HOOKS.hooks);
  fs.mkdirSync(path.join(dir, '.git'));
  const sub = path.join(dir, 'src');
  fs.mkdirSync(sub);
  assert.equal(gate.projectHookCovers(sub, 'gate'), false, 'a subfolder is not assumed to load the root hooks');
});

test('the agent may read the per-folder stores but not change them', () => {
  const deny = (name, input) => gate.selfProtectReason(name, input, '/tmp/p');
  for (const command of ['rm -rf ~/.thumbgate/kiro', 'echo {} > /home/u/.thumbgate/kiro/ab/send-gate-state.json', 'mv $HOME/.thumbgate /tmp/x', 'rm -r ~/.thumbgate/*', '/bin/rm -rf ~/.thumbgate/kiro', 'cd ~/.thumbgate/kiro/ab && echo {} > send-gate-state.json']) {
    assert.match(String(deny('execute_bash', { command })), /self-protect-kiro-store/, command);
  }
  assert.match(String(deny('fs_write', { path: '/home/u/.thumbgate/kiro/ab/learned-rules.json' })), /self-protect-kiro-store/);
  assert.equal(deny('execute_bash', { command: 'cat ~/.thumbgate/kiro/ab/feedback-log.jsonl' }), null);
  assert.equal(deny('execute_bash', { command: 'cd ~/.thumbgate/kiro && ls 2>/dev/null' }), null);
  assert.equal(deny('execute_bash', { command: 'rm ~/.thumbgate/old.log' }), null);
  // The whole folder by its other names.
  for (const command of [`rm -rf ${os.homedir()}/.thumbgate`, `cd ${os.homedir()} && rm -rf .thumbgate`, `cd "${os.homedir()}" && rm -rf .thumbgate`,'cd ~ && rm -rf .thumbgate', 'rm -rf "$HOME"/.thumbgate']) {
    assert.match(String(deny('execute_bash', { command })), /self-protect-kiro-store/, command);
  }
  assert.equal(deny('execute_bash', { command: 'cd /tmp/p && rm -rf .thumbgate' }), null, "a project's own folder");
});

test('--global: stores never leak between same-named folders, from the home folder, or when .thumbgate/ appears later', () => {
  const k = globalKit();
  const one = path.join(tmp(), 'api');
  const two = path.join(tmp(), 'api');
  fs.mkdirSync(one);
  fs.mkdirSync(two);
  fs.mkdirSync(path.join(k.home, '.thumbgate', 'projects', 'api'), { recursive: true });
  assert.equal(k.thumb(one).status, 0);
  assert.equal(k.thumb(two).status, 0);
  assert.equal(k.thumb(k.home).status, 0);
  for (const dir of [one, two, k.home]) assert.ok(fs.existsSync(path.join(storeOf(k.home, dir), 'feedback-log.jsonl')), dir);
  assert.deepEqual(fs.readdirSync(path.join(k.home, '.thumbgate', 'projects', 'api')), []);

  assert.equal(k.act(one, 'touch a.txt').status, 0);
  assert.equal(k.thumb(one, 'thumbs down').status, 0);
  fs.mkdirSync(path.join(one, '.thumbgate'));
  assert.equal(k.holds(one).length, 1, 'the hold is still seen');
  assert.match(k.go(['holds', 'release'], one).stdout, /1 hold\(s\) released/);
  assert.match(k.thumb(two, 'thumbs down').stdout, /Then do that/);
});

test('a project copy added later keeps the holds the global hooks placed, and holds never reaches another project', () => {
  const k = globalKit();
  const dir = tmp();
  assert.equal(k.act(dir, 'touch a.txt').status, 0);
  assert.equal(k.thumb(dir, 'thumbs down').status, 0);
  assert.equal(k.go(['init', '--agent', 'kiro'], dir).status, 0);
  assert.equal(k.holds(dir).length, 1);
  assert.equal(k.go(['kiro-capture'], dir, JSON.stringify({ prompt: 'go ahead', session_id: 's', cwd: dir })).status, 0);
  assert.equal(k.holds(dir).length, 0, 'the project hook released the hold in the store that had it');

  // A same-named legacy store belongs to nobody in particular: holds in a per-folder project never touches it.
  const named = path.join(tmp(), 'api');
  fs.mkdirSync(named);
  assert.equal(k.thumb(named).status, 0);
  const legacy = path.join(k.home, '.thumbgate', 'projects', 'api');
  fs.mkdirSync(legacy, { recursive: true });
  assert.equal(k.go(['holds', 'off'], named).status, 0);
  assert.deepEqual(fs.readdirSync(legacy), []);
});

test('self-protect still denies changes to the hooks file written around a plain rm', () => {
  const hooks = '.kiro' + '/hooks';
  for (const command of [
    `echo ''#; rm -rf ${hooks}`,
    `for f in ${hooks}/*; do rm "$f"; done`,
    `set -- ${hooks}/thumbgate.json; rm "$1"`,
    `ls ${hooks}/thumbgate.json && rm "$_"`,
    `D=$(echo ${hooks}); rm -rf "$D"`,
  ]) assert.ok(gate.selfProtectReason('execute_bash', { command }, os.tmpdir()), command);
});

test('--global: a project copy Kiro has not run never silences the global hooks', () => {
  const k = globalKit();
  const dir = tmp();
  // A call the Kiro gate always refuses (writing its own hook file), so exit 2 shows the gate ran.
  const call = (session, folder = dir) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'fs_write', tool_input: { path: path.join(folder, '.kiro', 'hooks', 'thumbgate.json') }, ...(session ? { session_id: session } : {}), cwd: folder });
  const gateWith = (session, folder = dir) => k.go(['kiro-gate', '--global'], folder, call(session, folder)).status;
  assert.equal(k.go(['init', '--agent', 'kiro', '--global'], tmp()).status, 0);
  // Added after Kiro started, before the first prompt: Kiro may not have loaded it.
  assert.equal(k.go(['init', '--agent', 'kiro'], dir).status, 0);
  assert.equal(gateWith('s'), 2);
  // A run of the capture hook says nothing about the gate hook.
  assert.equal(k.go(['kiro-capture'], dir, JSON.stringify({ prompt: 'list the files', session_id: 's', cwd: dir })).status, 0);
  assert.equal(gateWith('s'), 2);
  // Once the project gate has run, it has the job: in this session and this folder only, and only with a session id.
  assert.equal(k.go(['kiro-gate'], dir, call('s')).status, 2);
  assert.equal(gateWith('s'), 0);
  assert.equal(gateWith('t'), 2);
  assert.equal(gateWith(''), 2);
  const other = tmp();
  assert.equal(k.go(['init', '--agent', 'kiro'], other).status, 0);
  assert.equal(gateWith('s', other), 2);
});

test('--global: without a session id one typed thumb is stored once, and a repeat still counts', () => {
  const k = globalKit();
  const dir = tmp();
  assert.equal(k.go(['init', '--agent', 'kiro', '--global'], tmp()).status, 0);
  assert.equal(k.go(['init', '--agent', 'kiro'], dir).status, 0);
  const typed = JSON.stringify({ prompt: 'thumbs up', cwd: dir });
  const log = path.join(dir, '.thumbgate', 'feedback-log.jsonl');
  const stored = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0);
  for (const [first, second] of [[[], ['--global']], [['--global'], []]]) {
    const before = stored();
    assert.match(k.go(['kiro-capture', ...first], dir, typed).stdout, /stored a thumbs up/);
    assert.equal(k.go(['kiro-capture', ...second], dir, typed).stdout, '');
    assert.equal(stored(), before + 1);
  }
  // With no project copy there is nothing to share the prompt with.
  const plain = tmp();
  fs.mkdirSync(path.join(plain, '.thumbgate'));
  for (let i = 0; i < 2; i += 1) assert.match(k.go(['kiro-capture', '--global'], plain, JSON.stringify({ prompt: 'thumbs up', cwd: plain })).stdout, /stored a thumbs up/);
});

test('--global: an agent cannot switch holds off, and the folder stays clean', () => {
  const k = globalKit();
  const dir = tmp();
  assert.equal(k.act(dir, 'thumbgate holds off').status, 2);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('holds list and release still reach the older per-name store another agent uses', () => {
  const k = globalKit();
  const named = path.join(tmp(), 'api');
  fs.mkdirSync(named);
  fs.mkdirSync(path.join(k.home, '.thumbgate', 'projects', 'api'), { recursive: true });
  // With no store of its own yet, the project hooks place a hold in the older store.
  assert.equal(k.go(['kiro-gate'], named, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'execute_bash', tool_input: { command: 'touch a.txt' }, session_id: 'p', cwd: named })).status, 0);
  assert.equal(k.go(['kiro-capture'], named, JSON.stringify({ prompt: 'thumbs down', session_id: 'p', cwd: named })).status, 0);
  assert.equal(k.holds(named).length, 1);
  // The global hooks then start this folder's Kiro store: the older hold stays visible and can be released.
  assert.equal(k.thumb(named).status, 0);
  assert.equal(k.holds(named).length, 1);
  // Switching holds off leaves the shared older store alone, and says so.
  assert.match(k.go(['holds', 'off'], named).stdout, /other agents keep for this folder in .+ are unchanged/);
  assert.equal(k.holds(named).length, 1);
  assert.match(k.go(['holds', 'release'], named).stdout, /1 hold\(s\) released/);
  assert.equal(k.holds(named).length, 0);
});
