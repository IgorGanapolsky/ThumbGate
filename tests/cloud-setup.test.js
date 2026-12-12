'use strict';
// Cursor's review (1 Dec 2026): ThumbGate only ran on the Mac; cloud agents loaded none of its hooks and a
// thumbs-down typed in a cloud chat never reached it. `thumbgate cloud-setup` wires the gates into cloud
// sessions. These tests pin: the hooks land and block a catastrophic command, a second run changes nothing,
// a typed thumbs-down is captured in the cloud session, and forwarding only happens from the cloud with a key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const cloud = require('../scripts/cloud-setup');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cloud-'));
  const home = path.join(dir, 'home');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: proj });
  return { dir, home, proj };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // PWD, INIT_CWD and the project-dir variables point at this checkout when the suite runs under npm. Left in, the
  // child resolves its feedback store to the repo's .thumbgate and the thumbs-down below leaks into every later test.
  for (const key of ['THUMBGATE_API_KEY', 'THUMBGATE_API_BASE_URL', 'THUMBGATE_API_URL', 'THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_STRICT_ENFORCEMENT',
    'PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

test('cloud-setup wires user-level Claude Code hooks and is idempotent', () => {
  const { home, proj } = sandbox();
  const first = cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  assert.equal(first.claude.changed, true);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const commands = (event) => (settings.hooks[event] || []).flatMap((e) => e.hooks.map((h) => h.command)).join('\n');
  assert.match(commands('PreToolUse'), /gate-check/);
  assert.match(commands('UserPromptSubmit'), /hook-auto-capture/);
  assert.match(commands('SessionStart'), /session-start/);
  const second = cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  assert.equal(second.claude.changed, false);
  const again = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(again.hooks.PreToolUse.length, settings.hooks.PreToolUse.length);
});

test('cloud-setup keeps hooks it did not write', () => {
  const { home, proj } = sandbox();
  const file = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: `node ${path.join(ROOT, 'scripts', 'pr-discipline-gates.js')} pre` }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [mine] }, env: { KEEP: '1' } }));
  cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(settings.hooks.PreToolUse.some((e) => JSON.stringify(e).includes('pr-discipline-gates')));
  assert.equal(settings.env.KEEP, '1');
});

test('the wired PreToolUse command blocks a catastrophic command and lets ordinary work through', () => {
  const { home, proj } = sandbox();
  cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const gate = settings.hooks.PreToolUse.flatMap((e) => e.hooks).find((h) => /gate-check/.test(h.command)).command;
  const run = (command) => JSON.parse(execFileSync('sh', ['-c', gate], {
    cwd: proj,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse', cwd: proj }),
    env: cleanEnv({ HOME: home, CLAUDE_CODE_REMOTE: 'true' }),
    encoding: 'utf8',
  }) || '{}');
  const denied = run('rm -rf ~/tg-cloud-proof-does-not-exist');
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /rm-rf-home-or-root/);
  const ok = run('ls -la');
  assert.notEqual(ok.hookSpecificOutput && ok.hookSpecificOutput.permissionDecision, 'deny');
});

test('a thumbs-down typed in a cloud chat is captured there', () => {
  const { home, proj } = sandbox();
  const out = execFileSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: proj,
    input: JSON.stringify({ session_id: 'cloud-1', prompt: 'thumbs down: you skipped the health check before saying deployed', cwd: proj }),
    env: cleanEnv({ HOME: home, CLAUDE_CODE_REMOTE: 'true' }),
    encoding: 'utf8',
  });
  assert.match(out, /Feedback ID: fb_/);
});

test('--cursor writes committed project hooks with a pinned npx runner outside this repo', () => {
  const { proj } = sandbox();
  const result = cloud.wireCursorProjectHooks({ projectDir: proj, version: '9.9.9' });
  assert.equal(result.changed, true);
  const doc = JSON.parse(fs.readFileSync(path.join(proj, '.cursor', 'hooks.json'), 'utf8'));
  assert.equal(doc.version, 1);
  assert.equal(doc.hooks.beforeShellExecution[0].command, 'npx --yes thumbgate@9.9.9 cursor-gate');
  assert.equal(doc.hooks.beforeShellExecution[0].failClosed, true);
  assert.match(doc.hooks.beforeSubmitPrompt[0].command, /cursor-prompt$/);
  assert.equal(cloud.wireCursorProjectHooks({ projectDir: proj, version: '9.9.9' }).changed, false);
});

