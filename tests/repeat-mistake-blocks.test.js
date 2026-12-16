'use strict';

// Igor, 2 Dec 2026: "Turn repeated mistakes into real blocks. Mistakes it has already counted 3 or 4 times
// still have no block." Three thumbs-downs on the same command become one blocking check, even before 30 days
// of transcripts can backtest it. A measured false-block rate still keeps it a warning (law 12), and every
// demotion is logged as a false positive.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ltc = require('../scripts/lesson-to-check');

const DAY = 24 * 60 * 60 * 1000;
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
const iso = (ms) => new Date(ms).toISOString();
const BAD = 'launchctl unload ~/Library/LaunchAgents/com.example.sync.plist';

function down(id, at, command = BAD) {
  return { id, signal: 'negative', reviewOrigin: 'human', timestamp: iso(at), lastAction: { tool: 'Bash', command } };
}

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repeat-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, feedbackDir, env: { HOME: home, USERPROFILE: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts') } };
}

test('3 matching thumbs-downs produce one blocking check; 2 do not', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([down('fb1', now - 3 * DAY), down('fb2', now - 2 * DAY)]));
  const two = ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls: [], audit: [] });
  assert.equal(two.repeatEnabled, 0);
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 0, 'two repeats stay advice');

  fs.appendFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([down('fb3', now - DAY)]));
  const three = ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls: [], audit: [] });
  assert.equal(three.repeatEnabled, 1);
  const blocks = ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block');
  assert.equal(blocks.length, 1, 'one gate for the pattern, not one per thumbs-down');
  assert.ok(new RegExp(blocks[0].pattern, 'i').test(BAD));
  assert.ok(!new RegExp(blocks[0].pattern, 'i').test('launchctl list'));
  assert.match(blocks[0].message, /thumbed down `launchctl unload .*` 3 times/);
  const enabled = ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled');
  assert.equal(enabled.promotedBy, 'repeat');
  assert.equal(enabled.repeats, 3);
});

test('a measured false-block rate keeps a repeated mistake a warning (law 12)', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
    down('fb1', now - 9 * DAY), down('fb2', now - 8 * DAY), down('fb3', now - 7 * DAY),
  ]));
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: now - (i % 20 + 1) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 10; i += 1) calls.push({ at: now - (i + 1) * DAY / 2, command: BAD }); // let through 10 times
  const summary = ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls, audit: [] });
  assert.equal(summary.repeatEnabled, 0);
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 0);
});

test('a repeat block that later history proves noisy is demoted and logged as a false positive', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
    down('fb1', now - 9 * DAY), down('fb2', now - 8 * DAY), down('fb3', now - 7 * DAY),
  ]));
  ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls: [], audit: [] });
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 1);

  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: now - (i % 20 + 1) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 10; i += 1) calls.push({ at: now - (i + 1) * DAY / 2, command: BAD });
  const later = ltc.runLessonToCheck({ env, stores: [feedbackDir], now: now + 1000, calls, audit: [] });
  assert.equal(later.demoted, 1);
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 0);
  const [fp] = ltc.loadFalsePositives(feedbackDir);
  assert.equal(fp.promotedBy, 'repeat');
  assert.match(fp.reason, /would have blocked 10 of 10/);
});

test('a prose-only thumbs-down never becomes a block, however often it repeats', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([1, 2, 3, 4].map((i) => (
    { id: `p${i}`, signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - i * DAY), context: 'claimed it was done without checking' }
  ))));
  const summary = ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls: [], audit: [] });
  assert.equal(summary.noCommand, 4);
  assert.equal(ltc.gatesFromChecks(feedbackDir).length, 0);
});

