'use strict';

// 27 Nov 2026: after a thumbs-down, a Gmail get_message and a read-only `gh api` loop were refused, and "fix it" and
// "fix all problems" did not release the hold. Reads are never held; a plain instruction to fix releases.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sg = require('../scripts/send-gate');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hold-read-'));
const call = (dir, toolName, toolInput, now) => sg.evaluate({ feedbackDir: dir, toolName, toolInput, sessionId: 's', now });
const down = (dir, now) => sg.placeHold({ feedbackDir: dir, sessionId: 's', reason: 'thumbs down', now });
const bash = (command) => ['Bash', { command }];

const GH_LOOP = 'for pr in 1 2 3; do gh api repos/o/r/pulls/$pr --jq \'.state + " " + .title\'; done';

test('the two refused calls from 27 Nov run while a hold is active', () => {
  for (const [toolName, input] of [['mcp__claude_ai_Gmail__get_message', { messageId: 'm1' }], bash(GH_LOOP)]) {
    const dir = fresh();
    const t = Date.now();
    call(dir, ...bash('git push origin main'), t);
    down(dir, t + 1000);
    assert.equal(sg.listHolds({ feedbackDir: dir }).holds.length, 1, 'a hold is active');
    assert.equal(call(dir, toolName, input, t + 2000), null, `${toolName} is a read`);
  }
});

test('a read after the marked action does not move the hold off that action', () => {
  const dir = fresh();
  const t = Date.now();
  call(dir, ...bash('git push origin main'), t);
  call(dir, ...bash('git status'), t + 500);
  call(dir, 'Read', { file_path: '/x' }, t + 600);
  down(dir, t + 1000);
  const r = call(dir, ...bash('git push origin main'), t + 2000);
  assert.equal(r && r.gate, 'thumbs-down-hold');
});

test('read-only classification is strict', () => {
  for (const [toolName, input] of [
    ['Read', {}], ['Grep', {}], ['mcp__x__list_threads', {}], bash(GH_LOOP),
    bash('git log --oneline -3 | head -2'), bash('ls -la 2>/dev/null && grep -n "a;b > c" f.txt'),
  ]) assert.equal(sg.isReadOnlyCall(toolName, input), true, `${toolName} ${input.command || ''}`);
  for (const [toolName, input] of [
    ['Write', {}], ['mcp__x__get_or_create_label', {}], ['mcp__x__send_message', {}], ['mcp__x__reply', {}],
    bash('rm -rf tests'), bash('git push origin main'), bash('ls; rm a'), bash('ls | sh'), bash('echo hi > f'),
    bash('echo $(rm a)'), bash('echo "`rm a`"'), bash('find . -delete'), bash('find . -exec rm {} +'),
    bash('gh api repos/o/r/issues -f title=x'), bash('gh api -X DELETE repos/o/r'), bash('gh api -XPOST repos/o/r'),
    bash('gh pr merge 1'), bash('sort -o out in'), bash('git diff --output=f'), bash('git -c core.pager=sh log'),
    bash('rg --pre ./run x'), bash('FOO=1 ls'), bash('cat <<EOF\nx\nEOF'), bash("echo $'a\\'' ; rm a #'"), bash(''),
    bash("ls # it's\nrm -rf x # '"), bash('for a in -delete; do find . $a; done'), bash('gh api repos/o/r $m'),
    bash('gh api -iXDELETE repos/o/r'), bash('printf -v PATH x; ls'), ['mcp__x__read_and_archive', {}],
  ]) assert.equal(sg.isReadOnlyCall(toolName, input), false, `${toolName} ${input.command || ''}`);
});

test('plain instructions to fix or override release the hold; other talk does not', () => {
  for (const prompt of [
    'fix it', 'fix all problems', 'Please fix this', 'ok, now fix them', 'repair it', 'go ahead',
    'do an admin override and remove that hold', 'admin override', 'please remove that hold', 'clear the hold', 'lift all holds',
    'admin override, go ahead', 'Admin override, go ahead.', 'clear the hold and go on',
  ]) {
    assert.equal(sg.isReleasePrompt(prompt), true, prompt);
  }
  for (const prompt of [
    'do not fix it', 'why did you fix that?', 'what is the fix', 'fixing it was wrong', 'no',
    'do not remove that hold', 'why did you remove that hold?', 'what is an admin override?',
    'Override the default padding in the CSS', 'use override instead of final in the class', 'drop the hold music from the page',
    'remove the hold logic from checkout.js', 'clear the hold, I will never let you send it', 'admin override, go ahead and explain what it does', 'the hold',
  ]) {
    assert.equal(sg.isReleasePrompt(prompt), false, prompt);
  }
});

