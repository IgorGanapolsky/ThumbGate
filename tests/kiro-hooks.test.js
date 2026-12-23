'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const gate = require('../scripts/kiro-hook-gate');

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
  assert.deepEqual(hooks.hooks.map((h) => h.trigger), ['PreToolUse', 'UserPromptSubmit', 'Stop']);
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
  // Kiro runs global and workspace hooks together: --global must leave one copy, not two.
  assert.equal(fs.existsSync(projHooks), false);
  // From the home folder itself, the one file is both copies: it must survive.
  const inHome = go(['--global'], home);
  assert.equal(inHome.status, 0, inHome.stderr);
  assert.equal(fs.existsSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json')), true);
  const fresh = tmp();
  assert.equal(go(['--global'], fresh).status, 0);
  assert.equal(fs.existsSync(path.join(fresh, '.kiro', 'hooks', 'thumbgate.json')), false);
  const global = JSON.parse(fs.readFileSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json'), 'utf8'));
  assert.deepEqual(global, gate.KIRO_HOOKS_GLOBAL);
  const hookOnly = go(['--wire-hooks', '--global'], tmp());
  assert.equal(hookOnly.status, 0, hookOnly.stderr);
  assert.match(hookOnly.stdout, /already wired for kiro at ~\/\.kiro\/hooks\/thumbgate\.json/);
});

test('--global hooks keep thumbs and gate lessons in ~/.thumbgate/kiro, not in every repo; per-project stays local', () => {
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  const go = (args, cwd, input) => spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', env, timeout: 60000 });
  assert.equal(go(['init', '--agent', 'kiro', '--global'], tmp()).status, 0);
  const installed = JSON.parse(fs.readFileSync(path.join(home, '.kiro', 'hooks', 'thumbgate.json'), 'utf8'));
  assert.deepEqual(installed.hooks.map((h) => h.action.command), ['thumbgate kiro-gate --global', 'thumbgate kiro-capture --global', 'thumbgate kiro-remember --global']);
  assert.deepEqual(gate.KIRO_HOOKS.hooks.map((h) => h.action.command), ['thumbgate kiro-gate', 'thumbgate kiro-capture', 'thumbgate kiro-remember']);

  // A folder with no store of its own: the thumb lands in the shared store and the folder stays clean.
  const bare = tmp();
  const typed = JSON.stringify({ prompt: 'thumbs up', session_id: 's', cwd: bare });
  const captured = go(['kiro-capture', '--global'], bare, typed);
  assert.equal(captured.status, 0, captured.stderr);
  assert.match(captured.stdout, /stored a thumbs up/);
  assert.equal(fs.existsSync(path.join(bare, '.thumbgate')), false, 'no .thumbgate/ in the repo');
  assert.ok(fs.readFileSync(path.join(home, '.thumbgate', 'kiro', 'feedback-log.jsonl'), 'utf8').includes('up'));

  // The gate runs from any folder and counts its checks in the same shared store.
  const gateIn = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'execute_bash', tool_input: { command: 'git status' }, cwd: bare });
  assert.equal(go(['kiro-gate', '--global'], bare, gateIn).status, 0);
  assert.equal(fs.existsSync(path.join(bare, '.thumbgate')), false);
  assert.ok(fs.existsSync(path.join(home, '.thumbgate', 'kiro', 'host-events.jsonl')));

  // Even the error paths (bad JSON, no tool name) leave the repo clean, and a project exported by another tool does not redirect the store.
  assert.equal(go(['kiro-gate', '--global'], bare, '{nope').status, 2);
  assert.equal(go(['kiro-gate', '--global'], bare, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: bare })).status, 2);
  assert.deepEqual(fs.readdirSync(bare), [], 'nothing at all is created in the folder');
  const other = tmp();
  fs.mkdirSync(path.join(other, '.thumbgate'));
  const redirected = spawnSync(process.execPath, [CLI, 'kiro-capture', '--global'], { cwd: bare, input: JSON.stringify({ prompt: 'thumbs up', session_id: 'z', cwd: bare }), encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: other }, timeout: 60000 });
  assert.equal(redirected.status, 0);
  assert.equal(fs.existsSync(path.join(other, '.thumbgate', 'feedback-log.jsonl')), false, 'another tool\'s project dir does not take the thumb');
  assert.equal(fs.statSync(path.join(home, '.thumbgate', 'kiro')).mode & 0o077, 0, 'the shared store is private to the user');

  // Kiro opened in a subfolder of a repo that has its own store uses the repo's store, and the folder stays clean.
  const repo = tmp();
  fs.mkdirSync(path.join(repo, '.thumbgate'));
  fs.mkdirSync(path.join(repo, '.git'));
  const sub = path.join(repo, 'packages', 'a');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(go(['kiro-capture', '--global'], sub, JSON.stringify({ prompt: 'thumbs up', session_id: 'sub', cwd: sub })).status, 0);
  assert.ok(fs.existsSync(path.join(repo, '.thumbgate', 'feedback-log.jsonl')), 'the repo store got the thumb');
  assert.equal(fs.existsSync(path.join(sub, '.thumbgate')), false);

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