test('--cursor also gives Cursor cloud agents the ThumbGate MCP server, and keeps an existing entry', () => {
  const { proj } = sandbox();
  const first = cloud.wireCursorProjectMcp({ projectDir: proj, version: '9.9.9' });
  assert.equal(first.changed, true);
  const doc = JSON.parse(fs.readFileSync(path.join(proj, '.cursor', 'mcp.json'), 'utf8'));
  assert.deepEqual(doc.mcpServers.thumbgate, { command: 'npx', args: ['--yes', 'thumbgate@9.9.9', 'serve'] });
  assert.equal(cloud.wireCursorProjectMcp({ projectDir: proj, version: '1.0.0' }).changed, false);
  const repo = JSON.parse(fs.readFileSync(path.join(ROOT, '.cursor', 'mcp.json'), 'utf8'));
  assert.deepEqual(repo.mcpServers.thumbgate, { command: 'node', args: ['bin/cli.js', 'serve'] });
});

test('this repo ships .cursor/hooks.json so Cursor cloud agents run the gate', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, '.cursor', 'hooks.json'), 'utf8'));
  assert.equal(doc.hooks.beforeShellExecution[0].command, 'node bin/cli.js cursor-gate');
  assert.equal(cloud.cursorRunner(ROOT), 'node bin/cli.js');
});

test('feedback is forwarded only from a cloud session with a key', () => {
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ args, env: opts.env }); return { unref() {} }; };
  const payload = { signal: 'down', context: 'wrong deploy', whatWentWrong: 'wrong deploy' };
  assert.equal(cloud.forwardCloudFeedback(payload, { env: { THUMBGATE_API_KEY: 'k' }, spawn }).reason, 'not_cloud');
  assert.equal(cloud.forwardCloudFeedback(payload, { env: { CLAUDE_CODE_REMOTE: 'true' }, spawn }).reason, 'no_key');
  assert.equal(cloud.forwardCloudFeedback(payload, { env: { CLAUDE_CODE_REMOTE: 'true', THUMBGATE_API_KEY: 'k', THUMBGATE_FORWARD_FEEDBACK: '0' }, spawn }).reason, 'disabled');
  const sent = cloud.forwardCloudFeedback(payload, { env: { CLAUDE_CODE_REMOTE: 'true', THUMBGATE_API_KEY: 'k' }, spawn });
  assert.equal(sent.forwarded, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('--feedback=down'));
  assert.ok(calls[0].args.some((a) => a.startsWith('--tags=cloud-origin')));
  assert.equal(calls[0].env.THUMBGATE_API_BASE_URL, 'https://thumbgate.ai');
});

test('a settings file that is not valid JSON is left untouched', () => {
  const { home, proj } = sandbox();
  const file = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ "model": "x", }');
  const report = cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  assert.match(report.claude.error, /Could not parse/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "model": "x", }');
});

test('a custom --runner stays idempotent', () => {
  const { proj } = sandbox();
  cloud.wireCursorProjectHooks({ projectDir: proj, runner: 'node /opt/gate-wrapper.js' });
  assert.equal(cloud.wireCursorProjectHooks({ projectDir: proj, runner: 'node /opt/gate-wrapper.js' }).changed, false);
  const doc = JSON.parse(fs.readFileSync(path.join(proj, '.cursor', 'hooks.json'), 'utf8'));
  for (const list of Object.values(doc.hooks)) assert.equal(list.length, new Set(list.map((e) => e.command)).size);
  assert.equal(doc.hooks.preToolUse[0].command, 'node /opt/gate-wrapper.js cursor-pretool');
});