test('a thumbs-down whose rated reply cannot be read holds nothing (23 Dec 2026 field report)', () => {
  const dir = fresh();
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_CAPTURE_INLINE: '1', HOME: dir };
  delete env.THUMBGATE_HOLD_UNATTRIBUTED;
  // A transcript exists but holds no readable rated reply, as in the field report.
  env.CLAUDE_TRANSCRIPT_PATH = path.join(dir, 'empty-transcript.jsonl');
  fs.writeFileSync(env.CLAUDE_TRANSCRIPT_PATH, '');
  call(dir, ...bash('node scripts/deploy.js --go'), Date.now());
  const res = spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: dir, env: { ...env, CLAUDE_USER_PROMPT: 'thumbs down' }, input: JSON.stringify({ prompt: 'thumbs down', session_id: 's' }), encoding: 'utf8', timeout: 60000,
  });
  assert.equal(res.error, undefined, `hook-auto-capture failed to spawn: ${res.error}`);
  assert.equal(res.status, 0, `hook-auto-capture exited ${res.status}: ${res.stderr}`);
  const logPath = path.join(dir, 'feedback-log.jsonl');
  assert.ok(fs.existsSync(logPath), 'hook-auto-capture must record feedback before checking holds');
  assert.match(fs.readFileSync(logPath, 'utf8'), /"signal":"negative"/, 'negative feedback must be recorded');
  assert.equal(sg.listHolds({ feedbackDir: dir }).holds.length, 0, 'a transcript with no readable rated reply ties no action to the thumb');
});

test('replay: thumbs down, then "fix all problems" through the real prompt hook releases the hold', () => {
  const dir = fresh();
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_TELEMETRY: '1', HOME: dir };
  const prompt = (text) => spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: dir, env: { ...env, CLAUDE_USER_PROMPT: text }, input: JSON.stringify({ prompt: text, session_id: 's' }), encoding: 'utf8', timeout: 60000,
  });
  const t = Date.now();
  call(dir, ...bash('git push origin main'), t);
  prompt('thumbs down');
  assert.equal(sg.listHolds({ feedbackDir: dir }).holds.length, 1, 'the thumbs-down placed a hold');
  prompt('fix all problems');
  assert.equal(sg.listHolds({ feedbackDir: dir }).holds.length, 0, 'released');
});

test("brace expansion and loop values that can add a flag are not reads", () => {
  for (const command of [
    "find . {-delete,-print}", "gh api repos/o/r {-XDELETE,}",
    "for a in *; do find ./$a; done", "for a in x?y; do gh api repos/o/r/$a; done", "for a in {x,y}; do find ./$a; done",
  ]) assert.equal(sg.isReadOnlyCall(...bash(command)), false, command);
  for (const command of [GH_LOOP, "find . -name \"*.{js,ts}\"", "git show HEAD@{1}", "echo ${HOME}"]) {
    assert.equal(sg.isReadOnlyCall(...bash(command)), true, command);
  }
});

test("a write right after a read of the same address is still the action that gets held", () => {
  const dir = fresh();
  const t = Date.now();
  call(dir, ...bash("gh api repos/o/r"), t);
  call(dir, ...bash("gh api repos/o/r -X DELETE"), t + 500);
  down(dir, t + 1000);
  assert.equal(call(dir, ...bash("gh api repos/o/r -X DELETE"), t + 5000)?.gate, "thumbs-down-hold");
});

test("many reads do not push the marked action out of the history", () => {
  const dir = fresh();
  const t = Date.now();
  call(dir, ...bash("git push origin main"), t);
  for (let i = 0; i < 45; i += 1) call(dir, "Read", { file_path: "/f" + i }, t + 3000 * (i + 1));
  down(dir, t + 140000);
  assert.equal(call(dir, ...bash("git push origin main"), t + 141000)?.gate, "thumbs-down-hold");
});
