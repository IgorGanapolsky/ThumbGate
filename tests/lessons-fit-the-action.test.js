'use strict';

// Igor, 2 Dec 2026, items 2 and 3 of the usefulness brief:
//  2. "It just pasted the same three warnings before I wrote a text file." Only lessons that fit the call, at most 2.
//  3. "Write lessons as rules, not cut-off quotes." No injected line starts with a quoted reply; each reads
//     "When <trigger>, <action>". Also: one capture is counted once ("seen 9x" came from 3 captures).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hybrid = require('../scripts/hybrid-feedback-context');
const filter = require('../scripts/action-lesson-filter');

const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

test('recurring patterns become rule lines; a quoted reply with no correction is left out', () => {
  const state = {
    recurringNegativePatterns: [
      { count: 4, text: 'thumbs-down on the reply to are you sure yes i checked', rule: null },
      { count: 3, text: 'x', rule: hybrid.ruleFromEntry({ whatWentWrong: 'Said it was checked without running anything', whatToChange: 'Run the check and paste its output before saying it is checked' }) },
      { count: 3, text: 'y', rule: hybrid.ruleFromEntry({ whatToChange: 'restart it with launchctl kickstart', lastAction: { tool: 'Bash', command: 'launchctl unload ~/Library/LaunchAgents/x.plist' } }) },
      { count: 2, text: 'z', rule: hybrid.ruleFromEntry({ whatToChange: '"yes, i checked…" thumbs-down' }) },
    ],
    preventionRules: ['"are you sure?": yes, i checked the', 'Ask before sending a message to a colleague'],
  };
  const lines = hybrid.deriveConstraints(state, 5);
  assert.deepEqual(lines, [
    'To avoid said it was checked without running anything: run the check and paste its output before saying it is checked. (seen 3x)',
    'When running `launchctl unload ~/Library/LaunchAgents/x.plist`, restart it with launchctl kickstart. (seen 3x)',
    'Rule: Ask before sending a message to a colleague.',
  ]);
  for (const line of lines) {
    assert.doesNotMatch(line, /^(?:Avoid:|["'“])/);
    assert.doesNotMatch(line, /\.\.\.$/, 'never cut mid-sentence with ...');
  }
  assert.equal(formatTrigger({ structuredRule: { trigger: { condition: 'A deploy is about to run' }, action: { description: 'Check /health first' } } }),
    'When a deploy is about to run, check /health first.');
});

function formatTrigger(entry) {
  return hybrid.formatRuleLine(hybrid.ruleFromEntry(entry));
}

test('one capture counts once, even with its attributed copies', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-count-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const rows = [1, 2, 3].map((i) => ({
    id: `fb${i}`, signal: 'negative', reviewOrigin: 'human', timestamp: new Date(now - i * 1000).toISOString(),
    context: 'unloaded the sync agent', whatWentWrong: 'unloaded the LaunchAgent that keeps sync running', whatToChange: 'restart it with kickstart', tags: ['launchagent'],
  }));
  fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), jsonl(rows));
  fs.writeFileSync(path.join(dir, 'attributed-feedback.jsonl'), jsonl(rows.flatMap((r) => [
    { ...r, id: undefined, source: 'attributed' }, { ...r, id: undefined, source: 'attributed', attributed_tool: 'Bash' },
  ])));
  const state = hybrid.buildHybridState({ feedbackDir: dir });
  assert.equal(state.recurringNegativePatterns.length, 1);
  assert.equal(state.recurringNegativePatterns[0].count, 3);
});

