'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  BEHAVIOR_TAXONOMY,
  classifyBehaviorTags,
  scoreBehaviorTags,
  formatSessionBehaviorContext,
  shouldMuteAdvisoryWarning,
  findPromotionCandidates,
  computeLoopScorecard,
} = require('../scripts/behavior-tag-loop');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-20T20:00:00Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

test('fixed 30-tag taxonomy classifies Kiro example accurately', () => {
  assert.equal(BEHAVIOR_TAXONOMY.length, 30);
  const tags = classifyBehaviorTags({
    signal: 'up',
    context: 'measured before claiming, gave exact numbers 24/24 passed, named the side effect, short reply',
  });
  assert.deepEqual(tags, ['measured-before-claiming', 'gave-numbers', 'named-side-effect', 'short-reply']);
});

test('decayed scoring weights explicit up (+1.0), explicit down (-1.5), weak (0.25x), ignores agent self-thumbs, expires after 60d', () => {
  const entries = [
    // 3 explicit ups on measured-before-claiming (recent)
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(0), behaviorTags: ['measured-before-claiming'], context: 'measured 24/24' },
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(1), behaviorTags: ['measured-before-claiming'], context: 'verified health 200' },
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(2), behaviorTags: ['measured-before-claiming'], context: 'ran npm pack dry-run' },
    // 3 explicit downs on asked-a-question (recent)
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(0), behaviorTags: ['asked-a-question'], context: 'stop asking routine questions' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(1), behaviorTags: ['asked-a-question'], context: 'asked instead of acting' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(2), behaviorTags: ['asked-a-question'], context: 'menu of options' },
    // Guardrail 1: agent self-thumbs and automated rows must be ignored
    { reviewOrigin: 'human', actor: 'agent', signal: 'up', timestamp: iso(0), behaviorTags: ['short-reply'], context: 'self praise' },
    { reviewOrigin: 'automated', signal: 'up', timestamp: iso(0), behaviorTags: ['short-reply'], context: 'auto' },
    { reviewOrigin: 'human', tags: ['claude-history-sync'], signal: 'up', timestamp: iso(0), behaviorTags: ['short-reply'], context: 'scraped' },
    // Step 7: stale >60 days decays to 0 and drops off session list
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(70), behaviorTags: ['long-verbose-reply'], context: 'old 1' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(68), behaviorTags: ['long-verbose-reply'], context: 'old 2' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(65), behaviorTags: ['long-verbose-reply'], context: 'old 3' },
  ];
  const scored = scoreBehaviorTags(entries, { now: NOW });
  const measured = scored.find((r) => r.tag === 'measured-before-claiming');
  const asked = scored.find((r) => r.tag === 'asked-a-question');
  const stale = scored.find((r) => r.tag === 'long-verbose-reply');
  const selfPraise = scored.find((r) => r.tag === 'short-reply');

  assert.equal(selfPraise, undefined, 'agent/automated/history-sync rows must never score');
  assert.ok(measured.score > 2.8 && measured.score <= 3.0);
  assert.ok(asked.score < -4.2 && asked.score >= -4.5, 'thumbs-down weighs 1.5x thumbs-up');
  assert.equal(stale.expired, true);
  assert.equal(stale.score, 0);
  assert.equal(stale.eligibleForSession, false);

  const lines = formatSessionBehaviorContext(scored);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Keep doing \[measured-before-claiming\]/);
  assert.match(lines[1], /^Stop doing \[asked-a-question\]/);
});

test('positive warning suppression NEVER weakens hard security gates and promotion drafts require Igor approval', () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({
    reviewOrigin: 'human',
    signal: 'up',
    timestamp: iso(i),
    behaviorTags: ['measured-before-claiming'],
    context: `measured check ${i}`,
  }));
  const scored = scoreBehaviorTags(entries, { now: NOW });
  assert.equal(shouldMuteAdvisoryWarning({ tag: 'measured-before-claiming', gateId: 'advisory-note', scored }), true);
  for (const hardGate of ['secret-exfiltration', 'force-push', 'tg-sec-persistence', 'self-protect-config', 'outbound-email-send', 'financial-control']) {
    assert.equal(shouldMuteAdvisoryWarning({ tag: 'measured-before-claiming', gateId: hardGate, scored }), false, hardGate);
  }
  const candidates = findPromotionCandidates(scored);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].tier, 'draft');
  assert.equal(candidates[0].approved, false);
  assert.match(candidates[0].command, /^kb add --tier draft --tag measured-before-claiming/);
});

test('100-point loop scorecard exits 0 only when every bar is met', () => {
  const entries = [
    // Prior 2 weeks: 1 up, 2 down (33% up)
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(20), behaviorTags: ['gave-numbers'], context: 'numbers' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(19), behaviorTags: ['asked-a-question'], context: 'asked' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(18), behaviorTags: ['asked-a-question'], context: 'asked' },
    // Recent 2 weeks: 3 up, 1 down (75% up -> rising!)
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(3), behaviorTags: ['gave-numbers'], context: 'numbers 1' },
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(2), behaviorTags: ['gave-numbers'], context: 'numbers 2' },
    { reviewOrigin: 'human', signal: 'up', timestamp: iso(1), behaviorTags: ['gave-numbers'], context: 'numbers 3' },
    { reviewOrigin: 'human', signal: 'down', timestamp: iso(1), behaviorTags: ['asked-a-question'], context: 'asked' },
  ];
  const partial = computeLoopScorecard(entries, { now: NOW });
  assert.equal(partial.score, 85, 'without weekly hold-out replay, max is 85/100');
  assert.equal(partial.exitCode, 1);

  const perfect = computeLoopScorecard(entries, { now: NOW, holdoutHitRate: 0.72 });
  assert.equal(perfect.score, 100);
  assert.equal(perfect.exitCode, 0);
});

test('session-start surfaces <=5 behavior-tag lines from feedback-log.jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-beh-sess-'));
  const fb = path.join(dir, '.thumbgate');
  fs.mkdirSync(fb, { recursive: true });
  const rows = [
    { reviewOrigin: 'human', signal: 'up', timestamp: new Date().toISOString(), behaviorTags: ['measured-before-claiming'], context: 'checked live output' },
    { reviewOrigin: 'human', signal: 'up', timestamp: new Date().toISOString(), behaviorTags: ['measured-before-claiming'], context: 'verified sha' },
    { reviewOrigin: 'human', signal: 'up', timestamp: new Date().toISOString(), behaviorTags: ['measured-before-claiming'], context: 'ran tests' },
  ];
  fs.writeFileSync(path.join(fb, 'feedback-log.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'session-start'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, HOME: dir, THUMBGATE_FEEDBACK_DIR: fb, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0', THUMBGATE_SELF_IMPROVE: '0', THUMBGATE_FORESIGHT: '0' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Keep doing \[measured-before-claiming\]/);
});
