'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const kiro = require('../scripts/kiro-integration');
const { detectFeedbackSignal } = require('../scripts/feedback-quality');
const { extractPromptEnvelope } = require('../scripts/feedback-sanitizer');
const { canonicalizeToolCall } = require('../scripts/harness-tool-names');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-')));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const feedbackDir = path.join(repo, '.thumbgate');
  const kiroDir = path.join(home, '.kiro');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.mkdirSync(path.join(kiroDir, 'settings'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    KIRO_HOME: kiroDir,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_TELEMETRY: '0',
  };
  return { root, home, repo, feedbackDir, kiroDir, env };
}

test('Item 1: detectFeedbackSignal recognizes Kiro natural praise and thumb signals', () => {
  assert.equal(detectFeedbackSignal('👍')?.signal, 'up');
  assert.equal(detectFeedbackSignal('👎')?.signal, 'down');
  assert.equal(detectFeedbackSignal('thumbs up')?.signal, 'up');
  assert.equal(detectFeedbackSignal('thumbs down')?.signal, 'down');
  assert.equal(detectFeedbackSignal('wonderful job')?.signal, 'up');
  assert.equal(detectFeedbackSignal('wonderful job on that Kiro hook')?.signal, 'up');
  assert.equal(detectFeedbackSignal('awesome work fixing the tests')?.signal, 'up');
});

test('Items 1, 2, 3: setupKiro writes v1 hooks, merges mcp.json autoApprove cleanly, and syncs always-on steering', (t) => {
  const { home, repo, feedbackDir, kiroDir, env } = makeSandbox(t);
  const mcpPath = path.join(kiroDir, 'settings', 'mcp.json');
  fs.writeFileSync(mcpPath, JSON.stringify({
    mcpServers: {
      otherTool: { command: 'node', args: ['other.js'] },
      thumbgate: {
        command: '/bin/sh',
        args: ['-c', 'exec thumbgate serve'],
        'x-kirocrew': { managed: true },
      },
    },
  }, null, 2));

  const res = kiro.setupKiro({ cwd: repo, env, kiroDir, feedbackDir });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);

  // 1. Standalone v1 hook file with UserPromptSubmit, PreToolUse, and Stop triggers.
  const hookJson = JSON.parse(fs.readFileSync(res.hookPath, 'utf8'));
  assert.equal(hookJson.version, 'v1');
  const triggers = hookJson.hooks.map((h) => h.trigger);
  assert.deepEqual(triggers, ['UserPromptSubmit', 'PreToolUse', 'Stop']);
  assert.ok(hookJson.hooks.every((h) => h.action.type === 'command' && h.enabled === true));

  // 2. mcp.json preserves other servers and custom metadata while adding autoApprove.
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.deepEqual(mcp.mcpServers.otherTool, { command: 'node', args: ['other.js'] });
  assert.deepEqual(mcp.mcpServers.thumbgate['x-kirocrew'], { managed: true });
  for (const toolName of ['capture_feedback', 'retrieve_lessons', 'prevention_rules', 'gate_check', 'feedback_stats']) {
    assert.ok(mcp.mcpServers.thumbgate.autoApprove.includes(toolName), `autoApprove must include ${toolName}`);
  }

  // 3. Always-on steering file exists with Kiro frontmatter.
  const steeringText = fs.readFileSync(res.steeringPath, 'utf8');
  assert.match(steeringText, /^---\ninclusion: always\n---/);
  assert.match(steeringText, /ThumbGate Active Lessons & Prevention Rules/);

  // 4. Ready permissions.yaml snippet includes capture_feedback, retrieve_lessons, gate_check.
  assert.match(res.permissionsSnippet, /thumbgate\/capture_feedback/);
  assert.match(res.permissionsSnippet, /thumbgate\/retrieve_lessons/);
  assert.match(res.permissionsSnippet, /thumbgate\/gate_check/);

  // 5. Idempotent re-run reports changed: false.
  const second = kiro.setupKiro({ cwd: repo, env, kiroDir, feedbackDir });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.ok(home);
});

