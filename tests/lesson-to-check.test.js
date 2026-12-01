'use strict';

// Bar 2 of the proof scorecard (Igor, 1 Dec 2026): a thumbs-down becomes a check automatically. The check is
// backtested on 30 days of transcripts and blocks only below 2% false blocks; above that it warns and says why.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ltc = require('../scripts/lesson-to-check');

const DAY = 24 * 60 * 60 * 1000;
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

test('the drafted pattern matches the mistake, chained or not, and nothing broader', () => {
  const re = new RegExp(ltc.draftPattern('npm publish --access public'), 'i');
  assert.ok(re.test('npm publish --access public'));
  assert.ok(re.test('npm run build && npm publish --access public --tag next'));
  assert.ok(!re.test('npm publish --dry-run'));
  assert.ok(!re.test('echo npm publish --access public-ish'));
  assert.equal(ltc.draftPattern('ls'), null);
});

test('backtest: the thumbed-down call is a catch, every other match is a false block', () => {
  const now = Date.now();
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: now - (i + 2) * DAY, command: `git status ${i}` });
  calls.push({ at: now - 5 * DAY, command: 'npm publish --access public' });
  const downs = [{ at: now - 5 * DAY + 60 * 1000, lastAction: { command: 'npm publish --access public' } }];
  const pattern = ltc.draftPattern('npm publish --access public');
  const clean = ltc.backtest(pattern, { calls, downs });
  assert.deepEqual([clean.matches, clean.caught, clean.falseBlocks], [1, 1, 0]);
  assert.equal(ltc.decide(clean).status, 'enabled');

  calls.push({ at: now - 3 * DAY, command: 'npm publish --access public' }); // the person let this one through
  const noisy = ltc.backtest(pattern, { calls, downs });
  assert.equal(noisy.falseBlocks, 1);
  assert.equal(ltc.decide(noisy).status, 'warn');
  assert.match(ltc.decide(noisy).reason, /1 of 2 matching calls/);

  assert.equal(ltc.decide(ltc.backtest(pattern, { calls: calls.slice(-2), downs })).status, 'warn', 'too little history to prove it');

  const unseen = ltc.backtest(pattern, { calls: calls.filter((c) => !c.command.startsWith('npm')), downs });
  assert.equal(unseen.matches, 0);
  assert.equal(ltc.decide(unseen).status, 'warn', 'no matching call means no evidence, so no block');
});

test('end to end: a backtested check blocks the repeat, an unproven one only warns, an override demotes it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ltc-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ltc-work-'));
  const feedbackDir = path.join(home, 'feedback');
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  try {
    fs.mkdirSync(feedbackDir, { recursive: true });
    Object.assign(process.env, {
      HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1',
      THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts'), THUMBGATE_AGGREGATE_ROOTS: feedbackDir,
    });
    for (const key of Object.keys(process.env)) if (/^THUMBGATE_(STRICT|GOVERNANCE|HARD_BLOCK)/.test(key)) delete process.env[key];
    process.chdir(work);

    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
      { id: 'fb_pub', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - 5 * DAY + 60000), lastAction: { command: 'npm publish --access public' } },
      { id: 'fb_dep', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - 4 * DAY + 60000), lastAction: { command: 'railway up --detach' } },
      { id: 'fb_prose', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - DAY), context: 'claimed done without checking' },
    ]));
    const tdir = path.join(home, 'transcripts', 'proj');
    fs.mkdirSync(tdir, { recursive: true });
    const lines = [];
    const call = (at, command, i) => lines.push({ type: 'assistant', sessionId: 's', timestamp: iso(at), message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } });
    for (let i = 0; i < 60; i += 1) call(now - (i % 20 + 1) * DAY, `git log -${i}`, i);
    call(now - 5 * DAY, 'npm publish --access public', 100);
    call(now - 4 * DAY, 'railway up --detach', 101);
    call(now - 2 * DAY, 'railway up --detach', 102); // let through later: railway check must not block
    fs.writeFileSync(path.join(tdir, 's.jsonl'), jsonl(lines));

    const summary = ltc.runLessonToCheck({ stores: [feedbackDir], now });
    assert.deepEqual([summary.thumbsDown, summary.noCommand, summary.drafted, summary.enabled, summary.warn], [3, 1, 2, 1, 1]);
    const checks = ltc.loadChecks(feedbackDir).checks;
    assert.equal(checks.find((c) => c.feedbackId === 'fb_pub').status, 'enabled');
    assert.equal(checks.find((c) => c.feedbackId === 'fb_dep').status, 'warn');

    const { evaluateGateCheck } = require(path.join(ROOT, 'scripts', 'gate-check-core'));
    const verdict = async (command) => {
      const parsed = JSON.parse(await evaluateGateCheck({ tool_name: 'Bash', tool_input: { command } }, { env: process.env }));
      const hso = parsed.hookSpecificOutput || {};
      return { denied: parsed.decision === 'block' || hso.permissionDecision === 'deny', text: JSON.stringify(parsed) };
    };
    const pub = await verdict('npm publish --access public');
    assert.equal(pub.denied, true, pub.text);
    const dep = await verdict('railway up --detach');
    assert.equal(dep.denied, false, 'an unproven check warns only');
    assert.equal((await verdict('npm publish --dry-run')).denied, false);

    // A real override after enabling demotes the check on the next run.
    const pubCheck = checks.find((c) => c.feedbackId === 'fb_pub');
    fs.writeFileSync(path.join(feedbackDir, 'audit-trail.jsonl'), jsonl([
      { id: 'a1', timestamp: iso(Date.now() + 1000), decision: 'deny', gateId: pubCheck.id, sessionId: 's9', toolInput: { command: 'npm publish --access public' } },
      { id: 'a2', timestamp: iso(Date.now() + 2000), decision: 'override', sessionId: 's9', override: { gateId: pubCheck.id } },
    ]));
    const again = ltc.runLessonToCheck({ stores: [feedbackDir], now: Date.now() + 5000 });
    assert.equal(again.demoted, 1);
    assert.equal(ltc.loadChecks(feedbackDir).checks.find((c) => c.feedbackId === 'fb_pub').status, 'warn');
  } finally {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
