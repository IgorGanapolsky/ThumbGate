'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

// Field report, 9 Dec 2026 (Claude Enterprise): a thumb an agent logged with `thumbgate capture` was stored as if the
// person gave it, so the two could not be told apart, and the person's 11:25 thumbs-down and the agent's 11:29 row
// may have been the same event counted twice.
const { actorForShell, findNearDuplicate, sourceLabel } = require('../scripts/feedback-actor');
const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

const tty = { isTTY: true };
const pipe = { isTTY: false };

test('a shell that is not the person\'s terminal is an agent, with its identity', () => {
  const agent = actorForShell({ env: { THUMBGATE_AGENT_ID: 'claude-enterprise-1', CLAUDE_CODE_SESSION_ID: 'sess-9' }, stdin: pipe, stdout: pipe });
  assert.equal(agent.actor, 'agent');
  assert.equal(agent.agentIdentity.agent_id, 'claude-enterprise-1');
  assert.equal(agent.agentIdentity.session_id, 'sess-9');
  assert.equal(agent.agentIdentity.verified, false);
  assert.equal(actorForShell({ env: { CLAUDECODE: '1' }, stdin: tty, stdout: tty }).actor, 'agent');
  assert.equal(actorForShell({ env: {}, stdin: tty, stdout: tty }).actor, 'human');
  // A script the person runs has no terminal; it can declare itself.
  assert.equal(actorForShell({ env: { THUMBGATE_CAPTURE_ACTOR: 'human' }, stdin: pipe, stdout: pipe }).actor, 'human');
});

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-actor-'));
  return { dir, env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_RATE_LIMIT: '1', HOME: dir } };
}
const rows = (dir) => fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('the capture command run by an agent stores an agent row that is not counted as the person\'s', () => {
  const { dir, env } = freshStore();
  try {
    const run = cp.spawnSync(process.execPath, [CLI, 'capture', '--feedback=up', '--context=agent says the build passed', '--what-worked=ran the tests first'],
      { cwd: dir, env: { ...env, CLAUDECODE: '1', THUMBGATE_AGENT_ID: 'claude-enterprise-1' }, encoding: 'utf8', input: '' });
    assert.match(run.stdout, /Source\s+: agent/);
    const [row] = rows(dir);
    assert.equal(row.actor, 'agent');
    assert.equal(row.reviewOrigin, 'automated');
    assert.equal(row.agentIdentity.agent_id, 'claude-enterprise-1');
    const { isCountedHumanFeedback } = require('../scripts/human-feedback');
    assert.equal(isCountedHumanFeedback(row), false, 'an agent thumb does not inflate the person\'s count');
    assert.equal(sourceLabel(row), 'agent claude-enterprise-1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an agent logging a thumb the person already gave is not counted twice', () => {
  const { dir } = freshStore();
  const prev = { dir: process.env.THUMBGATE_FEEDBACK_DIR, rl: process.env.THUMBGATE_NO_RATE_LIMIT };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  try {
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    const { captureFeedback } = require('../scripts/feedback-loop');
    const human = captureFeedback({ signal: 'down', context: 'wrong command again', whatWentWrong: 'ran the wrong command', whatToChange: 'check first', reviewOrigin: 'human', actor: 'human', cwd: dir });
    assert.equal(human.accepted, true);
    const agent = captureFeedback({ signal: 'down', context: 'wrong command again', whatWentWrong: 'ran the wrong command', reviewOrigin: 'automated', actor: 'agent', cwd: dir });
    assert.equal(agent.accepted, false);
    assert.equal(agent.duplicateOf, human.feedbackEvent.id);
    assert.match(agent.reason, /not counted twice/);
    assert.equal(rows(dir).length, 1, 'only the person\'s row is in the log');
    // A thumb of the other sign is a different event.
    const up = captureFeedback({ signal: 'up', context: 'good', whatWorked: 'tests first', reviewOrigin: 'automated', actor: 'agent', cwd: dir });
    assert.equal(up.accepted, true);
  } finally {
    for (const [k, v] of [['THUMBGATE_FEEDBACK_DIR', prev.dir], ['THUMBGATE_NO_RATE_LIMIT', prev.rl]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('near-duplicate lookup only matches the person\'s own recent thumb of the same sign and project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dupe-'));
  try {
    const log = path.join(dir, 'feedback-log.jsonl');
    const now = Date.parse('2026-12-09T11:30:00Z');
    const mk = (o) => JSON.stringify({ id: 'fb_x', signal: 'negative', reviewOrigin: 'human', timestamp: '2026-12-09T11:25:00Z', scope: { projectId: 'proj-a' }, ...o });
    fs.writeFileSync(log, [mk({ id: 'fb_old', timestamp: '2026-12-09T09:00:00Z' }), mk({ id: 'fb_other_project', scope: { projectId: 'proj-b' } }), mk({ id: 'fb_agent', actor: 'agent', reviewOrigin: 'automated' })].join('\n') + '\n');
    assert.equal(findNearDuplicate(log, { signal: 'negative', projectId: 'proj-a', now }), null);
    fs.appendFileSync(log, mk({ id: 'fb_mine' }) + '\n');
    const hit = findNearDuplicate(log, { signal: 'negative', projectId: 'proj-a', now });
    assert.equal(hit.id, 'fb_mine');
    assert.equal(hit.minutesAgo, 5);
    assert.equal(findNearDuplicate(log, { signal: 'positive', projectId: 'proj-a', now }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an agent follow-up enriches a bare human thumb with a reusable lesson without double-counting', () => {
  const { dir } = freshStore();
  const prev = { dir: process.env.THUMBGATE_FEEDBACK_DIR, rl: process.env.THUMBGATE_NO_RATE_LIMIT };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  try {
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    const { captureFeedback } = require('../scripts/feedback-loop');
    const { getFeedbackPaths } = require('../scripts/feedback-paths');
    // Hook records a bare human thumbs-down (no reusable memory yet).
    const human = captureFeedback({
      signal: 'down',
      context: 'thumbs down',
      reviewOrigin: 'human',
      actor: 'human',
      sessionId: 'sess-enrich-1',
      cwd: dir,
    });
    assert.equal(human.accepted, true);
    assert.equal(human.promoted, false);
    assert.equal(rows(dir).length, 1);

    // Seconds later, the agent captures the real lesson for that same thumb.
    const enriched = captureFeedback({
      signal: 'down',
      context: 'thumbs down',
      whatWentWrong: 'Claimed the API restart failed when only the stale PID check returned exit 1',
      whatToChange: 'Verify the health endpoint before reporting a restart failure',
      reviewOrigin: 'automated',
      actor: 'agent',
      sessionId: 'sess-enrich-1',
      cwd: dir,
    });
    assert.equal(enriched.accepted, true);
    assert.equal(enriched.promoted, true);
    assert.equal(enriched.enriched, true);
    assert.equal(enriched.duplicateOf, human.feedbackEvent.id);
    assert.equal(enriched.memoryRecord.sourceFeedbackId, human.feedbackEvent.id);
    assert.equal(enriched.memoryRecord.enrichedFromFeedbackId, human.feedbackEvent.id);
    assert.equal(rows(dir).length, 1, 'enrichment must not append a duplicate feedback-log row');
    const { SUMMARY_PATH } = getFeedbackPaths({ feedbackDir: dir });
    const summary = JSON.parse(fs.readFileSync(SUMMARY_PATH, 'utf8'));
    assert.equal(summary.total, 1, 'human thumb is counted once');
    assert.equal(summary.negative, 1);
    assert.equal(summary.accepted, 1);
    assert.equal(summary.rejected, 0);

    // Once enriched, a repeat agent capture for the same thumb is cleanly rejected as a duplicate.
    const repeat = captureFeedback({
      signal: 'down',
      context: 'thumbs down',
      whatWentWrong: 'Repeated capture for same thumb',
      whatToChange: 'Skip duplicate',
      reviewOrigin: 'automated',
      actor: 'agent',
      sessionId: 'sess-enrich-1',
      cwd: dir,
    });
    assert.equal(repeat.accepted, false);
    assert.equal(repeat.duplicateOf, human.feedbackEvent.id);
    assert.equal(rows(dir).length, 1);
  } finally {
    for (const [k, v] of [['THUMBGATE_FEEDBACK_DIR', prev.dir], ['THUMBGATE_NO_RATE_LIMIT', prev.rl]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[require.resolve('../scripts/feedback-loop')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sourceLabel names the actor, falling back to the review origin on older rows', () => {
  assert.equal(sourceLabel({ actor: 'human', reviewOrigin: 'human' }), 'human');
  assert.equal(sourceLabel({ actor: 'agent' }), 'agent');
  assert.equal(sourceLabel({ reviewOrigin: 'automated' }), 'automated');
  assert.equal(sourceLabel({ reviewOrigin: 'human' }), 'human');
});
