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

test('revise: a draft that fails only on false blocks is narrowed and re-verified on the same replay', () => {
  // Generate-verify-revise, after Zeng, Assis & Wang (EMNLP 2026), Sec. 3.1.
  const bad = 'railway up --service web --environment production --detach';
  assert.equal(ltc.revisionCandidates(bad).length, 3, 'one candidate per word past the 4-word key');
  assert.equal(ltc.revisionCandidates('a b c d e f g h i j k').length, ltc.MAX_PATTERN_WORDS - 4, 'capped');
  assert.deepEqual(ltc.revisionCandidates('git commit -m "x y"'), [], 'stops at a quoted argument');
  assert.deepEqual(ltc.revisionCandidates('npm publish --access public'), [], 'nothing past the key');

  const now = Date.now();
  const calls = [];
  for (let i = 0; i < 60; i += 1) calls.push({ at: now - (i + 2) * DAY, command: `git status ${i}` });
  for (let i = 0; i < 5; i += 1) calls.push({ at: now - (i + 10) * DAY, command: 'railway up --service web --environment staging --detach' });
  calls.push({ at: now - 5 * DAY, command: bad });
  const downs = [{ at: now - 5 * DAY + 60 * 1000, lastAction: { command: bad } }];
  const replay = { calls, downs };

  const draft = ltc.backtest(ltc.draftPattern(bad), replay);
  assert.deepEqual([draft.matches, draft.caught, draft.falseBlocks], [6, 1, 5]);
  assert.equal(draft.skill, -4, 'blocking the wide draft does more harm than no check');
  assert.equal(ltc.decide(draft).status, 'warn');

  const revision = ltc.revise(bad, replay);
  const re = new RegExp(revision.pattern, 'i');
  assert.ok(re.test(bad));
  assert.ok(!re.test('railway up --service web --environment staging --detach'));
  assert.deepEqual([revision.result.caught, revision.result.falseBlocks, revision.result.skill], [1, 0, 1]);
  assert.equal(revision.tried, 2, 'the broadest passing candidate wins');

  // The same command let through cannot be separated by narrowing: no revision, stays a warning.
  const same = { calls: [...calls, { at: now - 3 * DAY, command: bad }], downs };
  assert.equal(ltc.revise(bad, same).pattern, null);
});

test('runLessonToCheck narrows a noisy draft, enables it, and keeps the wide draft as a warning', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ltc-rev-'));
  try {
    const feedbackDir = path.join(home, 'feedback');
    const tdir = path.join(home, 'transcripts', 'proj');
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.mkdirSync(tdir, { recursive: true });
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const bad = 'railway up --service web --environment production --detach';
    fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
      { id: 'fb_prod', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - 5 * DAY + 60000), lastAction: { command: bad } },
    ]));
    const lines = [];
    const call = (at, command, i) => lines.push({ type: 'assistant', sessionId: 's', timestamp: iso(at), message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } });
    for (let i = 0; i < 60; i += 1) call(now - (i % 20 + 1) * DAY, `git log -${i}`, i);
    for (let i = 0; i < 5; i += 1) call(now - (i + 8) * DAY, 'railway up --service web --environment staging --detach', 100 + i);
    call(now - 5 * DAY, bad, 200);
    fs.writeFileSync(path.join(tdir, 's.jsonl'), jsonl(lines));

    const env = { HOME: home, USERPROFILE: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts') };
    const summary = ltc.runLessonToCheck({ env, stores: [feedbackDir], now });
    assert.deepEqual([summary.drafted, summary.revised, summary.enabled], [1, 1, 1]);
    const [check] = ltc.loadChecks(feedbackDir).checks;
    assert.equal(check.status, 'enabled');
    assert.equal(check.warnPattern, ltc.draftPattern(bad));
    assert.match(check.reason, /^narrowed: the draft would have blocked 5 of 6/);
    assert.ok(new RegExp(check.pattern, 'i').test(bad));
    assert.ok(!new RegExp(check.pattern, 'i').test('railway up --service web --environment staging --detach'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a revised check blocks the narrow pattern and still warns on the wide draft', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ltc-wide-'));
  try {
    ltc.saveChecks(dir, { version: 1, checks: [
      { id: 'lesson-x', feedbackId: 'fb', pattern: 'narrow', warnPattern: 'wide', status: 'enabled' },
      { id: 'lesson-y', feedbackId: 'fb2', pattern: 'other', status: 'enabled' },
    ] });
    const gates = ltc.gatesFromChecks(dir);
    // The companion warning comes last so a free-tier cap never drops another lesson's check for it.
    assert.deepEqual(gates.map((g) => [g.id, g.pattern, g.action, g.proven]), [
      ['lesson-x', 'narrow', 'block', true],
      ['lesson-y', 'other', 'block', true],
      ['lesson-x-wide', 'wide', 'warn', false],
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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

test('19 Dec 2026 finding 5: reply/decision mistake and read-wrapper commands never become a tool enforcement key', () => {
  const replyMistake = {
    signal: 'negative',
    whatWentWrong: 'Asked the user to paste the image instead of reading it directly.',
    whatToChange: 'Do not ask the person to do a manual step when the file is already on disk.',
    lastAction: { tool: 'Bash', command: 'tcc-read find ~/desktop --name "*.png"' },
  };
  assert.equal(ltc.isReplyDecisionMistake(replyMistake), true);
  assert.equal(ltc.isReadOnlyDown(replyMistake), true);
  assert.equal(ltc.actionKeyOf(replyMistake), null);

  // A genuine bad command explicitly named in whatWentWrong still gets a key.
  const realBadCmd = {
    signal: 'negative',
    whatWentWrong: 'Ran deploy-prod without staging verification.',
    lastAction: { tool: 'Bash', command: 'deploy-prod --force' },
  };
  assert.equal(ltc.isReplyDecisionMistake(realBadCmd), false);
  assert.equal(ltc.actionKeyOf(realBadCmd), 'deploy-prod --force');
});