test('the setup report says forwarding is off when it would not run', () => {
  const { home, proj } = sandbox();
  const keyed = (extra) => ({ THUMBGATE_API_KEY: 'fixture-not-a-key', ...extra });
  const off = cloud.setupCloud({ home, projectDir: proj, rules: false, claude: false, env: keyed({ CLAUDE_CODE_REMOTE: 'true', THUMBGATE_FORWARD_FEEDBACK: '0' }) });
  assert.equal(off.feedbackForwarding, false);
  const laptop = cloud.setupCloud({ home, projectDir: proj, rules: false, claude: false, env: keyed({}) });
  assert.equal(laptop.feedbackForwardingBlocker, 'not_cloud');
  const on = cloud.setupCloud({ home, projectDir: proj, rules: false, claude: false, env: keyed({ CLAUDE_CODE_REMOTE: 'true' }) });
  assert.equal(on.feedbackForwarding, true);
});

test('Cursor preToolUse gates hosted MCP calls and leaves other tools to their own hooks', async () => {
  const { runCursorPreToolGate, runCursorMcpGate } = require('../scripts/cursor-shell-gate');
  const shell = await runCursorPreToolGate(JSON.stringify({ tool_name: 'Shell', tool_input: { command: 'ls' } }));
  assert.deepEqual(shell, { permission: 'allow', decision: 'allow' });
  const { proj } = sandbox();
  // A hosted MCP call gets exactly the verdict beforeMCPExecution would give it.
  const input = { text: 'status update' };
  const viaPreTool = await runCursorPreToolGate(JSON.stringify({ tool_name: 'MCP:get_status', tool_input: input, workspace_roots: [proj] }));
  const viaMcp = await runCursorMcpGate(JSON.stringify({ tool_name: 'get_status', mcp_server_name: 'cursor_hosted', tool_input: input, workspace_roots: [proj] }));
  assert.equal(viaPreTool.permission, viaMcp.permission);
  assert.equal(viaPreTool.decision, viaMcp.permission === 'deny' ? 'deny' : 'allow');
});

test('Cursor preToolUse hard-denies a catastrophic Shell call, like Claude Code PreToolUse', async () => {
  const { runCursorPreToolGate } = require('../scripts/cursor-shell-gate');
  const { proj } = sandbox();
  const denied = await runCursorPreToolGate(JSON.stringify({ tool_name: 'Shell', tool_input: { command: 'rm -rf ~/tg-cloud-proof-does-not-exist' }, workspace_roots: [proj] }));
  assert.equal(denied.permission, 'deny');
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /rm-rf-home-or-root/);
  // --shell-only (the desktop install) leaves MCP calls to beforeMCPExecution.
  const mcp = await runCursorPreToolGate(JSON.stringify({ tool_name: 'MCP:get_status', tool_input: {} }), { shellOnly: true });
  assert.deepEqual(mcp, { permission: 'allow', decision: 'allow' });
});

test('the desktop Cursor install and self-heal add the preToolUse deny hook', () => {
  const { CURSOR_LOOP_HOOKS } = require('../scripts/auto-wire-hooks');
  const spec = CURSOR_LOOP_HOOKS.find((s) => s.lifecycle === 'preToolUse');
  assert.equal(spec.subcommand, 'cursor-pretool');
  assert.match(spec.args, /--shell-only/);
  const { repairCursorHooks } = require('../scripts/cursor-self-heal');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cursor-heal-'));
  fs.mkdirSync(path.join(home, '.cursor'));
  fs.writeFileSync(path.join(home, '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { beforeShellExecution: [{ command: 'thumbgate cursor-gate', failClosed: true }] } }));
  const healed = repairCursorHooks({ homeDir: home, env: {} });
  assert.equal(healed.changed, true);
  const doc = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'hooks.json'), 'utf8'));
  assert.match(doc.hooks.preToolUse[0].command, /cursor-pretool --shell-only$/);
  assert.equal(repairCursorHooks({ homeDir: home, env: {} }).changed, false);
});

