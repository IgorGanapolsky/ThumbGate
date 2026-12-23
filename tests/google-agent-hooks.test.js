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
