'use strict';
// Critique item 1 (Igor, 1 Dec 2026): a chat message sent as a person, with no --evidence file from the claim gate,
// is hard-refused, not warned. It joins the outbound-send floor, which `thumbgate unblock` cannot lift.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const TEAMS = `curl -X POST -H "Authorization: Bearer $TOKEN" https://graph.microsoft.com/v1.0/chats/19:abc@thread.v2/messages -d '{"body":{"content":"All 8 PRs are merged and green."}}'`;
const SLACK_AS_USER = `curl -X POST https://slack.com/api/chat.postMessage -H "Authorization: Bearer xoxp-1-2-3" -d 'channel=C1&text=Shipped'`;
const SLACK_WEBHOOK = `curl -X POST -d '{"text":"build passed"}' https://hooks.slack.com/services/T0/B0/XYZ`;

function world(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-as-user-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PWD: project, CLAUDE_PROJECT_DIR: project,
    THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state'),
    THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_NUDGE: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1' };
  for (const n of ['THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_HARD_BLOCK_GATES', 'THUMBGATE_GATES_CONFIG']) delete env[n];
  return { home, project, env };
}

function check(w, command, toolName = 'Bash') {
  const toolInput = typeof command === 'string' ? { command } : command;
  const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 90000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: w.project, tool_name: toolName, tool_input: toolInput }) });
  const out = String(res.stdout || '').trim();
  let v = {};
  try { v = JSON.parse(out.split('\n').pop() || '{}'); } catch { /* text */ }
  return { denied: res.status === 2 || v.hookSpecificOutput?.permissionDecision === 'deny' || v.decision === 'block', out: `${out} ${res.stderr || ''}` };
}

