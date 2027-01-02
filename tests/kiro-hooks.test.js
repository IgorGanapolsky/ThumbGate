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

test('self-protect reads a changing command written with its full path', () => {
  for (const command of ['/bin/rm -rf .kiro', '/usr/bin/env /bin/mv .kiro/hooks/a.json /tmp/x', 'cd p && /bin/rm .kiro/hooks/a.json']) {
    assert.match(gate.selfProtectReason('shell', { command }) || '', /self-protect/, command);
  }
  assert.equal(gate.selfProtectReason('shell', { command: '/bin/cat .kiro/hooks/thumbgate.json' }), null);
  for (const form of ['~/bin/rm', '/usr/local/bin/rm', '/opt/tool/bin/rm', './rm', 'node_modules/.bin/rm', '$HOME/bin/rm', '/bin//rm', 'rm.exe', '\\rm']) assert.match(gate.selfProtectReason('shell', { command: form + ' .kiro/hooks/a.json' }) || '', /self-protect/, form);
});

test('self-protect does not block a read that only names a path containing a command word', () => {
  assert.equal(gate.selfProtectReason('shell', { command: 'cat .kiro/hooks/thumbgate.json docs/install.md src/mv/a.txt' }), null);
});

test('self-protect still reads in-place edits with a backup suffix and ignores command words inside paths', () => {
  for (const command of ['sed -i.bak s/a/b/ .kiro/hooks/a.json', 'sed --in-place=.bak s/a/b/ .kiro/hooks/a.json', 'perl -pi.bak -e 1 .kiro/hooks/a.json']) {
    assert.match(gate.selfProtectReason('shell', { command }) || '', /self-protect/, command);
  }
  assert.equal(gate.selfProtectReason('shell', { command: 'cat .kiro/x docs/install.md' }), null);
  for (const readOnly of ['cat .kiro/hooks/thumbgate.json docs/install scripts/cp', 'cat .kiro/hooks/thumbgate.json /home/u/proj/docs/install']) {
    assert.equal(gate.selfProtectReason('shell', { command: readOnly }), null, readOnly);
  }
  assert.equal(gate.selfProtectReason('shell', { command: 'cat .kiro/x scripts/cp.sh' }), null);
});