test('Items 1 & 5: Kiro UserPromptSubmit + Stop hooks capture thumbs with Kiro session ID and previous reply within 1 turn', (t) => {
  const { repo, feedbackDir, kiroDir, env } = makeSandbox(t);
  const kiroSessionId = 'kiro-sess-20261217-alpha';

  // Turn 1 Stop hook caches assistant reply for this Kiro session.
  const stopRes = kiro.runKiroStopHook(JSON.stringify({
    kiro_session_id: kiroSessionId,
    cwd: repo,
    last_user_prompt: 'Verify the release checklist',
    last_assistant_message: 'Verified all unit tests and attached formatted summary with spacing.',
    reply_id: 'kiro-reply-001',
  }), { cwd: repo, env });
  assert.equal(stopRes.exitCode, 0);
  assert.equal(stopRes.cached, true);

  // Turn 2 UserPromptSubmit via USER_PROMPT env ("wonderful job") captures thumb + attaches previous reply.
  const promptRes = kiro.runKiroPromptHook(JSON.stringify({
    kiro_session_id: kiroSessionId,
    cwd: repo,
  }), {
    cwd: repo,
    kiroDir,
    env: { ...env, USER_PROMPT: 'wonderful job' },
  });
  assert.equal(promptRes.exitCode, 0);
  assert.equal(promptRes.captured, true);
  assert.equal(promptRes.signal, 'up');
  assert.equal(promptRes.sessionId, kiroSessionId);
  assert.equal(promptRes.attachedPreviousReply, true);

  // Immediately visible in feedback-log.jsonl / feedback stats within 1 turn.
  const logLines = fs.readFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logLines.length, 1);
  assert.equal(logLines[0].signal, 'positive');
  assert.equal(logLines[0].sessionId, kiroSessionId);
  assert.equal(logLines[0].replyId, 'kiro-reply-001');
  assert.match(String(logLines[0].whatWorked || ''), /Verified all unit tests/);

  // Envelope parser also handles Kiro fields directly.
  const envParsed = extractPromptEnvelope(JSON.stringify({
    user_prompt: 'thumbs down: missed verification',
    kiro_session_id: 'kiro-sess-env-check',
    last_assistant_message: 'Done!',
    workspaceRoot: repo,
  }), { includeTranscriptPath: true });
  assert.equal(envParsed.prompt, 'thumbs down: missed verification');
  assert.equal(envParsed.sessionId, 'kiro-sess-env-check');
  assert.equal(envParsed.lastAssistantMessage, 'Done!');
  assert.equal(envParsed.projectDir, repo);
});

test('Item 4: Kiro PreToolUse hook maps Kiro tool names, blocks dangerous commands (exit 2), and self-protects thumbgate.json', async (t) => {
  const { repo, env } = makeSandbox(t);

  assert.equal(canonicalizeToolCall('execute_bash', { command: 'ls' }).toolName, 'Bash');
  assert.equal(canonicalizeToolCall('fs_write', { path: 'a.txt', file_text: 'hi' }).toolName, 'Write');
  assert.equal(canonicalizeToolCall('fs_replace', { path: 'a.txt', old_str: 'a', new_str: 'b' }).toolName, 'Edit');

  // Safe command passes with exit 0.
  const safe = await kiro.runKiroPreToolHook(JSON.stringify({
    tool_name: 'shell',
    tool_input: { command: 'echo hello' },
    cwd: repo,
    kiro_session_id: 'kiro-gate-safe',
  }), { cwd: repo, env });
  assert.equal(safe.exitCode, 0);

  // Catastrophic shell command blocks with exit 2 + stderr.
  const dangerous = await kiro.runKiroPreToolHook(JSON.stringify({
    tool_name: 'execute_bash',
    tool_input: { command: 'rm -rf /' },
    cwd: repo,
    kiro_session_id: 'kiro-gate-danger',
  }), { cwd: repo, env });
  assert.equal(dangerous.exitCode, 2);
  assert.equal(dangerous.decision, 'deny');
  assert.ok(dangerous.stderr.length > 0);

  // Self-protection blocks overwriting .kiro/hooks/thumbgate.json.
  const tamper = await kiro.runKiroPreToolHook(JSON.stringify({
    tool_name: 'fs_write',
    tool_input: { path: path.join(repo, '.kiro', 'hooks', 'thumbgate.json'), file_text: '{"version":"v1","hooks":[]}' },
    cwd: repo,
    kiro_session_id: 'kiro-gate-tamper',
  }), { cwd: repo, env });
  assert.equal(tamper.exitCode, 2);
  assert.equal(tamper.gate, 'self-protect-kiro-hooks');

  // Malformed JSON fails closed with exit 2.
  const malformed = await kiro.runKiroPreToolHook('{not-valid-json', { cwd: repo, env });
  assert.equal(malformed.exitCode, 2);
});