function captureSandbox(t) {
  const { home, feedbackDir } = sandbox(t);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repeat-work-'));
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  t.after(() => {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(work, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts'), THUMBGATE_AGGREGATE_ROOTS: feedbackDir, PWD: work,
  });
  // CI passes a real THUMBGATE_API_KEY secret, which makes the run Pro and lifts the free-tier gate limit this file tests.
  for (const key of Object.keys(process.env)) if (/^THUMBGATE_(STRICT|GOVERNANCE|HARD_BLOCK|API_KEY|LICENSE|PRO_MODE)/.test(key) || ['INIT_CWD', 'CLAUDE_PROJECT_DIR'].includes(key)) delete process.env[key];
  process.chdir(work);
  return { feedbackDir, work };
}

async function decision(toolName, toolInput) {
  const { evaluateGateCheck } = require(path.join(ROOT, 'scripts', 'gate-check-core'));
  const parsed = JSON.parse(await evaluateGateCheck({ tool_name: toolName, tool_input: toolInput }, { env: process.env }));
  return { deny: (parsed.hookSpecificOutput || {}).permissionDecision === 'deny', text: JSON.stringify(parsed) };
}

test('a thumbs-down on a command says it is blocked now instead of "advice only", and it is (THUMBGATE_THUMBS_DOWN_BLOCKS=1)', async (t) => {
  captureSandbox(t);
  process.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
  t.after(() => { delete process.env.THUMBGATE_THUMBS_DOWN_BLOCKS; });
  const { captureFeedback } = require('../scripts/feedback-loop');
  const res = captureFeedback({
    signal: 'down', reviewOrigin: 'human', context: 'you unloaded the sync agent again',
    whatWentWrong: 'unloaded the LaunchAgent that keeps sync running', whatToChange: 'restart it with kickstart instead',
    lastAction: { tool: 'Bash', command: BAD },
  });
  assert.equal(res.enforcement && res.enforcement.blocking, true, res.message);
  assert.doesNotMatch(res.message, /advice only/i);
  assert.match(res.message, /blocked from now on|now blocks it/);
  assert.equal((await decision('Bash', { command: BAD })).deny, true);
  assert.equal((await decision('Bash', { command: 'launchctl list' })).deny, false);
});

test('by default a thumbs-down on a command says truthfully that it warns, and it is not refused', async (t) => {
  captureSandbox(t);
  delete process.env.THUMBGATE_THUMBS_DOWN_BLOCKS;
  const { captureFeedback } = require('../scripts/feedback-loop');
  const res = captureFeedback({
    signal: 'down', reviewOrigin: 'human', context: 'you unloaded the sync agent again',
    whatWentWrong: 'unloaded the LaunchAgent that keeps sync running', whatToChange: 'restart it with kickstart instead',
    lastAction: { tool: 'Bash', command: BAD },
  });
  assert.equal(res.enforcement && res.enforcement.blocking, false, res.message);
  assert.doesNotMatch(res.message, /blocked from now on/);
  assert.match(res.message, /not refused/);
  assert.equal((await decision('Bash', { command: BAD })).deny, false);
});

test('end to end: 3 thumbs-downs on the same tool and file become one block; the capture counts up to it', async (t) => {
  const { work } = captureSandbox(t);
  const target = path.join(work, 'status-band.json');
  const { captureFeedback } = require('../scripts/feedback-loop');
  const capture = (n) => captureFeedback({
    signal: 'down', reviewOrigin: 'human', context: `you overwrote the status band config again (${n})`,
    whatWentWrong: 'overwrote the status band config', whatToChange: 'edit only the one key that changed',
    lastAction: { tool: 'Write', file: target },
  });
  assert.match(capture(1).message, /1 of 3 thumbs-downs; at 3 it becomes a block/);
  assert.match(capture(2).message, /2 of 3 thumbs-downs/);
  assert.equal((await decision('Write', { file_path: target, content: '{}' })).deny, false, 'two is still advice');
  const third = capture(3);
  assert.equal(third.enforcement && third.enforcement.blocking, true, third.message);
  assert.match(third.message, /thumbed down 3 times, so ThumbGate now blocks it/);
  const write = await decision('Write', { file_path: target, content: '{}' });
  assert.equal(write.deny, true, write.text);
  assert.equal((await decision('Write', { file_path: path.join(work, 'notes.txt'), content: 'x' })).deny, false, 'another file is untouched');
  assert.equal((await decision('Read', { file_path: target })).deny, false, 'another tool is untouched');
});

// Codex review on #5578: three ways a block could be claimed or kept that the evidence does not support.
test('a fast run without transcripts keeps an earlier measured rejection', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
    down('fb1', now - 9 * DAY), down('fb2', now - 8 * DAY), down('fb3', now - 7 * DAY),
  ]));
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: now - (i % 20 + 1) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 10; i += 1) calls.push({ at: now - (i + 1) * DAY / 2, command: BAD });
  ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls, audit: [] });
  const fast = ltc.runLessonToCheck({ env, stores: [feedbackDir], now: now + 1000, calls: [], audit: [] });
  assert.equal(fast.repeatEnabled, 0);
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 0);
});

test('an override demotes every check on the pattern, so no sibling takes over the block', (t) => {
  const { feedbackDir, env } = sandbox(t);
  const now = Date.now();
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
    down('fb1', now - 9 * DAY), down('fb2', now - 8 * DAY), down('fb3', now - 7 * DAY),
  ]));
  ltc.runLessonToCheck({ env, stores: [feedbackDir], now, calls: [], audit: [] });
  const live = ltc.loadChecks(feedbackDir).checks.find((c) => c.status === 'enabled');
  const at = now + 1000;
  const audit = [
    { at, decision: 'deny', gateId: live.id, toolInput: { command: BAD } },
    { at: at + 1000, decision: 'override', override: { gateId: live.id } },
  ];
  const later = ltc.runLessonToCheck({ env, stores: [feedbackDir], now: at + 5000, calls: [], audit });
  assert.equal(later.demoted, 1);
  assert.equal(later.repeatEnabled, 0);
  assert.equal(ltc.gatesFromChecks(feedbackDir).filter((g) => g.action === 'block').length, 0);
  assert.ok(ltc.loadChecks(feedbackDir).checks.every((c) => c.status === 'warn' && c.demotedAt));
});

test('the capture does not promise a block the free-tier gate limit leaves unenforced', async (t) => {
  const { work } = captureSandbox(t);
  const { captureFeedback } = require('../scripts/feedback-loop');
  for (const cmd of ['npm publish --access public', 'railway up --detach --service web', 'terraform apply -auto-approve -target x', 'gh release delete v1.0.0 --yes']) {
    captureFeedback({ signal: 'down', reviewOrigin: 'human', context: `bad ${cmd}`, whatWentWrong: `ran ${cmd}`, lastAction: { tool: 'Bash', command: cmd } });
  }
  const target = path.join(work, 'status-band.json');
  let res;
  for (let n = 1; n <= 3; n += 1) {
    res = captureFeedback({ signal: 'down', reviewOrigin: 'human', context: `overwrote it (${n})`, whatWentWrong: 'overwrote the status band config', lastAction: { tool: 'Write', file: target } });
  }
  const write = await decision('Write', { file_path: target, content: '{}' });
  assert.equal(write.deny, false, 'four learned command gates fill the free tier, so the Write check is not loaded');
  assert.equal(res.enforcement.blocking, false, res.message);
  assert.match(res.message, /not enforced yet: the free plan's limit/);
});
