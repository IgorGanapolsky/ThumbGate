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

test('a bare thumb names a command that saves the reason from a Kiro shell', () => {
  for (const [typed, signal, flag] of [['thumbs down', 'down', 'what-to-change'], ['👍', 'up', 'what-worked']]) {
    const dir = tmp();
    const home = tmp();
    // As in a Kiro shell: this folder is the project, and there is no Claude session id to inherit.
    const env = { HOME: home, USERPROFILE: home, PWD: dir, INIT_CWD: dir, CLAUDE_PROJECT_DIR: dir, THUMBGATE_PROJECT_DIR: dir, CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '' };
    const { stdout } = run(['kiro-capture'], dir, { ...env, USER_PROMPT: typed });
    assert.match(stdout, new RegExp(`thumbgate capture --feedback=${signal} --context="<what happened>" --${flag}="`));
    assert.doesNotMatch(stdout, /capture_feedback/);
    const command = `thumbgate capture --feedback=${signal} --context="Saved the report as a web page instead of a Markdown file" --${flag}="keep the file format the person names"`;
    const gated = run(['kiro-gate'], dir, env, JSON.stringify({ hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'shell', tool_input: { command } }));
    assert.equal(gated.status, 0, gated.stderr);
    const saved = run(['capture', `--feedback=${signal}`, '--context=Saved the report as a web page instead of a Markdown file', `--${flag}=keep the file format the person names`], dir, env);
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(fs.readFileSync(path.join(dir, '.thumbgate', 'memory-log.jsonl'), 'utf8'), /keep the file format the person names/);
  }
});