test('Agent Stop hook keeps the last reply so a typed thumbs up is saved with what it rated; no reply text stores nothing', () => {
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, CI: '1', THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  const go = (args, cwd, input) => spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', env, timeout: 60000 });
  const bare = tmp();
  assert.equal(go(['kiro-remember', '--global'], bare, JSON.stringify({ hook_event_name: 'Stop', cwd: bare, session_id: 's1' })).status, 0);
  assert.equal(fs.existsSync(path.join(home, '.thumbgate', 'kiro', 'kiro-replies')), false, 'no reply text, nothing stored');
  const stop = go(['kiro-remember', '--global'], bare, JSON.stringify({ hook_event_name: 'Stop', cwd: bare, session_id: 's1', assistant_response: 'I renamed fetchUser to loadUser in 4 files and the tests pass.' }));
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, '', 'a Stop hook prints nothing: its output would be added to the agent context');
  // another Kiro window (other session) does not get this reply
  assert.equal(go(['kiro-capture', '--global'], bare, JSON.stringify({ prompt: 'thumbs up', session_id: 'other', cwd: bare })).status, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(home, '.thumbgate', 'kiro', 'feedback-log.jsonl'), 'utf8'), /renamed fetchUser/);
  const thumb = go(['kiro-capture', '--global'], bare, JSON.stringify({ prompt: 'thumbs up', session_id: 's1', cwd: bare }));
  assert.match(thumb.stdout, /stored a thumbs up/);
  const log = fs.readFileSync(path.join(home, '.thumbgate', 'kiro', 'feedback-log.jsonl'), 'utf8');
  assert.match(log, /renamed fetchUser to loadUser/, 'the lesson says what was rated');
  assert.equal(fs.existsSync(path.join(bare, '.thumbgate')), false);
  assert.equal(gate.runKiroRemember('{nope').exitCode, 0, 'bad JSON never blocks');
  // a secret that straddles the 1,500-character cut is redacted before the cut
  const secret = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
  const long = `${'x'.repeat(1480)} ${secret} done`;
  assert.equal(go(['kiro-remember', '--global'], bare, JSON.stringify({ hook_event_name: 'Stop', cwd: bare, session_id: 's2', assistant_response: long })).status, 0);
  const kept = fs.readdirSync(path.join(home, '.thumbgate', 'kiro', 'kiro-replies')).map((f) => fs.readFileSync(path.join(home, '.thumbgate', 'kiro', 'kiro-replies', f), 'utf8')).join('\n');
  assert.doesNotMatch(kept, /a1B2c3D4e5F6/, 'no part of the secret is kept');
  assert.match(fs.readFileSync(path.join(home, '.thumbgate', 'kiro', 'host-events.jsonl'), 'utf8'), /"kind":"subject"/);
});