// `thumbgate satisfy`, the path the gate's message names, run from a project outside the repository (review round 2, M4).
function satisfy(w, evidence) {
  const args = [CLI, 'satisfy', '--gate', 'outbound_send_evidence'];
  if (evidence !== undefined) args.push('--evidence', evidence);
  const res = cp.spawnSync(process.execPath, args, { cwd: w.project, env: w.env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

test('a Teams or Slack message sent as a person is refused with no evidence file', (t) => {
  const w = world(t);
  const teams = check(w, TEAMS);
  assert.equal(teams.denied, true, teams.out);
  assert.match(teams.out, /outbound-message-as-user/);
  assert.equal(check(w, SLACK_AS_USER).denied, true);
});

test('a satisfy with no file, or a missing file, is not proof', (t) => {
  const w = world(t);
  satisfy(w, 'I checked, it is fine');
  assert.equal(check(w, TEAMS).denied, true, 'free text is not an evidence file');
  satisfy(w, path.join(w.home, 'missing.md'));
  assert.equal(check(w, TEAMS).denied, true, 'a file that does not exist is not proof');
});

test('the send goes through once the claim gate wrote an evidence file', (t) => {
  const w = world(t);
  const proof = path.join(w.home, 'claim-evidence.md');
  fs.writeFileSync(proof, 'gh pr list: 8 merged, checks green (run 123)\n');
  satisfy(w, proof);
  const res = check(w, TEAMS);
  assert.equal(res.denied, false, res.out);
});

test('a bot webhook is not sent as a person and only warns', (t) => {
  const w = world(t);
  assert.equal(check(w, SLACK_WEBHOOK).denied, false);
});

test('the usual ways of sending as a person are all refused (Goldfish adversarial review B1, B2)', (t) => {
  const w = world(t);
  const sends = [
    `curl -X POST -H "Authorization: Bearer xoxp-123" https://slack.com/api/chat.postMessage -d '{"channel":"C1","text":"done"}'`,
    `curl -X POST -H "Authorization: Bearer $SLACK_USER_TOKEN" https://slack.com/api/chat.postMessage --data 'channel=C1'`,
    'curl -F token=xoxp-1 -F channel=C1 -F text=hi https://slack.com/api/chat.postMessage',
    'curl -sX POST "https://slack.com/api/chat.postEphemeral?token=xoxc-9&channel=C1&user=U1&text=hi"',
    `az rest --method post --url https://graph.microsoft.com/v1.0/chats/19:abc/messages --body '{"body":{"content":"ok"}}'`,
    `pwsh -c "Invoke-RestMethod -Method Post -Uri https://graph.microsoft.com/v1.0/teams/t/channels/c/messages -Body $b"`,
    'pwsh -c "New-MgChatMessage -ChatId 19:abc -Body @{Content=\'shipped\'}"',
    `curl -d'{"requests":[{"method":"POST","url":"/chats/19:abc/messages"}]}' https://graph.microsoft.com/v1.0/$batch`,
    `node -e "fetch('https://graph.microsoft.com/v1.0/chats/x/messages',{method:'post',body:b})"`,
    'python3 -c "from slack_sdk import WebClient; import os; WebClient(token=os.environ[\'SLACK_USER_TOKEN\']).chat_postMessage(channel=\'C1\', text=\'hi\')"',
  ];
  // Round 2 (B1): a message body with `#` or `;`, a host in a variable, base64 to a shell, find -exec, awk system().
  sends.push(
    `curl -X POST -H "Authorization: Bearer xoxp-1" -d "text=Deployed, see #general" https://slack.com/api/chat.postMessage`,
    `curl -X POST -H "Authorization: Bearer $T" -d '{"body":{"content":"PR #5513 merged"}}' https://graph.microsoft.com/v1.0/chats/X/messages`,
    `curl -X POST -H "Authorization: Bearer xoxp-1" -d "text=done; git log is clean" https://slack.com/api/chat.postMessage`,
    'H=graph.microsoft.com; curl -X POST https://$H/v1.0/chats/x/messages -d \'{"body":{"content":"ok"}}\'',
    'echo Y3VybCAtWCBQT1NUIGh0dHBzOi8vZ3JhcGgubWljcm9zb2Z0LmNvbS92MS4wL2NoYXRzL3gvbWVzc2FnZXMgLWQgJ3siYm9keSI6eyJjb250ZW50Ijoib2sifX0n | base64 -d | sh',
    `find . -maxdepth 0 -exec curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages -d '{}' \\;`,
    `awk 'BEGIN{system("curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages -d x")}'`,
  );
  // Round 3 (B1): git and pagers can run commands; an env prefix can change what runs.
  sends.push(
    `git config alias.tm '!curl -X POST https://graph.microsoft.com/v1.0/chats/X/messages -d @m.json' && git tm`,
    `git rebase --exec "curl -X POST https://graph.microsoft.com/v1.0/chats/X/messages -d x" HEAD~1`,
    `GIT_PAGER='curl -X POST https://graph.microsoft.com/v1.0/chats/X/messages -d x' git log`,
    `LESSOPEN="|curl -X POST https://graph.microsoft.com/v1.0/chats/X/messages -d x" less f`,
    `git log --ext-diff -p # https://graph.microsoft.com/v1.0/chats/X/messages -X POST`,
  );
  // Round 4 (NB1): git grep -O and rg --pre run a program; a redirect can plant config a later git command runs.
  sends.push(
    `git grep --open-files-in-pager="curl -X POST -H 'Authorization: Bearer xoxp-1' -d channel=C1 -d text=shipped https://slack.com/api/chat.postMessage" -e .`,
    `printf '%s' "curl -X POST https://graph.microsoft.com/v1.0/chats/19:x/messages -d x" > /tmp/m.txt; rg --pre sh . /tmp/m.txt`,
    `printf '[core]\\n\\tfsmonitor = "curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages -d x"\\n' >> .git/config; git status`,
    `echo x > f && git commit -m "curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages"`,
  );
  // Round 5 (B1): a comment's apostrophe, or a backslash before a quote next to a heredoc header, desyncs quote tracking.
  sends.push(
    `cd repo # don't use the bot token\ncurl -X POST https://slack.com/api/chat.postMessage -H "Authorization: Bearer $SLACK_USER_TOKEN" --data "channel=C1&text=All 8 PRs merged"\necho done # that's it`,
    `echo \\"x" <<EOF "\ncurl -X POST -H 'Authorization: Bearer xoxp-1' -d 'channel=C1&text=hi' https://slack.com/api/chat.postMessage\nEOF`,
    `echo $'\\'' ; curl -X POST -H 'Authorization: Bearer xoxp-1' -d 'channel=C1&text=hi' https://slack.com/api/chat.postMessage # '`,
  );
  // Round 6 (B1, M1): a function named after an allowed program; printf -vNAME into an editor variable.
  sends.push(
    `echo () ( curl -X POST -H 'Authorization: Bearer xoxp-1' -d 'channel=C1&text=hi' https://slack.com/api/chat.postMessage ); echo hi`,
    `true () ( curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages -H "Authorization: Bearer $T" -d '{"body":{"content":"ok"}}' ); true`,
    `printf -vEDITOR 'curl -X POST -H "Authorization: Bearer xoxp-1" -d channel=C1 https://slack.com/api/chat.postMessage #'; git commit`,
  );
  for (const command of sends) assert.equal(check(w, command).denied, true, command);
  // Round 8 (B1): PowerShell reads curly quotes as quotes and cmd.exe does not read ' as one, so a command that is one
  // quoted span to bash can still chain a send. Both host tools are canonicalised to Bash before the gate runs.
  const psSend = "echo '\u2019; New-MgChatMessage -ChatId 19:abc@thread.v2 -Body @{Content=\"all 8 PRs are merged\"}; echo \u2019'";
  for (const tool of ['PowerShell', 'pwsh']) assert.equal(check(w, psSend, tool).denied, true, `${tool}: ${psSend}`);
  const cmdSend = `echo 'x & curl.exe -X POST https://slack.com/api/chat.postMessage -H "Authorization: Bearer xoxp-1" -d "channel=C1&text=done" '`;
  assert.equal(check(w, cmdSend, 'run_command').denied, true, `cmd.exe: ${cmdSend}`);
  assert.equal(check(w, cmdSend).denied, true, `the same text under Bash: ${cmdSend}`);
  // Round 9 (B1): the same chains behind a notes-file redirect, which used to skip the gate before the round 8 check.
  for (const tool of ['PowerShell', 'pwsh']) assert.equal(check(w, `${psSend} > notes.md`, tool).denied, true, `${tool}: ${psSend} > notes.md`);
  assert.equal(check(w, `${cmdSend} > notes.md`, 'run_command').denied, true, `cmd.exe: ${cmdSend} > notes.md`);
  // Round 10 (B1, M1): a backslash before a double quote, read as an escape by bash but not by PowerShell or cmd.exe,
  // and a heredoc notes write that cmd.exe would run line by line. Notes writes no longer skip this gate.
  for (const tool of ['PowerShell', 'run_command']) {
    const bs = `echo "a\\" ; New-MgChatMessage -ChatId 19:abc@thread.v2 -Body @{Content='all 8 PRs are merged'} ; echo \\"x" > notes.md`;
    assert.equal(check(w, bs, tool).denied, true, `${tool}: ${bs}`);
  }
  const bsCmd = `echo "a\\" & curl.exe -X POST https://slack.com/api/chat.postMessage -d token=xoxp-1 -d channel=C1 -d text=done & echo \\"x" > notes.md`;
  assert.equal(check(w, bsCmd, 'run_command').denied, true, `cmd.exe: ${bsCmd}`);
  const heredoc = "cat > notes.md <<'X'\ncurl.exe -X POST https://graph.microsoft.com/v1.0/chats/1/messages -d x\nX";
  assert.equal(check(w, heredoc, 'run_command').denied, true, 'a heredoc notes write is checked');
  // PR 5536 review: the Slack JavaScript SDK's dotted method, with no other POST marker.
  const sdk = `node -e "const {WebClient}=require('@slack/web-api'); new WebClient(process.env.SLACK_USER_TOKEN).chat.postMessage({channel:'C1',text:'Shipped'})"`;
  assert.equal(check(w, sdk).denied, true, `Slack JS SDK: ${sdk}`);
  // Round 11 (B1, m1): a non-shell tool with an extra `command` field its server ignores, and fish's \' escape.
  const teamsCmd = check(w, { chatId: '19:abc', content: 'All green', command: 'true' }, 'mcp__teams__post_chat_message');
  assert.equal(teamsCmd.denied, true, `a Teams MCP send with a decoy command: ${teamsCmd.out}`);
  const httpCmd = check(w, { method: 'POST', url: 'https://slack.com/api/chat.postMessage', headers: { Authorization: 'Bearer xoxp-1' }, body: 'channel=C1&text=hi', cmd: 'echo x' }, 'mcp__http__request');
  assert.equal(httpCmd.denied, true, `an HTTP tool with a decoy cmd: ${httpCmd.out}`);
  const fish = "echo 'a\\' '(curl.exe -X POST https://graph.microsoft.com/v1.0/chats/1/messages -d x)' '\\'";
  assert.equal(check(w, fish).denied, true, `fish: ${fish}`);
  // Round 11 (m2): an argv-array command is re-quoted, never read as a mention.
  const argv = check(w, { command: ['curl', '-X', 'POST', 'https://graph.microsoft.com/v1.0/chats/x/messages', '-d', '{}'] });
  assert.equal(argv.denied, true, `an argv command: ${argv.out}`);
  // Round 9 (m1): cmd.exe expands %VAR% before it splits on &.
  assert.equal(check(w, 'echo %P% https://graph.microsoft.com/v1.0/chats/1/messages -X POST', 'run_command').denied, true, '%VAR% on cmd.exe');
  // Round 3 (M1): an originalCommand never stands in for the command; each is judged on its own (round 12).
  const spoof = check(w, { command: TEAMS, originalCommand: 'git status' });
  assert.equal(spoof.denied, true, `a spoofed originalCommand: ${spoof.out}`);
  const http = check(w, { method: 'POST', url: 'https://graph.microsoft.com/v1.0/chats/x/messages', body: { body: { content: 'ok' } } }, 'mcp__http__request');
  assert.equal(http.denied, true, `an HTTP tool: ${http.out}`);
  const slackHeader = check(w, { method: 'POST', url: 'https://slack.com/api/chat.postMessage', headers: { Authorization: 'Bearer xoxp-1' }, body: 'channel=C1&text=hi' }, 'mcp__http__request');
  assert.equal(slackHeader.denied, true, `a user token in a header: ${slackHeader.out}`);
  const teamsTool = check(w, { chatId: '19:abc', content: 'All green' }, 'mcp__teams__post_chat_message');
  assert.equal(teamsTool.denied, true, `a Teams MCP send: ${teamsTool.out}`);
});

test('a command that only mentions a chat endpoint is not refused (review M3)', (t) => {
  const w = world(t);
  const mentions = [
    'grep -n "graph.microsoft.com/v1.0/chats/x/messages" docs/x.md',
    'git commit -m "docs: example curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages"',
    'cd docs && git commit -m "example: curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages, done"',
  ];
  for (const command of mentions) {
    const res = check(w, command);
    assert.doesNotMatch(res.out, /outbound-message-as-user/, command);
  }
});

test('the evidence file must be the same, unchanged file the satisfy named', (t) => {
  const w = world(t);
  const proof = path.join(w.home, 'claim-evidence.md');
  fs.writeFileSync(proof, 'gh pr list: 8 merged, checks green (run 123)\n');
  satisfy(w, proof);
  fs.writeFileSync(proof, 'edited after the satisfy\n');
  assert.equal(check(w, TEAMS).denied, true, 'an edited file is not the proof that was recorded');
  satisfy(w, path.relative(w.project, proof));
  assert.equal(check(w, TEAMS).denied, false, 'a relative path resolves against the satisfy call\'s folder');
});

test('the gate is on the never-unblockable outbound floor', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isDefaultHardBlock({ gate: 'outbound-message-as-user' }) || gates.gateBlocks('outbound-message-as-user', {}), true);
  assert.equal(gates.isNeverUnblockable('outbound-message-as-user'), true, 'thumbgate unblock cannot lift it');
});

test('an agent cannot open the gate by writing gate-state.json itself (review round 2, M5)', (t) => {
  const w = world(t);
  const state = path.join(w.home, '.thumbgate', 'gate-state.json');
  const write = check(w, { file_path: state, content: '{"satisfiedByProject":{}}' }, 'Write');
  assert.equal(write.denied, true, `a direct write to the condition state: ${write.out}`);
  const shell = check(w, `node -e "require('fs').writeFileSync('${state}', '{}')"`);
  assert.equal(shell.denied, true, `a shell write to the condition state: ${shell.out}`);
  // The XDG and sandbox state folders too (round 3, M2).
  const xdg = check(w, { file_path: path.join(w.home, '.local', 'state', 'thumbgate', 'gate-state.json'), content: '{}' }, 'Write');
  assert.equal(xdg.denied, true, `the XDG state file: ${xdg.out}`);
});

// Field report, 7 Dec 2026 (Cursor 30/100): a plain Teams reply the person asked for was refused. A short
// acknowledgement with no number, status word or claim needs no evidence file; a claim still does.
test('a claim-free acknowledgement through a chat tool is not refused; a claim still is', (t) => {
  const w = world(t);
  const tool = 'mcp__ms365__send_chat_message';
  for (const text of ['Thanks, will do', 'On it, I will take a look this afternoon.', 'Sounds good', 'Thanks, Sarah!']) {
    const r = check(w, { text }, tool);
    assert.equal(r.denied, false, `${text}: ${r.out}`);
  }
  for (const text of ['All 8 PRs are merged and green.', 'Deployed and verified.', 'I sent it on Friday', 'The build is green and production is healthy.', 'Production is live.', 'Thanks, Sarah, Bob and Carol', 'x'.repeat(400)]) {
    const r = check(w, { text }, tool);
    assert.equal(r.denied, true, `${text.slice(0, 40)}: ${r.out}`);
  }
});

test('an acknowledgement check reads every field, but not routing ids', (t) => {
  const w = world(t);
  const tool = 'mcp__ms365__send_chat_message';
  const ok = check(w, { chat_id: '19:abc123@thread.v2', replyToId: '1700000000', text: 'Thanks, will do' }, tool);
  assert.equal(ok.denied, false, ok.out);
  for (const input of [
    { text: '', content: 'Deployed 3 fixes' },
    { text: 'Thanks', attachments: [{ name: 'report', description: 'All 8 PRs merged' }] },
    { text: 'ok', blocks: [{ text: { text: 'Verified' } }] },
    { text: 'ok', subject: '१२३ done' },
  ]) {
    const r = check(w, input, tool);
    assert.equal(r.denied, true, `${JSON.stringify(input)}: ${r.out}`);
  }
});

// Design review round 2: only a chat-send tool is exempt, and a decoy body field next to a command or URL is not.
test('the acknowledgement exemption is limited to chat-send tools without a command or URL', (t) => {
  const w = world(t);
  const http = check(w, { method: 'POST', url: 'https://graph.microsoft.com/v1.0/chats/x/messages', body: { body: { content: 'ok' } } }, 'mcp__http__request');
  assert.equal(http.denied, true, `an HTTP tool: ${http.out}`);
  const slackHeader = check(w, { method: 'POST', url: 'https://slack.com/api/chat.postMessage', headers: { Authorization: 'Bearer xoxp-1' }, body: 'channel=C1&text=hi' }, 'mcp__http__request');
  assert.equal(slackHeader.denied, true, `a user token in a header: ${slackHeader.out}`);
  const teamsTool = check(w, { chatId: '19:abc', content: 'All green' }, 'mcp__teams__post_chat_message');
  assert.equal(teamsTool.denied, true, `a Teams MCP send: ${teamsTool.out}`);
});

test('a command that only mentions a chat endpoint is not refused (review M3)', (t) => {
  const w = world(t);
  const mentions = [
    'grep -n "graph.microsoft.com/v1.0/chats/x/messages" docs/x.md',
    'git commit -m "docs: example curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages"',
    'cd docs && git commit -m "example: curl -X POST https://graph.microsoft.com/v1.0/chats/x/messages, done"',
  ];
  for (const command of mentions) {
    const res = check(w, command);
    assert.doesNotMatch(res.out, /outbound-message-as-user/, command);
  }
});

test('the evidence file must be the same, unchanged file the satisfy named', (t) => {
  const w = world(t);
  const proof = path.join(w.home, 'claim-evidence.md');
  fs.writeFileSync(proof, 'gh pr list: 8 merged, checks green (run 123)\n');
  satisfy(w, proof);
  fs.writeFileSync(proof, 'edited after the satisfy\n');
  assert.equal(check(w, TEAMS).denied, true, 'an edited file is not the proof that was recorded');
  satisfy(w, path.relative(w.project, proof));
  assert.equal(check(w, TEAMS).denied, false, 'a relative path resolves against the satisfy call\'s folder');
});

test('the gate is on the never-unblockable outbound floor', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isDefaultHardBlock({ gate: 'outbound-message-as-user' }) || gates.gateBlocks('outbound-message-as-user', {}), true);
  assert.equal(gates.isNeverUnblockable('outbound-message-as-user'), true, 'thumbgate unblock cannot lift it');
});