test('only lessons that fit the call are shown, and never more than 2', () => {
  const ctx = (toolName, toolInput) => ({ toolName, toolInput });
  const teams = 'Sent a Teams message to Jason about the status band without asking';
  const launch = 'Unloaded the LaunchAgent com.example.sync instead of restarting it with launchctl kickstart';
  const writeNotes = ctx('Write', { file_path: '/tmp/notes.txt', content: 'meeting notes for tomorrow' });
  assert.equal(filter.fitsAction(teams, writeNotes), false);
  assert.equal(filter.fitsAction(launch, writeNotes), false);
  const unload = ctx('Bash', { command: 'launchctl unload ~/Library/LaunchAgents/com.example.sync.plist' });
  assert.equal(filter.fitsAction(launch, unload), true);
  assert.equal(filter.fitsAction(teams, unload), false);

  const capped = filter.capLessonBlocks([
    '[ThumbGate] Past mistakes relevant to this action — read before proceeding:\n  • one\n    → fix one',
    '[ThumbGate] Recent mistakes (last 24h) — do NOT repeat:\n  • two\n  • three',
    '[ThumbGate] Recurring failure patterns (enforce these):\n  - four',
  ]);
  assert.equal(capped.reduce((n, b) => n + filter.countLessons(b), 0), 1);
  assert.equal(capped[0], '[ThumbGate] Past mistakes relevant to this action — read before proceeding:\n  • one\n    → fix one');
  assert.equal(capped[1], null);
  assert.equal(capped[2], null);
});

test('end to end: writing a text file gets none of the unrelated warnings; the matching call gets its lesson', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fit-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fit-work-'));
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  t.after(() => {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_AGGREGATE_ROOTS: feedbackDir, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 't'), PWD: work,
  });
  for (const key of ['INIT_CWD', 'CLAUDE_PROJECT_DIR']) delete process.env[key];
  process.chdir(work);
  const { captureFeedback } = require('../scripts/feedback-loop');
  for (let i = 0; i < 2; i += 1) {
    captureFeedback({ signal: 'down', reviewOrigin: 'human', context: `teams message to jason (${i})`, whatWentWrong: 'Sent a Teams message to Jason about the status band without asking', whatToChange: 'Draft the Teams message and ask before sending it', tags: ['teams'] });
    captureFeedback({ signal: 'down', reviewOrigin: 'human', context: `status band (${i})`, whatWentWrong: 'Status band showed stale counts after the release', whatToChange: 'Recompute the status band counts after every release', tags: ['statusband'] });
    captureFeedback({ signal: 'down', reviewOrigin: 'human', context: `launch agent (${i})`, whatWentWrong: 'Unloaded the launchctl LaunchAgent com.example.sync', whatToChange: 'Restart the LaunchAgent with launchctl kickstart instead of unloading it', tags: ['launchagent'] });
  }
  const { evaluateGateCheck } = require('../scripts/gate-check-core');
  const contextFor = async (tool_name, tool_input) => {
    const parsed = JSON.parse(await evaluateGateCheck({ tool_name, tool_input, session_id: `s-${tool_name}-${Date.now()}` }, { env: process.env }));
    return String((parsed.hookSpecificOutput || {}).additionalContext || '');
  };
  const notes = await contextFor('Write', { file_path: path.join(work, 'notes.txt'), content: 'groceries: eggs, milk' });
  assert.doesNotMatch(notes, /Teams|status band|LaunchAgent/i, notes);
  const kick = await contextFor('Bash', { command: 'launchctl kickstart -k gui/501/com.example.sync' });
  assert.match(kick, /LaunchAgent|launchctl/i, kick);
  assert.doesNotMatch(kick, /Teams|status band/i, kick);
  assert.ok(filter.countLessons(kick) <= 1, kick);
});

test('a lesson cut by the per-call cap is not marked seen, so a later call can show it', (t) => {
  const seenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-seen-'));
  t.after(() => fs.rmSync(seenDir, { recursive: true, force: true }));
  const { takeUnseenLessons } = require('../scripts/lesson-hook-relevance');
  const lessons = ['a', 'b', 'c'].map((id) => ({ id, title: `push lesson ${id}`, signal: 'negative' }));
  const first = takeUnseenLessons(lessons, { sessionId: 's1', seenDir, max: filter.MAX_LESSONS_PER_CALL });
  assert.deepEqual(first.map((l) => l.id), ['a']);
  const second = takeUnseenLessons(lessons, { sessionId: 's1', seenDir, max: filter.MAX_LESSONS_PER_CALL });
  assert.deepEqual(second.map((l) => l.id), ['b']);
  const third = takeUnseenLessons(lessons, { sessionId: 's1', seenDir, max: filter.MAX_LESSONS_PER_CALL });
  assert.deepEqual(third.map((l) => l.id), ['c']);
});