test('remote capture retries only network errors, 429 and 5xx', () => {
  const { isRetryable } = require('../scripts/remote-feedback-capture');
  assert.equal(isRetryable({ error: 'remote_capture_network_error' }), true);
  assert.equal(isRetryable({ error: 'remote_capture_http_error', status: 503 }), true);
  assert.equal(isRetryable({ error: 'remote_capture_http_error', status: 429 }), true);
  assert.equal(isRetryable({ error: 'remote_capture_http_error', status: 401 }), false);
});

test('ending a project-thread turn without a reply is not a chat post', () => {
  const { classifyTool } = require('../scripts/send-gate');
  assert.equal(classifyTool('mcp__hearthbot__no_reply_needed'), null);
  assert.equal(classifyTool('mcp__hearthbot__post_message'), 'post');
  assert.equal(classifyTool('mcp__hearthbot__edit_message'), 'edit');
});

test('cloud-setup installs the repo git hooks in a ThumbGate checkout, and leaves other projects and dry runs alone', () => {
  const { home, proj } = sandbox();
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'thumbgate' }));
  fs.mkdirSync(path.join(proj, 'bin'));
  fs.writeFileSync(path.join(proj, 'bin', 'cli.js'), '');
  fs.mkdirSync(path.join(proj, '.githooks'));
  for (const h of ['pre-commit', 'pre-push']) fs.writeFileSync(path.join(proj, '.githooks', h), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const configured = () => execFileSync('git', ['config', '--local', '--list'], { cwd: proj, encoding: 'utf8' });

  assert.equal(cloud.setupCloud({ home, projectDir: proj, rules: false, dryRun: true, env: cleanEnv() }).gitHooks, null);
  assert.doesNotMatch(configured(), /\.githooks|pre-commit/);

  const first = cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() });
  assert.equal(first.gitHooks.changed, true);
  assert.match(configured(), /core\.hookspath=\.githooks|pre-push/);
  assert.equal(cloud.setupCloud({ home, projectDir: proj, rules: false, env: cleanEnv() }).gitHooks.changed, false, 'a second run changes nothing');
  assert.match(cloud.formatReport(first), /Git hooks \(pre-commit, pre-push\): installed/);

  const other = sandbox();
  assert.equal(cloud.setupCloud({ home: other.home, projectDir: other.proj, rules: false, env: cleanEnv() }).gitHooks, null, 'not a ThumbGate checkout');
});

test('in the ThumbGate repo, cloud-setup also wires the reply gate once, and leaves other projects alone', () => {
  const { home, proj } = sandbox();
  assert.equal(cloud.wireReplyDiscipline({ home, projectDir: proj }), null, 'not a ThumbGate checkout');
  const first = cloud.wireReplyDiscipline({ home, projectDir: ROOT, dryRun: false });
  assert.equal(first.changed, true);
  assert.deepEqual(first.added.map((a) => a.lifecycle), ['Stop', 'PreToolUse']);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.match(settings.hooks.Stop[0].hooks[0].command, /^node ".*reply-discipline-gates\.js" stop --only-under=".+"$/);
  assert.equal(cloud.wireReplyDiscipline({ home, projectDir: ROOT }).changed, false, 'second run changes nothing');
  // The wired Stop command blocks a reply that hands the person work.
  const transcript = path.join(home, 't.jsonl');
  const reply = { type: 'assistant', message: { content: [{ type: 'text', text: 'Done. These items still need you: reconnect the connector.' }] } };
  fs.writeFileSync(transcript, `${JSON.stringify(reply)}\n`);
  const cmd = settings.hooks.Stop[0].hooks[0].command;
  const run = (cwd) => JSON.parse(execFileSync('bash', ['-c', cmd], { input: JSON.stringify({ transcript_path: transcript, cwd }), encoding: 'utf8', env: cleanEnv() }));
  assert.equal(run(ROOT).decision, 'block', 'inside the ThumbGate checkout');
  assert.equal(run(path.join(ROOT, 'scripts')).decision, 'block', 'in a subfolder of the checkout');
  assert.equal(run(proj).decision, undefined, 'another project keeps its own behaviour');
  assert.equal(run(`${ROOT}-other`).decision, undefined, 'a sibling folder with the same prefix is not inside');
});