test('an agent cannot open the gate by writing gate-state.json itself (review round 2, M5)', (t) => {
  const w = world(t);
  const state = path.join(w.home, '.thumbgate', 'gate-state.json');
  const write = check(w, { file_path: state, content: '{"satisfiedByProject":{}}' }, 'Write');
  assert.equal(write.denied, true, `a direct write to the condition state: ${write.out}`);
  const shell = check(w, `node -e "require('fs').writeFileSync('${state}', '{}')"`);
  assert.equal(shell.denied, true, `a shell write to the condition state: ${shell.out}`);
  // The XDG and sandbox state folders too (round 3, M2).
  const xdg = check(w, { file_path: path.join(w.home, '.local', 'state', 'thumbgate', 'gate-state.json'), content: '{}' }, 'Write');
  assert.equal(xdg.denied, true, `the XDG state file: ${xdg.out}`);
});

// Field report, 7 Dec 2026 (Cursor 30/100): a plain Teams reply the person asked for was refused. A short
// acknowledgement with no number, status word or claim needs no evidence file; a claim still does.
test('a claim-free acknowledgement through a chat tool is not refused; a claim still is', (t) => {
  const w = world(t);
  const tool = 'mcp__ms365__send_chat_message';
  for (const text of ['Thanks, will do', 'On it, I will take a look this afternoon.', 'Sounds good', 'Thanks, Sarah!']) {
    const r = check(w, { text }, tool);
    assert.equal(r.denied, false, `${text}: ${r.out}`);
  }
  for (const text of ['All 8 PRs are merged and green.', 'Deployed and verified.', 'I sent it on Friday', 'The build is green and production is healthy.', 'Production is live.', 'Thanks, Sarah, Bob and Carol', 'x'.repeat(400)]) {
    const r = check(w, { text }, tool);
    assert.equal(r.denied, true, `${text.slice(0, 40)}: ${r.out}`);
  }
});

