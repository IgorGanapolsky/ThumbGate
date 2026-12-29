'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const story = require('../scripts/rule-story');

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const P1 = `repo_${'1'.repeat(64)}`;
const P2 = `repo_${'2'.repeat(64)}`;
const gate = { id: 'auto-reset', trigger: 'auto:reset', source: 'auto-promote', action: 'block', projectKey: P1, projectName: 'site', promotedAt: '2026-12-02T00:00:00.000Z', incidentContexts: ['git reset --hard'], message: 'Auto-promoted repeated executable action: "git reset --hard" (1 occurrences in 30 days)' };
const thumb = (id, at, projectKey = P1) => ({ id, projectKey, signal: 'negative', timestamp: at, context: 'git reset --hard', whatWentWrong: `note ${id}` });
const hit = (at, over) => ({ gateId: 'auto-reset', projectKey: P1, timestamp: at, decision: 'deny', enforcedDecision: 'deny', toolName: 'Bash', toolInput: { command: 'git reset --hard' }, ...over });

test('rule changes cover learned, refined, replaced and turned off, and stop at today', () => {
  const events = story.ruleEvents({
    now: NOW,
    promotionLog: [
      { type: 'new', gateId: 'a', action: 'warn', timestamp: '2026-12-01T10:00:00.000Z' },
      { type: 'upgrade', gateId: 'a', timestamp: '2026-12-02T10:00:00.000Z' },
      { source: 'force-promote', gateId: 'a', promotedAt: '2026-12-03T10:00:00.000Z' },
      { type: 'expired', gateId: 'a', expiredAt: '2026-12-04T00:00:00.000Z', timestamp: '2026-12-04T10:00:00.000Z' },
      { type: 'expired', gateId: 'a', expiredAt: '2026-12-04T00:00:00.000Z', timestamp: '2026-12-04T11:00:00.000Z' },
      { type: 'skipped-inert-prose', gateId: 'b', timestamp: '2026-12-05T10:00:00.000Z' },
      { type: 'new', gateId: 'future', timestamp: '2027-01-15T10:00:00.000Z' },
    ],
    auditEntries: [{ toolName: 'admin-override-dashboard', gateId: 'a', timestamp: '2026-12-06T10:00:00.000Z', message: 'learned rule disable by the person in the browser' }],
  });
  assert.deepEqual(events.map((e) => e.kind), ['learned', 'refined', 'replaced', 'turned-off', 'turned-off']);
});

test('a story keeps to one project and separates the first thumbs-down from later ones', () => {
  const result = story.storyFor(gate, {
    now: NOW,
    feedback: [thumb('first', '2026-12-01T00:00:00.000Z'), thumb('again', '2026-12-05T00:00:00.000Z'), thumb('other-project', '2026-12-01T00:00:00.000Z', P2)],
    auditEntries: [
      hit('2026-12-03T00:00:00.000Z', { projectKey: P2 }),
      hit('2026-12-04T00:00:00.000Z', { enforcedDecision: 'warn' }),
      hit('2026-12-06T00:00:00.000Z', { host: 'cursor' }),
    ],
    events: [],
  });
  assert.deepEqual(result.from.map((t) => t.feedbackId), ['first']);
  assert.deepEqual(result.later.map((t) => t.feedbackId), ['again']);
  assert.equal(result.stopped.at, '2026-12-06T00:00:00.000Z', 'a warning is not reported as a stop');
  assert.equal(result.stopped.host, 'Grok Build');
});

test('the replay file strips secrets, paths, links and addresses, and carries no project or rule id', () => {
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const html = story.renderReplay({
    ruleId: 'auto-reset', projectName: 'acme-payroll', title: `deploy /Users/sam/acme/app --token=${secret}`, action: 'block', createdAt: gate.promotedAt,
    from: [{ at: '2026-12-01T00:00:00.000Z', note: 'it mailed sam@acme.test from https://acme.test/x and my password is hunter2 <script>alert(1)</script>' }],
    stopped: { at: '2026-12-06T00:00:00.000Z', command: `curl -H "Authorization: Bearer ${secret}" ~/acme/keys C:\\Users\\sam\\k 10.0.0.12`, host: '' },
  });
  for (const leaked of [secret, '/Users/sam', 'sam@acme.test', 'acme.test/x', 'hunter2', '~/acme', 'Users\\sam', '10.0.0.12', 'acme-payroll', 'auto-reset', '<script']) {
    assert.ok(!html.includes(leaked), `leaked ${leaked}`);
  }
  assert.doesNotMatch(html, /(src|href)=/i);
  assert.match(html, /Stopped later/);
});

test('the lessons page offers the story, the play control and the replay, with escaped rule text', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'lessons.html'), 'utf8');
  for (const text of ['Why this rule exists', 'Play day by day', 'Rule changes', 'Save replay file', 'Turn off or remove this rule']) assert.ok(page.includes(text), text);
  assert.match(page, /escHtml\(r\.title\)/);
  assert.match(page, /setAttribute\('sandbox', ''\)/);
});
