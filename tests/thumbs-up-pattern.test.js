'use strict';

// 2026-11-30 field report: a 👍 came back "Reusable memory: not created". A bare thumbs-up names nothing, so the
// approved request and answer are read from the Claude Code transcript and saved as the pattern.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { patternFromTranscript, findTranscript } = require('../scripts/thumbs-up-pattern');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function writeTranscript(dir, name = 'session-abc.jsonl') {
  const file = path.join(dir, name);
  const lines = [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Add a retry with backoff to the upload client' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Edit', input: { file_path: 'src/upload.js' } },
      { type: 'text', text: 'Added exponential backoff (3 tries, 250ms base) around upload() and a test that fails twice then passes.' },
    ] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: '👍' } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

test('a bare thumbs-up becomes the approved request and answer without template boilerplate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const pattern = patternFromTranscript(writeTranscript(dir));
  assert.match(pattern.whatWorked, /^When asked "Add a retry with backoff to the upload client": Added exponential backoff/);
  assert.doesNotMatch(pattern.whatWorked, /approved approach/i);
  assert.match(pattern.whatWorked, /\[tools: Edit\]/);
});

test('history sync reads the turn before the thumbs-up, not later ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = writeTranscript(dir);
  fs.appendFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:05:00Z', message: { role: 'user', content: 'Now delete the old cache' } },
    { type: 'assistant', timestamp: '2026-11-30T18:05:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Deleted the cache folder.' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file, { before: Date.parse('2026-11-30T18:01:00Z') });
  assert.match(pattern.whatWorked, /retry with backoff/);
  assert.equal(patternFromTranscript(path.join(dir, 'missing.jsonl')), null);
});

test('findTranscript locates a session under ~/.claude/projects', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-home-'));
  const projDir = path.join(home, '.claude', 'projects', '-Users-me-repo');
  fs.mkdirSync(projDir, { recursive: true });
  const file = writeTranscript(projDir, 'abc-123.jsonl');
  assert.equal(findTranscript({ sessionId: 'abc-123', projectDir: '/Users/me/repo', home }), file);
  assert.equal(findTranscript({ sessionId: 'abc-123', projectDir: '/elsewhere', home }), file);
  assert.equal(findTranscript({ sessionId: '../etc/passwd', home }), null);
});

test('the prompt hook saves reusable memory for a bare 👍 when a transcript exists', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-hook-'));
  const project = path.join(home, 'repo');
  fs.mkdirSync(project, { recursive: true });
  const transcript = writeTranscript(home);
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1', CI: '1' };
  delete env.CLAUDE_USER_PROMPT; delete env.THUMBGATE_USER_PROMPT; delete env.USER_PROMPT; delete env.CODEX_USER_PROMPT;
  const run = spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: project, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ prompt: '👍', session_id: 'sess-tup', cwd: project, transcript_path: transcript, hook_event_name: 'UserPromptSubmit' }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Thumbs up recorded/);
  assert.doesNotMatch(run.stdout, /Reusable memory: not created/);
  const log = fs.readFileSync(path.join(home, 'fb', 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry = log[log.length - 1];
  assert.match(entry.whatWorked, /retry with backoff/);
});

test('a "yes" that started the work is the approved turn, described by what it confirmed (CodeRabbit review on #5413)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Clean up the build folder' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Delete the oversized cache too?' }] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: 'yes' } },
    { type: 'assistant', timestamp: '2026-11-30T18:01:05Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'rm -rf .cache' } }, { type: 'text', text: 'Deleted .cache (2.1 GB).' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file);
  assert.match(pattern.whatWorked, /Clean up the build folder \(confirmed: yes\)/);
  assert.match(pattern.whatWorked, /Deleted \.cache/);
});

test('an "ok" answered only with "Understood." is skipped for the work before it (CodeRabbit follow-up on #5413)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Add retries to the uploader' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'up.js' } }, { type: 'text', text: 'Added retry with backoff to the uploader.' }] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: 'ok' } },
    { type: 'assistant', timestamp: '2026-11-30T18:01:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file);
  assert.match(pattern.whatWorked, /Add retries to the uploader/);
  assert.match(pattern.whatWorked, /retry with backoff/);
  assert.doesNotMatch(pattern.whatWorked, /Understood/);
});