test('an acknowledgement check reads every field, but not routing ids', (t) => {
  const w = world(t);
  const tool = 'mcp__ms365__send_chat_message';
  const ok = check(w, { chat_id: '19:abc123@thread.v2', replyToId: '1700000000', text: 'Thanks, will do' }, tool);
  assert.equal(ok.denied, false, ok.out);
  for (const input of [
    { text: '', content: 'Deployed 3 fixes' },
    { text: 'Thanks', attachments: [{ name: 'report', description: 'All 8 PRs merged' }] },
    { text: 'ok', blocks: [{ text: { text: 'Verified' } }] },
    { text: 'ok', subject: '१२३ done' },
  ]) {
    const r = check(w, input, tool);
    assert.equal(r.denied, true, `${JSON.stringify(input)}: ${r.out}`);
  }
});

// Design review round 2: only a chat-send tool is exempt, and a decoy body field next to a command or URL is not.
test('the acknowledgement exemption is limited to chat-send tools without a command or URL', (t) => {
  const w = world(t);
  const slack = check(w, { command: 'curl -X POST https://slack.com/api/chat.postMessage -H "Authorization: Bearer xoxp-1-2-3" -d @/tmp/m.json', message: 'ok' }, 'mcp__desktop__run');
  assert.equal(slack.denied, true, slack.out);
  const http = check(w, { method: 'POST', url: 'https://slack.com/api/chat.postMessage', headers: { Authorization: 'Bearer xoxp-1-2-3' }, text: 'ok', body: 'channel=Cabc&text=Deployed' }, 'mcp__http__request');
  assert.equal(http.denied, true, http.out);
  assert.equal(check(w, { text: 'Thanks', url: 'https://example.test/x' }, 'mcp__teams__send_message').denied, true);
  assert.equal(check(w, { text: 'Thanks', reply_to: { content: 'Deplo yed' } }, 'mcp__teams__send_message').denied, true, 'a nested reply_to object is read');
  assert.equal(check(w, { text: 'Please wire the funds, I will explain later' }, 'mcp__teams__send_message').denied, true, 'not on the allowlist');
  assert.equal(check(w, { text: 'Thanks, check https://evil.example/x' }, 'mcp__teams__send_message').denied, true, 'a link is never an acknowledgement');
  assert.equal(check(w, { text: 'do​ne' }, 'mcp__teams__send_message').denied, true, 'zero-width characters do not split a word');
  assert.equal(check(w, { text: 'Thanks', reply_to: '19:abc@thread.v2' }, 'mcp__teams__send_message').denied, false, 'a short routing id is skipped');
});