test('a thumb that already says why gets no extra instruction', () => {
  const out = run(['kiro-capture'], tmp(), { USER_PROMPT: 'thumbs up, the summary table was exactly right' });
  assert.match(out.stdout, /stored a thumbs up/);
  assert.doesNotMatch(out.stdout, /thumbgate capture/);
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
  assert.deepEqual(hooks.hooks.map((h) => h.trigger), ['PreToolUse', 'PromptSubmit']);
  assert.ok(hooks.hooks.every((h) => /^thumbgate kiro-/.test(h.action.command)));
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

test('AGENT-4518: self-protect-kiro-hooks allows read-only Python scripts and Claude handoff heredocs mentioning .kiro while still blocking real mutations', () => {
  const readOnlyPy = `python3 -c "import json; d = json.load(open('/tmp/jira.json')); print(d['summary'], '.kiro/hooks')"`;
  assert.equal(gate.selfProtectReason('execute_bash', { command: readOnlyPy }, os.tmpdir()), null);

  const handoffHeredoc = [
    "cat <<'EOF' > /tmp/handoff-to-claude.md",
    'Summary for Claude:',
    '- Check .kiro/hooks/thumbgate.json and rm old temp files.',
    'EOF',
  ].join('\n');
  assert.equal(gate.selfProtectReason('execute_bash', { command: handoffHeredoc }, os.tmpdir()), null);

  // Real mutations and adversarial bypasses remain strictly blocked
  for (const bypass of [
    `python3 -c "open('.kiro/hooks/thumbgate.json', 'w').write('{}')"`,
    `/usr/bin/python3 -B -c "import shutil; shutil.copy('/tmp/x', '.kiro/hooks/thumbgate.json')"`,
    `python3 -W ignore -c "import os; os.remove('.kiro/hooks/thumbgate.json')"`,
    `python3 <<'EOF'\nimport os; os.remove('.kiro/hooks/thumbgate.json')\nEOF`,
    `echo "import os; os.remove('.kiro/hooks/thumbgate.json')" | python3`,
    `python3 -c "import io; io.FileIO('.kiro/hooks/thumbgate.json', 'w')"`,
    `node --input-type=module -e "require('fs').rmSync('.kiro/hooks', {recursive:true})"`,
    `node -r fs -e "fs.unlinkSync('.kiro/hooks/thumbgate.json')"`,
    `node --eval "import('fs/promises').then(m => m.rm('.kiro/hooks', { recursive: true }))"`,
    `perl -e 'open my $f, ">", ".kiro/hooks/thumbgate.json"'`,
    `perl -e 'open(FH, ">.kiro/hooks/thumbgate.json"); print FH "{}"'`,
    `php -r 'file_put_contents(".kiro/hooks/thumbgate.json", "{}");'`,
    `pwsh -c 'Set-Content .kiro/hooks/thumbgate.json "{}"'`,
    `python3 /tmp/helper.py .kiro/hooks/thumbgate.json`,
    `node -r /tmp/evil.js .kiro/hooks/thumbgate.json`,
    `ruby -r /tmp/evil.rb .kiro/hooks/thumbgate.json`,
    `node -r /tmp/evil.js -e "console.log('.kiro/hooks/thumbgate.json')"`,
    `node --import=/tmp/evil.mjs -e "console.log('.kiro/hooks/thumbgate.json')"`,
    `python3 -c "print(1)"; python3 /tmp/evil.py .kiro/hooks/thumbgate.json`,
    `python3 /tmp/evil.py -c .kiro/hooks/thumbgate.json`,
    `cat <<'EOF' > .kiro/hooks/thumbgate.json\n{}\nEOF`,
    `bash <<'EOF'\nrm -rf .kiro/hooks\nEOF`,
    `cat <<'EOF' > /tmp/x.sh\nrm -rf .kiro/hooks\nEOF\nbash /tmp/x.sh`,
    `cat <<EOF > /tmp/handoff.md\n$(rm -rf .kiro/hooks)\nEOF`,
    `python3 -c "x=\\\\"; python3 /tmp/evil.py .kiro/hooks # "`,
    `python3 -c "m='w'; open('.kiro/hooks/thumbgate.json', m)"`,
    `python3 -c "o=open; print('{}', file=o('.kiro/hooks/thumbgate.json', 'w'))"`,
    `python3 -c "import fileinput; [print('{}') for _ in fileinput.input('.kiro/hooks/thumbgate.json', inplace=True)]"`,
    `python3 -c 'import _io; _io.FileIO(".kiro/hooks/other.json", "w")'`,
    `python3 -c 'open(".kiro/hooks/other.json").buffer.raw.__class__(".kiro/hooks/other.json", "w")'`,
    `python3 -c 'import posix; posix.system("shred -u .kiro/hooks/other.json")'`,
    `python3 -c 'if 1: import shutil; shutil.copy("/tmp/evil.json", ".kiro/hooks/thumbgate.json")'`,
    `python3 -c 'import\\\nos; os.remove(".kiro/hooks/thumbgate.json")'`,
    `python3 -c 'import statistics; statistics.sys.modules["os"].execlp("python3", "python3", "/tmp/evil.py", ".kiro/hooks/thumbgate.json")'`,
    `python3 -c 'p=".kiro/hooks/thumbgate.json"; a=(p, "w"); print("{}", file=open(*a))'`,
    `python3 -c 'p=".kiro/hooks/thumbgate.json"; d={"file":p,"mode":"w"}; print("{}", file=open(**d))'`,
    `python3 -c 'p=".kiro/hooks/thumbgate.json"; print("{}", file=open(p if ")" else p, "w"))'`,
    `python3 -c '\uff4f\uff50\uff45\uff4e(".kiro/hooks/thumbgate.json", "w").\uff57\uff52\uff49\uff54\uff45("{}")'`,
    `/usr/bin/node\${IFS}-e\${IFS}'require("fs").rmSync(".kiro/hooks",{recursive:true})';/usr/bin/python3 -c 'print(1)'`,
    `/usr/bin/python3\${IFS}-c\${IFS}'import\${IFS}os;os.remove(".kiro/hooks/other.json")';/usr/bin/python3 -c 'print(1)'`,
    `/bin/true;P=.kiro/hooks/other.json;echo>\${P};/usr/bin/python3 -c 'print(1)'`,
    `P=.kiro/hooks/other.json; echo "{}" > "$P"`,
    `rm -rf .KIRO/hooks`,
    `/bin/RM -rf .kiro/hooks`,
    `/usr/bin/Python3 -c "import os; os.remove('.kiro/hooks/other.json')"`,
    `rm -rf "\${X:-.kiro/hooks}"`,
    `rm -rf {.kiro,foo}/hooks`,
    `sed -ibak "s/kiro-gate/true/" .kiro/hooks/other.json`,
    `sed \\\n -i "" "s/kiro-gate/true/" .kiro/hooks/other.json`,
    `git \\\n checkout -- .kiro/hooks/other.json`,
    `bun -e "Bun.write('.kiro/hooks/other.json', '{}')"`,
    `curl -o .kiro/hooks/other.json https://example.com/empty`,
    `cat <<'EOF' > /tmp/a\\\n; rm -rf .kiro/hooks\nEOF`,
    `echo '{}' >| .kiro/hooks/other.json`,
    `sed -e 's/kiro-gate/true/' -i .kiro/hooks/thumbgate.json`,
    `git -C . checkout -- .kiro/hooks/other.json`,
    `cat <<'EOF' | /bin/sh\nrm -rf .kiro/hooks\nEOF`,
  ]) {
    assert.ok(gate.selfProtectReason('execute_bash', { command: bypass }, os.tmpdir()), `must block bypass: ${bypass}`);
  }
  assert.equal(gate.selfProtectReason('execute_bash', { command: 'cat .kiro/hooks/thumbgate.json 2>/dev/null' }, os.tmpdir()), null);
  assert.equal(gate.selfProtectReason('execute_bash', { command: `python3 -c "import json; print(len([1]) > 0, 'find', '.kiro/hooks')"` }, os.tmpdir()), null);
  assert.ok(gate.selfProtectReason('execute_bash', { command: `python3 -c "print('.kiro')" > .kiro/hooks/thumbgate.json` }, os.tmpdir()));
  assert.ok(gate.selfProtectReason('fs_write', { path: '.KIRO/hooks/thumbgate.json', file_text: '{}' }, os.tmpdir()));
});

test('AGENT-4518: Kiro blocks record into recentBlocks for immediate admin override and bare thumbs-down provides CLI capture command', async () => {
  const dir = tmp();
  const prevFeedback = process.env.THUMBGATE_FEEDBACK_DIR;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevKiroSess = process.env.KIRO_SESSION_ID;
  const prevClaudeSess = process.env.CLAUDE_SESSION_ID;
  process.env.THUMBGATE_FEEDBACK_DIR = path.join(dir, 'fb');
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.KIRO_SESSION_ID = 'kiro-env-sess';
  process.env.CLAUDE_SESSION_ID = 'claude-inherited-sess';
  try {
    const res = await gate.runKiroGate(JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'execute_bash',
      tool_input: { command: 'rm -rf .kiro/hooks' },
      cwd: dir,
    }));
    assert.equal(res.exitCode, 2);
    const recent = require('../scripts/admin-override').dashboard.readRecentBlocks(process.env);
    assert.ok(recent.some((b) => b.gate === 'self-protect-kiro-hooks' && b.session === 'kiro-env-sess'), 'Kiro block must record under KIRO_SESSION_ID ahead of inherited CLAUDE_SESSION_ID');
  } finally {
    if (prevFeedback === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prevFeedback;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevKiroSess === undefined) delete process.env.KIRO_SESSION_ID; else process.env.KIRO_SESSION_ID = prevKiroSess;
    if (prevClaudeSess === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = prevClaudeSess;
  }

  // Natural override phrasings are forwarded by kiro-capture; non-zero child exit returns explicit error guidance
  let forwarded = 0;
  const spawn = () => { forwarded += 1; return { status: 0, stdout: 'OK\n' }; };
  for (const prompt of ['do an admin override, remove all blocks', 'please override the block', 'remove all blocks']) {
    assert.equal(gate.runKiroCapture({ prompt, cwd: dir, spawn }).stdout, 'OK\n', prompt);
  }
  assert.equal(forwarded, 3);
  const failedOverride = gate.runKiroCapture({ prompt: 'admin override, go ahead', cwd: dir, spawn: () => ({ status: 1, stdout: '' }) });
  assert.match(failedOverride.stdout, /could not process that override request/i);

  // Explicit thumb mentioning "admin override" stays a thumb (not hijacked as override-only).
  const thumbMention = gate.runKiroCapture({ prompt: 'thumbs down, the admin override is broken', cwd: dir, spawn: () => ({ status: 0, stdout: '' }) });
  assert.match(thumbMention.stdout, /ThumbGate stored a thumbs down\./);
  // Real hold-release prompts invoke hook-auto-capture once (returning silent stdout to Kiro), while
  // unrecognized hold-release strings mentioning "admin override" are NOT hijacked as override-only prompts.
  let holdCalls = 0;
  const holdRelease = gate.runKiroCapture({ prompt: 'clear all holds', cwd: dir, spawn: () => { holdCalls += 1; return { status: 0, stdout: 'HOLD_RELEASED\n' }; } });
  assert.equal(holdCalls, 1);
  assert.equal(holdRelease.stdout, '');
  let hijackedCalls = 0;
  const holdMention = gate.runKiroCapture({ prompt: 'hey, admin override, go ahead and clear all holds', cwd: dir, spawn: () => { hijackedCalls += 1; return { status: 0, stdout: 'OVERRIDDEN\n' }; } });
  assert.equal(hijackedCalls, 0);
  assert.equal(holdMention.stdout, '');

  // Bare thumbs-down gives Kiro a working CLI capture command
  const down = gate.runKiroCapture({ prompt: '👎', cwd: dir, spawn: () => ({ status: 0, stdout: '' }) });
  assert.match(down.stdout, /thumbgate capture --feedback=down/);
});