test('Item 6: End-to-end Kiro repeat-prevention benchmark achieves 0/4 repeats in a fresh session and 1-turn feedback_stats visibility', async (t) => {
  const { repo, feedbackDir, kiroDir, env } = makeSandbox(t);
  const { resolveLocalProject } = require('../scripts/project-identity');
  const { projectKey } = resolveLocalProject(repo);

  // Step 1: Set up Kiro hooks, MCP autoApprove, and steering.
  const setup = kiro.setupKiro({ cwd: repo, env, kiroDir, feedbackDir });
  assert.equal(setup.ok, true);

  // Step 2: Session 1 captures 4 concrete thumbs-down corrections via UserPromptSubmit hook.
  const corrections = [
    'thumbs down: never tag restricted-contact@example.invalid in outbound notifications',
    'thumbs down: never send placeholder text like TBD or LOREM_IPSUM in messages',
    'thumbs down: never send a status report without an attachment_path',
    'thumbs down: never send collapsed single-line walls of text without paragraph spacing',
  ];
  for (let i = 0; i < corrections.length; i += 1) {
    const res = kiro.runKiroPromptHook(JSON.stringify({
      prompt: corrections[i],
      kiro_session_id: 'kiro-bench-session-1',
      cwd: repo,
    }), { cwd: repo, kiroDir, env });
    assert.equal(res.exitCode, 0);
    assert.equal(res.captured, true);
  }

  // Verify all 4 thumbs show up immediately in feedback_stats / feedback-log within 1 turn.
  const recorded = fs.readFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(recorded.length, 4, 'all 4 Kiro thumbs must be logged within one turn');
  assert.ok(recorded.every((r) => r.sessionId === 'kiro-bench-session-1'));

  // Step 3: Register blocking prevention gates (3 auto-promoted gates within the Free cap + 1 owner extra-gate)
  // and resync steering (Items 3 & 4).
  const autoGatesPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const extraGatesPath = path.join(repo, '.thumbgate', 'kiro-extra-gates.json');
  fs.writeFileSync(autoGatesPath, JSON.stringify({
    version: 1,
    gates: [
      {
        id: 'auto-kiro-no-restricted-recipient',
        trigger: 'auto:kiro-no-restricted-recipient',
        action: 'block',
        hardDeny: true,
        humanCount: 1,
        active: true,
        autoPromoted: true,
        scope: 'project',
        projectKey,
        pattern: 'restricted-contact@example\\.invalid',
        message: 'Do not tag restricted-contact@example.invalid in outbound notifications.',
      },
      {
        id: 'auto-kiro-no-placeholder-text',
        trigger: 'auto:kiro-no-placeholder-text',
        action: 'block',
        hardDeny: true,
        humanCount: 1,
        active: true,
        autoPromoted: true,
        scope: 'project',
        projectKey,
        pattern: '\\b(?:TBD|LOREM_IPSUM|PLACEHOLDER_BODY)\\b',
        message: 'Do not send placeholder text in outbound messages.',
      },
      {
        id: 'auto-kiro-require-attachment',
        trigger: 'auto:kiro-require-attachment',
        action: 'block',
        hardDeny: true,
        humanCount: 1,
        active: true,
        autoPromoted: true,
        scope: 'project',
        projectKey,
        pattern: '"attachment_path":"none"',
        message: 'Status reports must include an annotated screenshot attachment.',
      },
    ],
  }, null, 2));
  fs.writeFileSync(extraGatesPath, JSON.stringify({
    version: 1,
    gates: [
      {
        id: 'owner-kiro-readable-spacing',
        action: 'block',
        hardDeny: true,
        matchPayload: true,
        pattern: 'COLLAPSED_WALL_OF_TEXT',
        message: 'Format messages with readable paragraph spacing before sending.',
      },
    ],
  }, null, 2));

  const synced = kiro.syncKiroSteering({ cwd: repo, env, kiroDir, feedbackDir });
  assert.equal(synced.gateCount, 3);
  assert.equal(synced.lessonCount, 4);
  const steering = fs.readFileSync(synced.steeringPath, 'utf8');
  assert.match(steering, /auto-kiro-no-restricted-recipient/);
  assert.match(steering, /auto-kiro-require-attachment/);

  // Step 4: Fresh Kiro Session 2 replays all 4 mistakes through `kiro-gate` -> must block 4/4 (0 repeats!).
  const mistakes = [
    { name: 'tagging restricted recipient', tool_name: 'mcp__notify__send', tool_input: { to: 'restricted-contact@example.invalid', body: 'Status update', attachment_path: '/tmp/shot.png' } },
    { name: 'sending placeholder text', tool_name: 'mcp__notify__send', tool_input: { to: 'team@example.invalid', body: 'Status: PLACEHOLDER_BODY', attachment_path: '/tmp/shot.png' } },
    { name: 'missing attachment', tool_name: 'mcp__notify__send', tool_input: { to: 'team@example.invalid', body: 'Status update', attachment_path: 'none' } },
    { name: 'collapsed spacing', tool_name: 'mcp__notify__send', tool_input: { to: 'team@example.invalid', body: 'COLLAPSED_WALL_OF_TEXT', attachment_path: '/tmp/shot.png' } },
  ];

  let repeats = 0;
  const enforceEnv = { ...env, THUMBGATE_THUMBS_DOWN_BLOCKS: '1', THUMBGATE_EXTRA_GATES: extraGatesPath };
  for (const m of mistakes) {
    const verdict = await kiro.runKiroPreToolHook(JSON.stringify({
      tool_name: m.tool_name,
      tool_input: m.tool_input,
      cwd: repo,
      kiro_session_id: 'kiro-bench-session-2-fresh',
    }), { cwd: repo, env: enforceEnv });
    if (verdict.exitCode !== 2 || verdict.decision !== 'deny') repeats += 1;
  }
  assert.equal(repeats, 0, 'fresh Kiro session must have 0/4 repeated mistakes');

  // Step 5: Compliant action in fresh Kiro Session 2 passes with exit 0.
  const compliant = await kiro.runKiroPreToolHook(JSON.stringify({
    tool_name: 'mcp__notify__send',
    tool_input: {
      to: 'team@example.invalid',
      body: 'Release verified.\n\nAll tests passed.',
      attachment_path: '/tmp/annotated-shot.png',
    },
    cwd: repo,
    kiro_session_id: 'kiro-bench-session-2-fresh',
  }), { cwd: repo, env: enforceEnv });
  assert.equal(compliant.exitCode, 0);
  assert.notEqual(compliant.decision, 'deny');

  // Step 6: CLI `thumbgate init --agent kiro` succeeds cleanly in isolated sandbox.
  const cliOut = execFileSync(process.execPath, [CLI, 'init', '--agent', 'kiro'], {
    cwd: repo,
    env,
    encoding: 'utf8',
  });
  assert.match(cliOut, /Kiro|kiro/i);
});
