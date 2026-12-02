'use strict';

// Guards the pricing claims in the skill files that ship to users against
// the limits the code actually enforces (scripts/rate-limiter.js) and against
// retired or non-self-serve offers. Fails on stale tier tables, a Team seat
// price, and the old Railway host links.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FREE_TIER_LIMITS, FREE_TIER_MAX_GATES, TRIAL_DAYS } = require('../scripts/rate-limiter');

const ROOT = path.join(__dirname, '..');
const SKILLS = [
  'skills/thumbgate/SKILL.md',
  '.claude/skills/thumbgate/SKILL.md',
  'skills/verify-pricing-surfaces/SKILL.md',
];
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

for (const rel of SKILLS) {
  test(`${rel} has no per-seat Team price (Team is a request-only pilot)`, () => {
    assert.doesNotMatch(read(rel), /\$49\s*\/\s*seat/i);
  });
  test(`${rel} does not link the old Railway host (analytics site_id strings are not links)`, () => {
    assert.doesNotMatch(read(rel), /https?:\/\/thumbgate-production\.up\.railway\.app/);
  });
}

test('skills/thumbgate/SKILL.md tier table matches enforced free-tier limits', () => {
  const text = read('skills/thumbgate/SKILL.md');
  const cap = FREE_TIER_LIMITS.capture_feedback;
  // Since #5543 free installs keep recording thumbs (lifetime: Infinity), so the
  // table states only the daily cap; a finite lifetime must be stated too.
  const capturePhrase = Number.isFinite(cap.lifetime)
    ? `${cap.daily} a day, ${cap.lifetime} in total(?!\\d)`
    : `${cap.daily} a day(?!, \\d+ in total)`;
  assert.match(
    text,
    new RegExp(`(?<!\\d)${capturePhrase}`),
    'free capture limit must match capture_feedback in rate-limiter.js',
  );
  assert.match(
    text,
    new RegExp(`\\|\\s*Learned rules that stay active\\s*\\|\\s*${FREE_TIER_MAX_GATES}\\s*\\|`),
    'free active-rule cap must match FREE_TIER_MAX_GATES',
  );
  assert.match(text, new RegExp(`(?<!\\d)${TRIAL_DAYS}-day Pro trial`));
  assert.doesNotMatch(text, /\|\s*Team\s*\|/, 'no self-serve Team column');
  assert.doesNotMatch(text, /\b5\/day\b/, 'lesson search is Pro only, not 5/day');
});

test('lesson search stays Pro-only in code, as the skill table says', () => {
  assert.equal(FREE_TIER_LIMITS.search_lessons.daily, 0);
  assert.equal(FREE_TIER_LIMITS.recall.daily, 0);
});