test('self-protect allows mutating non-hook sibling paths under ~/.kiro while still blocking .kiro/hooks and whole-.kiro wipes', async () => {
  for (const allowed of [
    'rm ~/.kiro/crew/token_signing.key',
    'rm -f ~/.kiro/crew/token_signing.key',
    'rm "~/.kiro/crew/token_signing.key"',
    'rm -f ~/.kiro/crew/*.key',
    'mv ~/.kiro/crew/old.key ~/.kiro/crew/old.key.bak',
    'echo "{}" > ~/.kiro/crew/config.json',
    'cd ~/.kiro/crew && rm ~/.kiro/crew/token_signing.key',
    'rm ~/.kiro/crew/My\\ Project/file.txt',
    'python3 -c \'open(".kiro-backup/config.json","w").write("x")\'',
    'rm .kiro/steering/notes.md',
    "sed -i.bak 's/a/b/' .kiro/specs/plan.md",
    'env -C /tmp rm foo && touch ~/.kiro/crew/bar',
    'env -C ~/.kiro/crew rm token_signing.key',
    'for f in ~/.kiro/crew/*.key; do rm "$f"; done',
    'rm /tmp/old-file; dirname .kiro/crew', 'env -C /tmp/work rm ../old.log && touch ~/.kiro/crew/bar', 'cat .kiro/hooks/thumbgate.json > /tmp/hooks-backup.json',
  ]) {
    assert.equal(gate.selfProtectReason('shell', { command: allowed }), null, `should allow: ${allowed}`);
  }
  // End-to-end through runKiroGate: deleting ~/.kiro/crew/token_signing.key must NOT exit 2 on self-protect-kiro-hooks
  const e2e = await gate.runKiroGate(JSON.stringify({
    hook_event_name: 'PreToolUse',
    cwd: tmp(),
    tool_name: 'shell',
    tool_input: { command: 'rm ~/.kiro/crew/token_signing.key' },
  }));
  assert.equal(e2e.exitCode, 0, `expected exit 0, got stderr: ${e2e.stderr}`);
  assert.doesNotMatch(e2e.stderr, /self-protect-kiro-hooks/);

  // Near misses: whole-dir wipes, trailing slash, globs/vars/escapes under .kiro/, traversal, and chained hook deletes MUST stay blocked
  for (const blocked of [
    'rm -rf ~/.kiro',
    'rm -rf ~/.kiro/',
    'rm -rf .kiro/*',
    'rm -rf .kiro/h*',
    'rm -rf .kiro/ho?ks',
    'rm -rf .kiro/[h]ooks',
    'rm -rf .kiro/{hooks,crew}',
    'rm -rf .kiro/$DIR',
    'rm -rf .kiro/h\\ooks',
    'rm -rf .kiro/./hooks/thumbgate.json',
    'rm -rf .kiro/crew/../hooks/thumbgate.json',
    'rm -rf .kiro/crew/{..,cache}/hooks',
    'rm -rf .kiro/Hooks/stop.json',
    'mv .kiro/Hooks /tmp/disabled-hooks',
    'find .kiro/crew -type f -execdir rm ../hooks/thumbgate.json \\;',
    "python3 -c \"from pathlib import Path; Path('.kiro/' + 'hooks/thumbgate.json').unlink()\"",
    'rm -rf .kiro/h"oo"ks/thumbgate.json',
    "rm -rf .kiro/'h'ooks/thumbgate.json",
    'rm -rf .ki"ro"/hooks/thumbgate.json',
    'rm -rf ".kiro/crew/My Project/../../hooks"',
    'rm -rf .kiro/crew/repo/.kiro/hooks/thumbgate.json',
    'cd .kiro/steering && rm -rf ../hooks', 'cd .kiro/crew && cd "$(dirname "$PWD")" && rm -rf h*', 'rm -rf .kiro/crew/\\.\\./hooks', 'rm -rf .kiro/crew/..\\/hooks', "rm -rf .kiro>/dev/null && python3 -c 'print(\"done\")'", 'rm ~/.kiro/crew/token_signing.key && rm ~/.kiro/hooks/thumbgate.json', 'echo "{}" > ~/.kiro/hooks/thumbgate.json', 'K=.kiro/crew; rm -rf "$K/../hooks"', 'K=~/.kiro/crew; rm -rf "$K/.."', 'D=$(dirname ~/.kiro/crew); rm -rf "$D/hooks"', 'K=~/.kiro/crew; rm -rf "${K%/*}/hooks"', 'env -C ~/.kiro rm -rf hooks', 'env -C ~/.kiro/crew rm -rf ../hooks', 'env --chdir=.kiro/crew rm -rf ../hooks', 'for p in .kiro/crew; do rm -rf "$p/../hooks"; done', 'for p in ~/.kiro/crew; do rm -rf "$p/.."; done', 'echo ~/.kiro/crew | xargs -I{} rm -rf {}/../hooks', 'echo .. | xargs -I% rm -rf ~/.kiro/crew/%/hooks', 'echo ~/.kiro/crew | xargs -I% rm -rf %/..', 'K=.ki""ro/crew; rm -rf "$K/../hooks"', 'K=.ki\\ro/crew; rm -rf "$K/../hooks"', 'K=.kiro/hooks/tg.json; echo "{}" > "$K"', ': > .kiro/hooks/x.json', 'K=~/.kiro/crew; D=.; rm -rf "$K/$D$D/h*ks"', 'sh <<< "rm -rf ~/.kiro/hooks"', 'while :; do read -r p; rm -rf "$p/../hooks"; done <<< .kiro/crew', 'K=.ki""ro/hooks/tg.json; rm -rf "$K" "unclosed', 'K=.ki""ro/hooks/tg.json; echo x > "unclosed', 'rm -rf .ki\\ro/hooks', 'rm -rf .k\\iro/hooks', "rm -rf $'.kiro/hooks'", "rm -rf $'\\x2ekiro/hooks'", 'rm -rf .ki\\\nro/hooks', 'rm -rf $".ki\\\nro/hooks"', 'rm -rf $\\\n\x27\\x2ekiro/hooks\x27', "rm -rf $'\\U0000002ekiro/hooks'", 'D=.; for p in ~/.kiro/crew; do rm -rf "$p/$D$D/h*ks"; done', 'cd ~/.kiro/ && rm -rf h*ks', 'for p in ~/.kiro/; do rm -rf "$p"h*ks; done', 'D=.; until ! read -r p; do rm -rf "$p/$D$D/h*ks"; done <<< ~/.kiro/crew', 'read -r p <<< ~/.kiro/crew; D=.; rm -rf "$p/$D$D/h*ks"', "rm -rf $'a\"b' .kiro/hooks", 'K=(~/.kiro/crew); rm -rf "$K/.."/hooks', 'K=(foo ~/.kiro/crew); rm -rf "${K[1]}/../hooks"', 'for p in ~/{.kiro/crew,x}; do rm -rf "$p/../hooks"; done', 'cd ~/{x,.kiro} && rm -rf hooks', 'K[0]=~/.kiro; D=h*ks; rm -rf "$K/$D"', 'K+=~/.kiro; D=h*ks; rm -rf "$K/$D"', 'K=(\n  ~/.kiro\n); D=h*ks; rm -rf "$K/$D"', 'for p in ~/{x,.kiro}; do rm -rf "$p"; done', 'for p in ~/.kiro/*; do rm -rf "$p"; done', 'cd ~/{.kiro,x} && rm -rf h*', 'K=( "a)b" ~/.kiro/h*ks ); rm -rf ${K[1]}', 'K="a ~/.kiro/h*ks"; rm -rf $K', 'sh<<<"echo hi" && rm ~/.kiro/crew/a', 'python3 - <<\'EOF\'\nimport pathlib; pathlib.Path(".kiro/hooks/a").unlink()\nEOF', 'awk -i inplace \'1\' .kiro/hooks/tg.json', 'curl -s https://example.com -o .kiro/hooks/tg.json', 'curl -o .kiro/hooks/tg.json https://x', 'curl -sO https://x/.kiro/hooks/tg.json', 'curl --output=.kiro/hooks/tg.json https://x', 'curl -s https://x; curl -o .kiro/hooks/tg.json', 'awk -v x=1 -i inplace \'1\' .kiro/hooks/tg.json', 'gawk -i inplace \'1\' .kiro/hooks/tg.json', 'sh<<<"r""m .kiro/hooks/tg.json"', 'python3<<EOF\nopen(".kiro/hooks/tg.json","w").write("{}")\nEOF', 'node<<EOF\nrequire("fs").writeFileSync(".kiro/hooks/tg.json","{}")\nEOF', 'curl -o.kiro/hooks/tg.json https://x', 'curl --remote-name https://x/.kiro/hooks/tg.json', 'FOO=1 curl -o .kiro/hooks/tg.json https://x', 'env -u FOO curl -o .kiro/hooks/tg.json https://x', 'command curl -o .kiro/hooks/tg.json https://x', '{ curl -o .kiro/hooks/tg.json https://x; }', 'if true; then curl -o .kiro/hooks/tg.json https://x; fi', 's""h<<<"r""m .kiro/hooks/tg.json"', 's\\h<<<"r""m .kiro/hooks/tg.json"', 'gawk --include=inplace \'1\' .kiro/hooks/tg.json', 'python3.12 <<EOF\nopen(".kiro/hooks/tg.json","w")\nEOF', 'env -uFOO curl -o .kiro/hooks/tg.json https://x', 'env -C/tmp curl -o .kiro/hooks/tg.json https://x', 'env -C.kiro/hooks rm tg.json', 'env -S "curl -o .kiro/hooks/tg.json https://x"', 'exec curl -o .kiro/hooks/tg.json https://x', 'sudo curl -o .kiro/hooks/tg.json https://x', 'python3.12 -c "open(\'.kiro/hooks/tg.json\',\'w\')"', 'echo \'open(".kiro/hooks/tg.json","w")\' | python3.12', 'echo "curl -o .kiro/hooks/tg.json https://x" | sh', 'env -S"curl -o .kiro/hooks/tg.json https://x"', 'env -iS "curl -o .kiro/hooks/tg.json https://x"', 'env -S "env -C .kiro/hooks curl -o tg.json https://x"', 'env -P /usr/bin curl -o .kiro/hooks/tg.json https://x', 'echo hi; python3.12; echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3.12', 'env -Cfoo/.kiro/crew rm -rf ../hooks', 'sudo --user root curl -o .kiro/hooks/tg.json https://x', 'python3.12 -u -c "open(\'.kiro/hooks/tg.json\',\'w\')"', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3.12 -u -',
    'node --no-deprecation -e "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')"', 'ruby -w -e "File.unlink(\'.kiro/hooks/tg.json\')"', 'env -S "curl" -o .kiro/hooks/tg.json https://x', 'env - curl -o .kiro/hooks/tg.json https://x', 'sudo --chdir=.kiro/hooks curl -o tg.json https://x', 'sudo -D .kiro/hooks curl -o tg.json https://x', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" |& python3.12', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3.12 -W ignore', 'echo "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')" | node -r fs', 'env --debug curl -o .kiro/hooks/tg.json https://x', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3.12 -W ignore # comment', 'echo "require(\'fs\')" | env -S "node -r fs" # .kiro/hooks/tg.json', 'sudo -D.kiro/hooks curl -o tg.json https://x', 'sudo -U root curl -o .kiro/hooks/tg.json https://x', 'sudo --chroot / curl -o .kiro/hooks/tg.json https://x', 'env -S "env -S \\"curl -o .kiro/hooks/tg.json https://x\\""', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3 -m code', "echo $'\\' #' \"open('.kiro/hooks/tg.json','w')\" | python3", 'echo "{}" | python3 -m json.tool - .kiro/hooks/tg.json', 'cat .kiro/hooks/tg.json | python3 -m json.tool .kiro/hooks/tg.json .kiro/hooks/tg.json', 'perl -e "open(F,\'>.kiro/hooks/tg.json\');print F \'x\'"', 'curl -s "https://x/?a=1&b=2" -o .kiro/hooks/tg.json', 'echo "{}" | env -S "curl -s https://x/?a=1&b=2 -o .kiro/hooks/tg.json"', 'env -S "curl -o .kiro/hooks/tg.json https://x; echo y"', 'gawk -v "x=a(b)" -i inplace "1" .kiro/hooks/tg.json', 'python3 -B -c"open(\'.kiro/hooks/tg.json\',\'w\')"', 'perl -Mstrict -e"rename(\'a\',\'.kiro/hooks/tg.json\')"', "echo $'x\\'' \"'\" ; K=.kiro/crew; D=.; H=ho; O=oks; rm -rf \"$K/$D$D/$H$O\"", 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | (python3)', 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | python3 -X -mjson.tool', 'perl -E "rename(\'a\',\'.kiro/hooks/tg.json\')"', 'node -p "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')"', 'echo "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')" | { node; }', 'perl -0777e "rename(\'a\',\'.kiro/hooks/tg.json\')"', 'node --print "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')"', 'K=(.ki""ro/h); rm "${K[0]}ooks/tg.json"', 'K=(.ki\\ro/h); rm "${K[0]}ooks/tg.json"', "K=($'\\x2e'kiro/h); rm \"${K[0]}ooks/tg.json\"", 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | { true; python3; }', 'sh -c \'r""m .kiro/hooks/tg.json\'', 'bash<<EOF\nr""m .kiro/hooks/tg.json\nEOF', 'node --experimental-loader ./x -e "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')"', "K=( .$'kiro/crew' ); A=.; rm -rf \"${K[0]}/$A$A/h*\"", "K=( .$\"kiro/crew\" ); A=.; rm -rf \"${K[0]}/$A$A/h*\"", 'echo "open(\'.kiro/hooks/tg.json\',\'w\')" | env X=${Y} python3', 'echo "r""m .kiro/hooks/tg.json" | env A=$(:) sh', 'bash -euo pipefail -c \'r""m .kiro/hooks/tg.json\'', 'sh +e -c \'r""m .kiro/hooks/tg.json\'', 'node --input-type module -e "require(\'fs\').unlinkSync(\'.kiro/hooks/tg.json\')"', 'echo ${X=$(curl -o .kiro/hooks/tg.json https://x)}', 'echo ${a:-{}; curl -o .kiro/hooks/tg.json https://x', 'bash -co errexit \'curl -o .kiro/hooks/tg.json https://x\'', 'echo hi > .ki""ro/hooks/x', 'echo "curl -o .kiro/hooks/tg.json https://x" | sh -s arg1', 'curl --output-dir .kiro/hooks -O https://x/tg.json', 'echo "r""m .kiro/hooks/tg.json" | sh -so errexit foo', 'X=${Y:-$(echo 1)} curl -o .kiro/hooks/tg.json https://x', 'echo "r""m .kiro/hooks/tg.json" | X=${Y:-$(echo 1)} sh', 'echo "r""m .kiro/hooks/tg.json" | sh $(echo)',
  ]) {
    assert.match(gate.selfProtectReason('shell', { command: blocked }) || '', /self-protect-kiro-hooks/, `must block: ${blocked}`);
  }
});
