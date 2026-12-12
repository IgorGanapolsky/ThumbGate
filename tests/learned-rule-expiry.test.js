'use strict';

// Learned (auto-promoted) rules carry a 90-day TTL. The TTL used to take effect only when
// promote() ran on the next thumbs-down, so an expired rule kept warning until then.
// These tests pin the fix: an expired rule stops applying with no new feedback at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_STATE_DIR', 'THUMBGATE_GATES_CONFIG',
  'THUMBGATE_RULE_TTL_DAYS', 'THUMBGATE_NO_TRIAL'];

function freshModules() {
  for (const mod of ['../scripts/gates-engine', '../scripts/auto-promote-gates']) {
    delete require.cache[require.resolve(mod)];
  }
  return { ge: require('../scripts/gates-engine'), ap: require('../scripts/auto-promote-gates') };
}

function withLearnedRules(gates, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rule-expiry-'));
  const home = path.join(root, 'home');
  const feedbackDir = path.join(root, 'feedback');
  fs.mkdirSync(home);
  fs.mkdirSync(feedbackDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_STATE_DIR = feedbackDir;
  process.env.THUMBGATE_NO_TRIAL = '1';
  const file = path.join(feedbackDir, 'auto-promoted-gates.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, gates, promotionLog: [] }, null, 2));
  try {
    return fn({ ...freshModules(), feedbackDir, file });
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    freshModules();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function learned(id, pattern, { promotedDaysAgo, lastFiredDaysAgo = null, permanent = false } = {}) {
  const promotedMs = Date.now() - promotedDaysAgo * DAY;
  return {
    id,
    pattern,
    action: 'warn',
    message: `learned rule ${id}`,
    severity: 'medium',
    projectKey: 'unassigned',
    occurrences: 1,
    promotedAt: new Date(promotedMs).toISOString(),
    expiresAt: permanent ? null : new Date(promotedMs + 90 * DAY).toISOString(),
    lastFiredAt: lastFiredDaysAgo == null ? null : new Date(Date.now() - lastFiredDaysAgo * DAY).toISOString(),
  };
}

test('isGateExpired matches the 90-day TTL, recent fires and permanent rules', () => {
  const { isGateExpired } = freshModules().ap;
  assert.equal(isGateExpired(learned('old', 'x', { promotedDaysAgo: 120 })), true);
  assert.equal(isGateExpired(learned('new', 'x', { promotedDaysAgo: 10 })), false);
  assert.equal(isGateExpired(learned('busy', 'x', { promotedDaysAgo: 120, lastFiredDaysAgo: 5 })), false);
  assert.equal(isGateExpired(learned('manual', 'x', { promotedDaysAgo: 400, permanent: true })), false);
  assert.equal(isGateExpired({ id: 'bad', expiresAt: 'not-a-date' }), false);
  assert.equal(isGateExpired(null), false);
});

test('an expired learned rule stops warning with no new feedback, a fresh one still warns', () => {
  const gates = [
    learned('expired-rule', 'expired-marker-4c1e', { promotedDaysAgo: 120 }),
    learned('fresh-rule', 'fresh-marker-9b2d', { promotedDaysAgo: 10 }),
  ];
  withLearnedRules(gates, ({ ge, feedbackDir, file }) => {
    const before = fs.readFileSync(file, 'utf8');
    const ids = ge.loadGatesConfig(undefined, undefined, { feedbackDir }).gates.map((g) => g.id);
    assert.ok(!ids.includes('expired-rule'), 'expired learned rule must not load');
    assert.ok(ids.includes('fresh-rule'), 'fresh learned rule must still load');

    const stale = ge.evaluateGates('Bash', { command: 'echo expired-marker-4c1e' });
    assert.notEqual(stale && stale.gate, 'expired-rule', 'expired learned rule must not warn');

    const fresh = ge.evaluateGates('Bash', { command: 'echo fresh-marker-9b2d' });
    assert.equal(fresh && fresh.gate, 'fresh-rule', 'fresh learned rule must still warn');
    assert.equal(fresh.decision, 'warn');

    // Local-first and cheap: evaluation reads the file but never rewrites it.
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
});
