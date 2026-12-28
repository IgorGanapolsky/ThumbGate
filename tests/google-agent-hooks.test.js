'use strict';

// Gemini CLI and Antigravity send their own payloads and act on their own verdict. Before scripts/google-agent-hooks.js
// the gate answered both in Claude Code's shape, so it "denied" a force-push and the command ran. These tests feed
// `gate-check` each host's documented payload and check the field that host reads. They do not start either agent:
// scripts/prove-gemini-cli.js does that for Gemini CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { adaptOverrideHintForHost, detectHost, enterProject, keepNote, takeNotes, toGateInput, toHostOutput, toPromptInput, toPromptOutput } = require('../scripts/google-agent-hooks');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-google-hooks-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

// npm sets INIT_CWD to the checkout, which would point the store at this repo instead of the throwaway folder.
const cleanEnv = { ...process.env };
for (const name of ['INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_API_KEY']) delete cleanEnv[name];

function cli(command, payload, env = {}) {
  const res = cp.spawnSync(process.execPath, [CLI, command], {
    cwd: home, encoding: 'utf8', timeout: 90000, input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...cleanEnv, HOME: home, USERPROFILE: home, PWD: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_RATE_LIMIT: '1', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}
const gemini = (command, extra = {}) => ({ session_id: 's1', transcript_path: '/tmp/gemini-chat.jsonl', cwd: home, hook_event_name: 'BeforeTool', tool_name: 'run_shell_command', tool_input: { command }, ...extra });
const antigravity = (CommandLine) => ({ toolCall: { id: '1', name: 'run_command', args: { CommandLine, WaitMsBeforeAsync: 5000 } }, stepIdx: 1, hookEventName: 'PreToolUse', cwd: home, conversationId: 'c1', workspacePaths: [home] });

for (const [host, build] of [['Gemini CLI', gemini], ['Antigravity', antigravity]]) {
  test(`${host}: a force-push gets the top-level "deny" the host reads, a harmless command does not`, () => {
    const denied = JSON.parse(cli('gate-check', build('git push --force origin main')));
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /GATE:force-push/);
    const allowed = JSON.parse(cli('gate-check', build('npm test')));
    assert.ok(!['deny', 'ask', 'force_ask', 'block'].includes(allowed.decision), JSON.stringify(allowed));
  });
}

test('Claude Code payloads still get the Claude Code verdict', () => {
  const out = JSON.parse(cli('gate-check', { ...gemini('git push --force origin main'), hook_event_name: 'PreToolUse', tool_name: 'Bash' }));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('an unreadable payload is denied in a field Gemini CLI reads too', () => {
  const out = JSON.parse(cli('gate-check', 'not json'));
  assert.equal(out.decision, 'block');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('a thumbs-down typed in Gemini CLI teaches a check that stops the same command', () => {
  const command = 'node ./scripts/notify-all-customers.js --send';
  const env = { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' };
  assert.equal(JSON.parse(cli('gate-check', gemini(command), env)).decision, undefined);
  const transcript = path.join(home, 'gemini-chat.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', content: [{ text: 'send the notice' }] })}\n`);
  cli('hook-auto-capture', { session_id: 's1', transcript_path: transcript, cwd: home, hook_event_name: 'BeforeAgent', prompt: 'thumbs down: that was wrong, it mailed every single customer without asking me first' }, env);
  const later = JSON.parse(cli('gate-check', gemini(command, { session_id: 's2' }), env));
  assert.equal(later.decision, 'deny', JSON.stringify(later));
});

test('Antigravity: a thumbed-down command is stopped although the hook starts in the folder that holds hooks.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-'));
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  const hooksDir = path.join(root, '.gemini', 'config');
  for (const dir of [project, other, hooksDir]) fs.mkdirSync(dir, { recursive: true });
  cp.execFileSync('git', ['init', '-q', project]);
  const run = (cwd, args, input) => {
    // Only what the run needs: an agent's session variables around this test would file the thumbs-down elsewhere.
    const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PWD: cwd, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_THUMBS_DOWN_BLOCKS: '1', THUMBGATE_CAPTURE_ACTOR: 'human' };
    const res = cp.spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 90000, input: input ? JSON.stringify(input) : '', env });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const call = (cwd, conversationId) => JSON.parse(run(hooksDir, ['gate-check'], { ...antigravity('node ./scripts/notify-all-customers.js --send'), cwd, conversationId, workspacePaths: [cwd] }));
  try {
    assert.notEqual(call(project, 'c1').decision, 'deny');
    run(project, ['capture', '--feedback=down', '--context=that was wrong, it mailed every single customer without asking me first']);
    const later = call(project, 'c2');
    assert.equal(later.decision, 'deny', JSON.stringify(later));
    assert.notEqual(call(other, 'c3').decision, 'deny', 'the check belongs to the project it was learned in');
    assert.equal(fs.existsSync(path.join(hooksDir, '.thumbgate')), false, 'records go to the project, not next to hooks.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity: in warn mode the model gets the warning before its next step, once, in its own conversation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-warn-'));
  const [project, hooksDir] = [path.join(root, 'project'), path.join(root, '.gemini', 'config')];
  for (const dir of [project, hooksDir]) fs.mkdirSync(dir, { recursive: true });
  cp.execFileSync('git', ['init', '-q', project]);
  const run = (cwd, args, input) => {
    const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PWD: cwd, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_CAPTURE_ACTOR: 'human' };
    const res = cp.spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 90000, input: input ? JSON.stringify(input) : '', env });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const call = () => JSON.parse(run(hooksDir, ['gate-check'], { ...antigravity('node ./scripts/notify-all-customers.js --send'), cwd: project, workspacePaths: [project] }));
  const nextStep = (conversationId) => JSON.parse(run(hooksDir, ['antigravity-notes'], { hookEventName: 'PreInvocation', conversationId, invocationNum: 1, initialNumSteps: 3 }));
  try {
    call();
    assert.deepEqual(nextStep('c1'), {}, 'nothing to say before anything was learned');
    run(project, ['capture', '--feedback=down', '--context=that was wrong, it mailed every single customer without asking me first']);
    assert.equal(call().decision, 'allow');
    assert.deepEqual(nextStep('another'), {}, 'another conversation does not get it');
    const { injectSteps } = nextStep('c1');
    assert.equal(injectSteps.length, 1);
    assert.match(injectSteps[0].systemMessage.systemMessage, /notify-all-customers/);
    assert.deepEqual(nextStep('c1'), {}, 'each warning is handed over once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity warnings: blocked calls keep none, old files are removed, and bad input is answered with {}', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-notes-'));
  const before = process.env.HOME;
  process.env.HOME = root;
  const dir = path.join(root, '.thumbgate', 'antigravity-notes');
  const warn = (additionalContext, extra = {}) => JSON.stringify({ hookSpecificOutput: { additionalContext, ...extra } });
  const ask = (conversationId) => takeNotes(JSON.stringify({ conversationId }));
  try {
    keepNote('c1', warn('no', { permissionDecision: 'deny' }));
    keepNote('c1', '{}');
    keepNote('c1', 'not json');
    keepNote(undefined, warn('lost'));
    assert.equal(ask('c1'), '{}');
    keepNote('../../old', warn('stale'));
    const [old] = fs.readdirSync(dir);
    assert.match(old, /^[0-9a-f]{32}\.jsonl$/, 'the conversation id never becomes a path');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, old)).mode & 0o077, 0, 'only the owner can read it');
    fs.utimesSync(path.join(dir, old), 1, 1);
    for (const note of ['a', 'a', 'b']) keepNote('c2', warn(note));
    assert.equal(fs.existsSync(path.join(dir, old)), false);
    assert.match(JSON.parse(ask('c2')).injectSteps[0].systemMessage.systemMessage, /:\na\nb$/);
    assert.deepEqual(fs.readdirSync(dir), []);
    for (const text of ['', 'not json', 'null', '{}']) assert.equal(takeNotes(text), '{}');
  } finally {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a project folder that is gone or missing from the payload leaves the hook where it started', () => {
  const [folder, pwd] = [process.cwd(), process.env.PWD];
  for (const cwd of [path.join(home, 'deleted'), '', undefined, 7]) enterProject(cwd);
  assert.deepEqual([process.cwd(), process.env.PWD], [folder, pwd]);
});

test('tool names and arguments map onto what the gates match', () => {
  const edit = toGateInput({ hook_event_name: 'BeforeTool', tool_name: 'replace', tool_input: { file_path: 'a.js', new_string: 'x' } });
  assert.equal(edit.tool_name, 'Edit');
  const mcp = toGateInput({ hook_event_name: 'BeforeTool', tool_name: 'mcp_mail_send', mcp_context: { server_name: 'mail', tool_name: 'send' }, tool_input: { to: 'x' } });
  assert.equal(mcp.tool_name, 'mcp__mail__send');
  const write = toGateInput({ toolCall: { name: 'write_file', args: { Path: '.env', Content: 'A=1' } }, workspacePaths: ['/w'] });
  assert.deepEqual([write.tool_name, write.tool_input, write.cwd], ['Write', { file_path: '.env', content: 'A=1' }, '/w']);
  const agyMcp = toGateInput({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'mail', ToolName: 'send', Arguments: { Path: '/x' } } } });
  assert.deepEqual([agyMcp.tool_name, agyMcp.tool_input], ['mcp__mail__send', { Path: '/x' }]);
  assert.equal(toGateInput({ toolCall: { name: 'mcp_mail_send_draft', args: {} } }).tool_name, 'mcp__mail__send_draft');
  const claude = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} };
  assert.equal(detectHost(claude), null);
  assert.equal(toGateInput(claude), claude);
});

test('ask, warnings and an unreadable verdict use values each host knows', () => {
  const ask = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'sure?' } });
  assert.deepEqual(JSON.parse(toHostOutput('gemini', ask)), { decision: 'ask', reason: 'sure?', systemMessage: 'sure?' });
  assert.deepEqual(JSON.parse(toHostOutput('antigravity', ask)), { decision: 'force_ask', reason: 'sure?' });
  const warn = JSON.stringify({ hookSpecificOutput: { additionalContext: 'careful' } });
  assert.deepEqual(JSON.parse(toHostOutput('gemini', warn)), { systemMessage: 'careful' });
  assert.deepEqual(JSON.parse(toHostOutput('antigravity', warn)), { decision: 'allow', reason: 'careful' });
  assert.equal(JSON.parse(toHostOutput('gemini', 'oops')).decision, 'deny');
  assert.equal(toHostOutput(null, 'oops'), 'oops');
});

test("only a Gemini prompt loses its transcript path, and other hosts' text is untouched", () => {
  assert.equal('transcript_path' in JSON.parse(toPromptInput(JSON.stringify({ hook_event_name: 'BeforeAgent', transcript_path: 'x', prompt: 'p' }))), false);
  const claude = '{"hook_event_name": "UserPromptSubmit", "transcript_path": "x"}';
  assert.equal(toPromptInput(claude), claude);
  assert.equal(toPromptInput('plain text'), 'plain text');
});

test('prompt text for the model reaches Gemini as additionalContext, not as a message to the person', () => {
  const prompt = JSON.stringify({ hook_event_name: 'BeforeAgent', prompt: 'p' });
  assert.deepEqual(JSON.parse(toPromptOutput(prompt, 'a lesson\n')), { hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: 'a lesson\n' } });
  assert.equal(toPromptOutput(prompt, '{"systemMessage":"x"}'), '{"systemMessage":"x"}');
  assert.equal(toPromptOutput(prompt, ''), '');
  assert.equal(toPromptOutput('{"hook_event_name":"UserPromptSubmit"}', 'a lesson'), 'a lesson');
});

for (const [host, build] of [['Gemini CLI', gemini], ['Antigravity', antigravity]]) {
  test(`${host}: deny override hints ask the person to run it in their own terminal with no Claude Code wording`, () => {
    for (const command of [
      'git push --force origin main',
      'npx thumbgate unblock force-push --reason test',
      'npm uninstall -g thumbgate',
    ]) {
      const denied = JSON.parse(cli('gate-check', build(command)));
      assert.equal(denied.decision, 'deny', `${host} must still deny: ${command}`);
      assert.doesNotMatch(denied.reason, /Claude Code/i, `${host} deny must not mention Claude Code: ${denied.reason}`);
      assert.doesNotMatch(denied.reason, /type ! before/i, `${host} deny must not mention ! prefix: ${denied.reason}`);
      assert.match(denied.reason, /in their own terminal/i, `${host} deny must direct the person to their own terminal`);
      const holdLine = denied.reason.split('\n').find((line) => line.startsWith('thumbgate-hold: '));
      if (holdLine) {
        const hold = JSON.parse(holdLine.slice('thumbgate-hold: '.length));
        assert.doesNotMatch(hold.safeNextStep, /Claude Code|type ! before/i);
        assert.doesNotMatch(hold.humanApprove || '', /Claude Code|type ! before/i);
      }
    }
  });
}

test('Claude Code deny text keeps the original Claude Code ! override hint unchanged', () => {
  const out = JSON.parse(cli('gate-check', { ...gemini('git push --force origin main'), hook_event_name: 'PreToolUse', tool_name: 'Bash' }));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /in Claude Code they type ! before the command/);
  const sample = 'ask the person to run it themselves in their own terminal (in Claude Code they type ! before the command)';
  assert.equal(adaptOverrideHintForHost(sample, null), sample);
});

// Replacing the Gemini CLI hooks that releases up to 1.104.0 wrote under names Gemini never runs.
{
  const ROOT = path.join(__dirname, '..');
  // What 1.104.0 wrote to ~/.gemini/settings.json, with one hook and one setting of the person's own beside it.
  const OLD = (sub) => `[ -x "$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate" ] && exec "$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate" "${sub}" || exec npm "exec" "--yes" "--package" "thumbgate@1.104.0" "--" "thumbgate" "${sub}"`;
  const oldSettings = () => ({
    theme: 'Dracula',
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: OLD('gate-check') }, { type: 'command', command: 'my-own-hook.sh' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: OLD('hook-auto-capture') }] }],
    },
  });

  function sandbox(settings) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-google-heal-'));
    const file = path.join(home, '.gemini', 'settings.json');
    if (settings !== undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
    }
    const run = (args, env = {}) => cp.spawnSync(process.execPath, args, {
      cwd: home, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', THUMBGATE_NO_AUTO_UPDATE: '1', ...env },
    });
    return { home, file, run, read: () => fs.readFileSync(file, 'utf8') };
  }

  function assertRepaired(box) {
    const s = JSON.parse(box.read());
    assert.match(s.hooks.BeforeTool[0].hooks[0].command, /gate-check/);
    assert.match(s.hooks.BeforeAgent[0].hooks[0].command, /hook-auto-capture/);
    assert.equal(s.theme, 'Dracula');
    assert.deepEqual(s.hooks.PreToolUse, [{ matcher: '.*', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }]);
    assert.equal(s.hooks.UserPromptSubmit, undefined);
  }

  // An installed copy has no .git folder beside it, unlike the checkout these tests run in.
  function installedCli(home) {
    const root = path.join(home, 'installed', 'thumbgate');
    fs.mkdirSync(root, { recursive: true });
    for (const name of ['bin', 'scripts', 'config', 'src', 'adapters', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(root, 'node_modules'), 'junction');
    return path.join(root, 'bin', 'cli.js');
  }

  for (const command of ['finish-update', 'version']) {
    test(`${command} replaces the Gemini hooks an older init wrote, once, and keeps the person's own`, () => {
      const box = sandbox(oldSettings());
      const CLI = installedCli(box.home);
      const first = box.run([CLI, command]);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stderr, /Updated the Gemini CLI hooks/);
      assert.doesNotMatch(first.stdout, /Gemini/, 'stdout stays clean for scripts and JSON-RPC');
      assertRepaired(box);
      const after = box.read();
      assert.doesNotMatch(box.run([CLI, command]).stderr, /Gemini/);
      assert.equal(box.read(), after);
    });
  }

  test('it never adds Gemini hooks for someone who had none, and never touches a file it cannot read', () => {
    for (const settings of [undefined, { theme: 'x' }, '{ // comment\n "hooks": {"PreToolUse": []} }',
      { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'other-tool gate-check' }] }] } }]) {
      const box = sandbox(settings);
      const before = settings === undefined ? null : box.read();
      assert.equal(box.run([CLI, 'finish-update']).status, 0);
      if (before === null) assert.equal(fs.existsSync(box.file), false);
      else assert.equal(box.read(), before);
    }
  });

  test("another tool's gate-check hook survives the repair, under both event names", () => {
    const theirs = { matcher: '.*', hooks: [{ type: 'command', command: '/opt/company/gate-check --audit' }] };
    const settings = oldSettings();
    settings.hooks.PreToolUse.push(theirs);
    settings.hooks.BeforeTool = [theirs];
    const box = sandbox(settings);
    box.run([CLI, 'finish-update']);
    const { hooks } = JSON.parse(box.read());
    assert.deepEqual(hooks.BeforeTool[0], theirs);
    assert.match(hooks.BeforeTool[1].hooks[0].command, /gate-check/);
    assert.deepEqual(hooks.PreToolUse.at(-1), theirs);
  });

  test("a checkout's own hooks are found in a folder of any name, another tool's bin/cli.js is not", () => {
    const box = sandbox();
    const checkout = (dir, name) => {
      fs.mkdirSync(path.join(box.home, dir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(box.home, dir, 'package.json'), JSON.stringify({ name }));
      return { type: 'command', command: `node ${path.join(box.home, dir, 'bin', 'cli.js')} gate-check` };
    };
    const ours = checkout('project', 'thumbgate');
    const theirs = checkout('company', 'company-gate');
    const capture = { type: 'command', command: theirs.command.replace('gate-check', 'hook-auto-capture') };
    fs.mkdirSync(path.dirname(box.file), { recursive: true });
    fs.writeFileSync(box.file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [ours, theirs] }], UserPromptSubmit: [{ hooks: [capture] }], BeforeTool: [{ hooks: [theirs] }] } }));
    assert.match(box.run([CLI, 'finish-update']).stderr, /Updated the Gemini CLI hooks/);
    const { hooks } = JSON.parse(box.read());
    assert.deepEqual(hooks.PreToolUse, [{ hooks: [theirs] }]);
    assert.deepEqual(hooks.BeforeTool[0], { hooks: [theirs] });
    assert.equal(hooks.BeforeTool.length, 2);
    assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [capture] }]);

    fs.writeFileSync(box.file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [capture] }] } }));
    assert.equal(box.run([CLI, 'finish-update']).stderr, '', 'their hooks alone start no repair');
  });

  test('"thumbgate" inside a path does not make a command ThumbGate\'s, running the program or package does', () => {
    const { isThumbgateCommand } = require('../scripts/auto-wire-hooks');
    for (const command of ['/home/u/thumbgate-project/company gate-check', '/home/u/thumbgate/company gate-check', 'my-thumbgate gate-check']) {
      assert.equal(isThumbgateCommand(command), false, command);
    }
    for (const command of [OLD('gate-check'), 'thumbgate gate-check', 'THUMBGATE_STRICT=1 thumbgate gate-check', 'npx -y thumbgate@latest gate-check',
      '"/home/u/.thumbgate/bin/thumbgate-hook" gate-check', 'node "/gone/ThumbGate/bin/cli.js" gate-check', 'node /x/node_modules/thumbgate/bin/cli.js gate-check',
      '"C:\\\\npm\\\\thumbgate.cmd" gate-check', 'bash /x/scripts/generate-pretool-hook.sh']) {
      assert.equal(isThumbgateCommand(command), true, command);
    }
  });

  test('a mention of thumbgate in another tool\'s arguments does not make it ThumbGate\'s', () => {
    const { isThumbgateCommand } = require('../scripts/auto-wire-hooks');
    for (const command of ['node /opt/company/bin/cli.js gate-check --profile=thumbgate', 'company-guard gate-check --project /home/me/thumbgate',
      'company-guard gate-check thumbgate', '/opt/company/guard gate-check --config "/home/me/my repos/thumbgate"', 'npx company-guard gate-check thumbgate',
      'npx company-guard --package thumbgate gate-check', 'npx @other/thumbgate gate-check', 'echo thumbgate gate-check', 'company-guard gate-check && echo thumbgate',
      'bash /opt/company/guard.sh gate-check /x/generate-pretool-hook.sh']) {
      assert.equal(isThumbgateCommand(command), false, command);
    }
    for (const version of ['1.104.0', 'latest']) {
      assert.equal(isThumbgateCommand(require('../scripts/published-cli').publishedCliShellCommand(version, ['gate-check'])), true, version);
    }
    for (const command of ['npx --yes --package thumbgate@1.104.0 thumbgate gate-check', 'npx --package=https://thumbgate.ai/t.tgz thumbgate gate-check',
      'THUMBGATE_NOTE="two words" thumbgate gate-check', 'bash -c "thumbgate gate-check"', 'timeout 10 thumbgate gate-check', 'cd /tmp && thumbgate gate-check',
      '"/home/u/a folder/.thumbgate/bin/thumbgate-hook" gate-check 2>&1', '/x/scripts/generate-pretool-hook.sh']) {
      assert.equal(isThumbgateCommand(command), true, command);
    }
  });

  test('ownership reads node preload options and combined shell flags, and judges the part that runs the gate', () => {
    const { isThumbgateCommand } = require('../scripts/auto-wire-hooks');
    const gate = /\bgate-check\b/;
    for (const command of ['node -r dotenv/config /x/thumbgate/bin/cli.js gate-check', 'node --import tsx /x/thumbgate/bin/cli.js gate-check',
      "bash -lc 'thumbgate gate-check'", "bash -euo pipefail -c 'thumbgate gate-check'", 'cd /tmp && thumbgate gate-check', OLD('gate-check'),
      require('../scripts/published-cli').publishedCliShellCommand('1.104.0', ['gate-check']), 'bash - /x/scripts/generate-pretool-hook.sh gate-check']) {
      assert.equal(isThumbgateCommand(command, gate), true, command);
    }
    for (const command of ['node --require /x/thumbgate/bin/cli.js /other/bin/cli.js gate-check', 'thumbgate version >/dev/null; company-guard gate-check',
      "bash -lc 'thumbgate version; company-guard gate-check'",
      "bash /opt/company/guard.sh -lc 'thumbgate gate-check'", "sh -e /opt/company/guard.sh -c 'thumbgate gate-check'"]) {
      assert.equal(isThumbgateCommand(command, gate), false, command);
    }
  });

  test('a repair that cannot save Gemini\'s settings says so', () => {
    const box = sandbox(oldSettings());
    const { repairGeminiHooks } = require('../scripts/google-agent-hooks');
    const autoWire = require('../scripts/auto-wire-hooks');
    const wire = autoWire.wireGeminiHooks;
    const log = console.error;
    const lines = [];
    autoWire.wireGeminiHooks = () => { throw new Error('EACCES: settings.json'); };
    console.error = (line) => lines.push(line);
    try {
      assert.equal(repairGeminiHooks({ env: {}, homeDir: box.home }).reason, 'repair-failed');
    } finally {
      autoWire.wireGeminiHooks = wire;
      console.error = log;
    }
    assert.match(lines.join('\n'), /Gemini CLI hooks were not updated: EACCES/);
  });

  test('another tool\'s gate-check under BeforeTool does not stop the repair from adding ThumbGate\'s', () => {
    const theirs = { matcher: '.*', hooks: [{ type: 'command', command: 'node /opt/company/bin/cli.js gate-check --profile=thumbgate' }] };
    const settings = oldSettings();
    settings.hooks.BeforeTool = [theirs];
    const box = sandbox(settings);
    const result = box.run([CLI, 'finish-update']);
    const { hooks } = JSON.parse(box.read());
    assert.deepEqual(hooks.BeforeTool[0], theirs);
    assert.equal(hooks.BeforeTool.length, 2);
    assert.match(result.stderr, /Updated the Gemini CLI hooks/);
  });

  test('the repair moves only the hooks the person still has', () => {
    const settings = oldSettings();
    delete settings.hooks.PreToolUse; // they removed the gate and kept the prompt hook
    const box = sandbox(settings);
    const result = box.run([CLI, 'finish-update']);
    const { hooks } = JSON.parse(box.read());
    assert.deepEqual(Object.keys(hooks), ['BeforeAgent']);
    assert.doesNotMatch(result.stderr, /Updated the Gemini CLI hooks/, 'no gate was added, so no claim of one');
    assert.match(result.stderr, /no ThumbGate gate/);
  });

  test('`version` run in a source clone does not point the hooks into that clone', () => {
    const box = sandbox(oldSettings());
    const before = box.read();
    const cli = installedCli(box.home);
    fs.mkdirSync(path.join(path.dirname(cli), '..', '.git'));
    assert.equal(box.run([cli, 'version']).status, 0);
    assert.equal(box.read(), before);
  });

  test('the repair keeps a working hook as the person set it up', () => {
    const strict = [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'THUMBGATE_THUMBS_DOWN_BLOCKS=1 thumbgate gate-check' }] }];
    const settings = oldSettings();
    settings.hooks.BeforeTool = strict;
    const box = sandbox(settings);
    box.run([CLI, 'finish-update']);
    const { hooks } = JSON.parse(box.read());
    assert.deepEqual(hooks.BeforeTool, strict);
    assert.match(hooks.BeforeAgent[0].hooks[0].command, /hook-auto-capture/);
    assert.equal(hooks.UserPromptSubmit, undefined);
  });

  test('a write that fails leaves the settings whole; one that works keeps a symlink and the file mode', { skip: process.platform === 'win32' }, () => {
    const box = sandbox(oldSettings());
    const real = path.join(box.home, 'dotfiles.json');
    fs.renameSync(box.file, real);
    fs.chmodSync(real, 0o600);
    fs.symlinkSync(real, box.file);
    const before = box.read();
    const heal = JSON.stringify(path.join(ROOT, 'scripts', 'google-agent-hooks.js'));
    const full = `const fs = require('fs'); const write = fs.writeFileSync;
      const chmod = fs.chmodSync; fs.chmodSync = (file, mode) => { if (String(file).startsWith(${JSON.stringify(real)})) console.log('before chmod', (fs.statSync(file).mode & 0o777).toString(8)); return chmod(file, mode); };
      if (process.env.WATCH_MODE) { process.umask(0o022); require(${heal}).repairGeminiHooks(); process.exit(); }
      fs.writeFileSync = (file, data, ...rest) => { if (!String(file).startsWith(${JSON.stringify(real)}) && file !== ${JSON.stringify(box.file)}) return write(file, data, ...rest); write(file, String(data).slice(0, 5)); throw new Error('ENOSPC'); };
      console.log(require(${heal}).repairGeminiHooks().reason);`;
    assert.match(box.run(['-e', full]).stdout, /repair-failed/);
    assert.equal(box.read(), before);
    assert.deepEqual(fs.readdirSync(box.home).filter((name) => name.endsWith('.tmp')), []);

    assert.match(box.run(['-e', full], { WATCH_MODE: '1' }).stdout, /before chmod 600/, 'the copy is never readable by others');
    assertRepaired(box);
    assert.ok(fs.lstatSync(box.file).isSymbolicLink());
    assert.equal(fs.statSync(real).mode & 0o777, 0o600);
  });

  test('settings with comments are left alone, and the person is told', () => {
    const box = sandbox(`// see https://example.com/x\n${JSON.stringify(oldSettings())} /* end */`);
    const before = box.read();
    const r = box.run([CLI, 'finish-update']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not plain JSON, so it was left alone/);
    assert.equal(box.read(), before);
  });

  test('an update says so when the new version could not bring the hooks up to date', () => {
    const box = sandbox();
    const cli = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'bin', 'cli.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    const update = JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'));
    for (const [code, expected] of [[1, /its hooks were not\. Run {2}thumbgate init/], [0, /^$/]]) {
      fs.writeFileSync(cli, `switch (process.argv[2]) { case 'finish-update': process.exit(${code}); }`);
      assert.match(box.run(['-e', `require(${update}).finishWithInstalledVersion({ method: 'runtime', env: process.env })`]).stderr, expected);
    }
  });

  test("the package's install step replaces the old hooks on a global install only", () => {
    const box = sandbox(oldSettings());
    const postinstall = path.join(path.dirname(installedCli(box.home)), 'postinstall.js');
    const before = box.read();
    assert.equal(box.run([postinstall], { npm_config_global: '', CI: '' }).status, 0);
    assert.equal(box.read(), before, 'a local install changes nothing');
    assert.equal(box.run([postinstall], { npm_config_global: 'true', CI: '1' }).status, 0);
    assertRepaired(box);
  });

  test('finish-update creates the runtime for hooks the install step already replaced', () => {
    const gate = { matcher: '.*', hooks: [{ type: 'command', command: '"$HOME/.thumbgate/bin/thumbgate-hook" gate-check' }] };
    for (const [settings, calls] of [[{ hooks: { BeforeTool: [gate] } }, 1], [{ theme: 'x' }, 0]]) {
      const box = sandbox(settings);
      const script = `const au = require(${JSON.stringify(path.join(ROOT, 'scripts', 'runtime-auto-update.js'))});
        au.refreshRuntime = () => { console.log('refreshed'); return { ok: true }; };
        process.exit(require(${JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'))}).finishUpdate(['--tarball=/x/tg.tgz']));`;
      const r = box.run(['-e', script]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.split('\n').filter((line) => line === 'refreshed').length, calls, JSON.stringify(settings));
    }
  });

  test('thumbgate update hands the tarball it verified to the new version', () => {
    const box = sandbox();
    const cli = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'bin', 'cli.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "switch (process.argv[2]) { case 'finish-update': console.log(process.argv.slice(3).join(' ')); }");
    const update = JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'));
    const r = box.run(['-e', `require(${update}).finishWithInstalledVersion({ method: 'runtime', env: process.env, file: '/x/tg.tgz' })`]);
    assert.equal(r.stdout.trim(), '--tarball=/x/tg.tgz');
  });

  test('a settings link whose file does not exist yet stays a link', () => {
    const box = sandbox();
    fs.mkdirSync(path.dirname(box.file), { recursive: true });
    fs.symlinkSync(path.join('..', 'dotfiles', 'gemini.json'), box.file);
    const wire = `require(${JSON.stringify(path.join(ROOT, 'scripts', 'auto-wire-hooks.js'))}).wireGeminiHooks({ settingsPath: ${JSON.stringify(box.file)} })`;
    assert.equal(box.run(['-e', wire]).status, 0);
    assert.ok(fs.lstatSync(box.file).isSymbolicLink());
    assert.match(fs.readFileSync(path.join(box.home, 'dotfiles', 'gemini.json'), 'utf8'), /gate-check/);
  });

  test('an old cached runtime is not reported for a hook that runs a CLI of its own', () => {
    for (const [command, warned] of [['"$HOME/.thumbgate/bin/thumbgate-hook" gate-check', true], ['node /work/ThumbGate/bin/cli.js gate-check', false]]) {
      const box = sandbox({ hooks: { BeforeTool: [{ hooks: [{ type: 'command', command }] }] } });
      const pkg = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json');
      fs.mkdirSync(path.dirname(pkg), { recursive: true });
      fs.writeFileSync(pkg, JSON.stringify({ name: 'thumbgate', version: '1.104.0' }));
      const script = `console.log(require(${JSON.stringify(path.join(ROOT, 'scripts', 'google-agent-hooks.js'))}).geminiRuntimeWarning(process.env.HOME))`;
      assert.equal(/NOT protected/.test(box.run(['-e', script]).stdout), warned, command);
    }
  });

  test('the opt-out leaves the old hooks alone', () => {
    const box = sandbox(oldSettings());
    const before = box.read();
    box.run([CLI, 'finish-update'], { THUMBGATE_DISABLE_GOOGLE_SELF_HEAL: '1' });
    assert.equal(box.read(), before);
  });

  test('finish-update brings an older hook runtime to the installed version from the tarball it is given', () => {
    const box = sandbox();
    const pkg = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json');
    fs.mkdirSync(path.dirname(pkg), { recursive: true });
    fs.writeFileSync(pkg, JSON.stringify({ name: 'thumbgate', version: '1.0.0' }));
    const script = `const au = require(${JSON.stringify(path.join(ROOT, 'scripts', 'runtime-auto-update.js'))});
      au.refreshRuntime = (dir, version, o) => { console.log(JSON.stringify({ dir, version, downgrade: o.allowDowngrade })); return { ok: true }; };
      process.exit(require(${JSON.stringify(path.join(ROOT, 'scripts', 'update-command.js'))}).finishUpdate(['--tarball=/x/tg.tgz']));`;
    const r = box.run(['-e', script]);
    assert.equal(r.status, 0, r.stderr);
    const call = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(call.version, require('../package.json').version);
    assert.equal(call.dir, path.join(box.home, '.thumbgate', 'runtime'));

    // No runtime yet: it is installed when there are hooks to repair, so the first session works offline, and not otherwise.
    for (const [settings, calls] of [[oldSettings(), 1], [undefined, 0]]) {
      assert.equal((sandbox(settings).run(['-e', script]).stdout.match(/"version"/g) || []).length, calls);
    }
  });

  test('a hook runtime too old to block in Gemini CLI is never reported as protection', () => {
    const box = sandbox(oldSettings());
    const runtime = path.join(box.home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.104.0' }));
    // As installed: a source checkout's hooks run the checkout itself, not the cached runtime, so it rightly says nothing.
    assert.match(box.run([installedCli(box.home), 'finish-update']).stderr, /Gemini CLI is NOT protected yet/);
    const doctor = () => {
      const { generateAgentReadinessReport } = require('../scripts/agent-readiness');
      return generateAgentReadinessReport({ projectRoot: box.home, homeDir: box.home, plugin: {} }).warnings.join('\n');
    };
    assert.match(doctor(), /Gemini CLI is NOT protected yet/);
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.104.1' }));
    assert.doesNotMatch(doctor(), /NOT protected/);
  });
}