test('self-protect lets plain reads of .kiro through and still refuses writes, moves, deletes and disguised or chained ones', () => {
  const reads = [
    'ls -la .kiro/hooks',
    'find .kiro/hooks -type f',
    'find . -name feedback-log.jsonl; ls .kiro/hooks',
    'ls .kiro/hooks && tail -n 5 .thumbgate/feedback-log.jsonl',
    'cat .kiro/hooks/*.json | grep -i install',
    'ls .kiro/hooks 2>/dev/null; tail -1 .thumbgate/feedback-log.jsonl',
    'ls .kiro/hooks 2>&1 | head',
    'git log --oneline -3 -- .kiro',
    'git status; ls .kiro',
  ];
  for (const cmd of reads) assert.equal(gate.selfProtectReason('shell', { command: cmd }), null, cmd);
  const writes = [
    'rm -rf .kiro/hooks', '/bin/rm .kiro/hooks/a', 'FOO=1 rm .kiro/hooks/a', 'sudo rm .kiro/hooks/a', 'mv .kiro .kiro.bak',
    'cp x .kiro/hooks/a', 'ls .kiro | xargs rm', 'find .kiro -delete', 'find .kiro -exec rm {} +', 'sed -i s/a/b/ .kiro/hooks/a',
    "bash -c 'rm -rf .kiro/hooks'", 'ls .kiro/hooks `rm -rf .kiro`', 'ls .kiro/hooks && $(rm -rf .kiro/hooks)',
    'ls .kiro; echo x > .kiro/hooks/a', 'cd .kiro/hooks && echo x>a', 'ls .kiro/hooks > /tmp/out.txt',
    'python3 -c "print(1)"; ls .kiro/hooks', 'python3 - <<EOF\nEOF\nls .kiro', 'git clean -fdx .kiro', 'git checkout -- .kiro',
    'ls .kiro/hooks | tee /dev/null',
    // forms the adversarial review found that a blocklist would miss
    'timeout 5 rm .kiro/hooks/a', 'command rm .kiro/hooks/a', 'time rm .kiro/hooks/a', 'nice rm .kiro/hooks/a', 'busybox rm .kiro/hooks/a',
    'r=rm; $r .kiro/hooks/a', '$(printf rm) .kiro/hooks/a', 'cat x | sh # .kiro', 'echo cm0= | base64 -d | sh # .kiro',
    "sed -n 'w .kiro/hooks/a' x", 'sort -o .kiro/hooks/a x', 'tar -xf a.tar -C .kiro', 'unzip a.zip -d .kiro', 'curl -o .kiro/hooks/a http://x',
    'git log --output=.kiro/hooks/a', 'git -c core.pager="rm .kiro/hooks/a" log', 'git checkout-index -f --prefix=.kiro/ a', 'git config x y # .kiro',
    'find .kiro -fls out', 'uniq .kiro/a .kiro/hooks/b', 'file -C -m .kiro/x', 'sort --out=.kiro/hooks/a .kiro/x', 'sort -uo .kiro/hooks/a x', 'sort -o.kiro/hooks/a x',
    'git log --out=.kiro/hooks/a', 'git diff --ext .kiro', 'cat $x .kiro/a', 'tail -f .kiro/hooks/a', 'rm -rf .k""iro/hooks', 'rm -rf .k\\iro/hooks', 'find ~ -name thumbgate.json -delete', 'rm ~/.k*/hooks/*', 'rm ~/.ki?o/hooks/*', 'rm ~/.[k]iro/hooks/a', 'rm .KIRO/hooks/a', 'shred .kiro/hooks/a', 'perl -e 1; ls .kiro', 'ruby -e 1; ls .kiro', 'php -r 1; ls .kiro', 'ls .kiro/hooks > /tmp/x',
  ];
  for (const cmd of writes) assert.ok(gate.selfProtectReason('shell', { command: cmd }), cmd);
  assert.ok(gate.selfProtectReason('shell', { command: 'rm thumbgate-x.json' }, '/home/p/.kiro/hooks'), 'a shell sitting inside .kiro');
  assert.equal(gate.selfProtectReason('shell', { command: 'ls' }, '/home/p/.kiro/hooks'), null);
  assert.equal(gate.selfProtectReason('shell', { command: 'rm .keep' }), null, 'other dot folders are not .kiro');
});