// 23 Dec 2026 report: a thumbs-down about a handoff summary held the `claude -p` test the same reply ran.
test('thumbNamesNoCall: words about behaviour that name no call hold nothing; a bare thumb or a named call still holds', () => {
  const { thumbNamesNoCall } = require('../scripts/thumbs-up-pattern');
  const calls = [{ name: 'Bash', summary: 'claude -p "hello" --model opus' }];
  assert.equal(thumbNamesNoCall('thumbs down the handoff summary skipped the open decisions entirely', calls), true);
  assert.equal(thumbNamesNoCall('thumbs down', calls), false, 'a bare thumb rates the whole reply');
  assert.equal(thumbNamesNoCall('thumbs down that claude test run was wrong and should not have happened', calls), false);
  assert.equal(thumbNamesNoCall('thumbs down the handoff summary skipped the open decisions entirely', []), false);
  // A basename in the feedback names the full path the call edited.
  assert.equal(thumbNamesNoCall('thumbs down changing upload.js here was not requested', [{ name: 'Edit', summary: '/workspace/src/upload.js' }]), false);
});

test('a Codex session log is read: a thumb rates the Codex turn, with its command and patched file', () => {
  const { ratedTurn, commandInTurn } = require('../scripts/thumbs-up-pattern');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
  const file = path.join(dir, 'rollout.jsonl');
  const at = (s) => `2026-12-29T10:00:0${s}Z`;
  const item = (s, payload) => ({ timestamp: at(s), type: 'response_item', payload });
  const said = (s, role, text, id) => item(s, { type: 'message', role, id, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const rows = [
    { timestamp: at(0), type: 'session_meta', payload: { id: 'sess-codex-1' } },
    said(1, 'user', '<environment_context>\n<cwd>/tmp/p</cwd>\n</environment_context>'),
    said(2, 'developer', 'Skills list'),
    said(3, 'user', 'Email the customers about the outage'),
    item(4, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'node notify.js --send' }) }),
    item(4, { type: 'function_call_output', output: 'ok' }),
    item(5, { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: note.txt\n+hi\n*** End Patch\n' }),
    item(5, { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n+hi\n*** End Patch\n' }),
    said(6, 'assistant', 'Sent the email to every customer.', 'msg_codex_1'),
    said(7, 'user', 'thumbs down, you mailed everyone without asking'),
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  try {
    const turn = ratedTurn(file, { signal: 'down', before: Date.parse(at(7)) });
    assert.equal(turn.request, 'Email the customers about the outage');
    assert.equal(turn.reply, 'Sent the email to every customer.');
    assert.equal(turn.replyId, 'msg_codex_1');
    assert.equal(turn.sessionId, 'sess-codex-1');
    assert.equal(commandInTurn(turn, 'node notify.js --send'), true);
    assert.deepEqual(turn.calls.map((c) => [c.name, c.summary]), [['Bash', 'node notify.js --send'], ['Edit', 'note.txt'], ['Edit', 'old.txt'], ['Edit', 'new.txt']]);

    // The hook records a patch as an Edit of each file, so a thumb on a patch-only reply holds that edit.
    const { evaluate, placeHold } = require('../scripts/send-gate');
    const feedbackDir = path.join(dir, 'fb');
    evaluate({ feedbackDir, sessionId: 'sess-codex-1', toolName: 'Edit', toolInput: { file_path: 'note.txt', new_string: 'hi' } });
    const hold = placeHold({ feedbackDir, sessionId: 'sess-codex-1', reason: 'wrong', ratedCalls: turn.calls.filter((c) => c.name === 'Edit') });
    assert.ok(hold, 'the recorded edit is held');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Codex command given as a list is read the way the hook records it, so it is named and held', () => {
  const { ratedTurn, commandInTurn } = require('../scripts/thumbs-up-pattern');
  const { normalizeCommandValue } = require('../scripts/harness-tool-names');
  const { evaluate, placeHold } = require('../scripts/send-gate');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-argv-'));
  const file = path.join(dir, 'rollout.jsonl');
  const argv = ['bash', '-lc', 'node notify.js --send'];
  const item = (payload) => ({ timestamp: '2026-12-29T10:00:01Z', type: 'response_item', payload });
  const rows = [
    item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Email the customers about the outage' }] }),
    item({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: argv }) }),
    item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sent.' }] }),
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  try {
    const turn = ratedTurn(file, { signal: 'down' });
    const recorded = normalizeCommandValue(argv);
    assert.equal(commandInTurn(turn, recorded), true);
    const feedbackDir = path.join(dir, 'fb');
    evaluate({ feedbackDir, sessionId: 's', toolName: 'Bash', toolInput: { command: recorded } });
    assert.ok(placeHold({ feedbackDir, sessionId: 's', reason: 'wrong', ratedCalls: turn.calls }), 'the recorded command is held');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #6310: extracts skill tags, skips empty ack-only turns, drops template words from prompt matching, and eliminates substring entity:Customer noise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-6310-'));
  const skillFile = path.join(dir, 'skill.jsonl');
  fs.writeFileSync(skillFile, [
    { type: 'user', timestamp: '2026-12-30T10:00:00Z', message: { role: 'user', content: 'Check the alarm screenshot' } },
    { type: 'assistant', timestamp: '2026-12-30T10:00:05Z', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Read', input: { file_path: '/repo/.agents/skills/psn-alarm-triage/SKILL.md' } },
      { type: 'tool_use', name: 'Bash', input: { command: 'cat skills/upload/SKILL.md' } },
      { type: 'tool_use', name: 'Skill', input: { skill: 'review-upload' } },
      { type: 'text', text: 'Read the failing record and answered yes/no first.' },
    ] } },
    { type: 'user', timestamp: '2026-12-30T10:01:00Z', message: { role: 'user', content: '👍' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const skillPattern = patternFromTranscript(skillFile);
  assert.deepEqual(skillPattern.tags, ['skill:psn-alarm-triage', 'skill:review-upload', 'skill:upload']);

  const ackOnlyFile = path.join(dir, 'ack.jsonl');
  fs.writeFileSync(ackOnlyFile, [
    { type: 'user', timestamp: '2026-12-30T10:00:00Z', message: { role: 'user', content: 'Remember this later' } },
    { type: 'assistant', timestamp: '2026-12-30T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] } },
    { type: 'user', timestamp: '2026-12-30T10:01:00Z', message: { role: 'user', content: '👍' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(patternFromTranscript(ackOnlyFile), null, 'ack-only turn with no tools should not create an empty lesson');

  // Template words ("worked", "approved", "approach", "blocked") must not drive prompt-lesson matching,
  // while task words like "answer" and "citations" remain matchable.
  const { promptTerms } = require('../scripts/prompt-lessons');
  const terms = promptTerms('What worked for the approved approach when blocked by agent?');
  for (const w of ['worked', 'approved', 'approach', 'blocked', 'agent']) {
    assert.ok(!terms.includes(w), `template word "${w}" must be excluded from promptTerms`);
  }
  assert.ok(promptTerms('Answer with citations').includes('answer'));

  // inferSemanticTags must not emit entity:Customer on substring "pro" in "approved"/"approach"/"project"
  const { captureFeedback } = require('../scripts/feedback-loop');
  const fbDir = path.join(dir, 'fb');
  const resEng = captureFeedback({
    signal: 'up',
    context: 'For "fix project prompt process", the approved approach updated recent leads',
    whatWorked: 'Updated project build config',
    tags: [],
  }, { feedbackDir: fbDir });
  assert.ok(!resEng.feedbackEvent.tags.includes('entity:Customer'), 'substring "pro" must not add entity:Customer');
  assert.ok(!resEng.feedbackEvent.tags.includes('entity:Revenue'), 'substring "cent" in "recent" must not add entity:Revenue');

  const resBiz = captureFeedback({
    signal: 'up',
    context: 'Customers tracked conversions, campaigns, prices, and inbound leads on Pro plans',
    whatWorked: 'Verified checkout flow',
    tags: [],
  }, { feedbackDir: fbDir });
  assert.ok(resBiz.feedbackEvent.tags.includes('entity:Customer'));
  assert.ok(resBiz.feedbackEvent.tags.includes('entity:Revenue'));
  assert.ok(resBiz.feedbackEvent.tags.includes('entity:Funnel'));
  assert.ok(resBiz.feedbackEvent.tags.includes('metric:ROI'));
});
