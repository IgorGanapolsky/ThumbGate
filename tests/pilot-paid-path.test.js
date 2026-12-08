'use strict';

// The team pilot is a paid path (request-only, invoiced after the call). It must show in /v1/metrics/real
// paidPath, the CLI cap line must name it for team repos only, and the sellable rule packs must stay out of the npm bundle.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { summarizePaidPath } = require('../scripts/activation-tracker');
const { summarizePilotRequests } = require('../scripts/pilot-request');
const rateLimiter = require('../scripts/rate-limiter');

test('paidPath counts pilot link clicks and kickoff-call clicks by source, skipping internal visitors', () => {
  const entries = [
    { eventType: 'cta_click', ctaId: 'pilot_book_kickoff', utmSource: 'pricing', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'pilot_book_kickoff', utmSource: 'pricing', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'pilot_book_kickoff', utmSource: 'learn', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'pilot_book_kickoff', utmSource: 'x', visitorType: 'owner' },
    { eventType: 'cta_click', ctaId: 'pricing_team_note_pilot', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'learn_deleted_my_files_team_pilot', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'pricing_stage_repeats_pro', visitorType: 'real_user' },
  ];
  const out = summarizePaidPath(entries, 0, true, { count: 2, bySource: { website: 2 } });
  assert.equal(out.pilotKickoffClicks, 3);
  assert.deepEqual(out.pilotKickoffBySource, { pricing: 2, learn: 1 });
  assert.equal(out.pilotLinkClicks, 2);
  assert.equal(out.pilotRequests, 2);
  assert.deepEqual(out.pilotRequestsBySource, { website: 2 });
});

test('paidPath counts diagnostic page views, link clicks and kickoff clicks by source', () => {
  const entries = [
    { eventType: 'landing_page_view', pageType: 'agent_risk_diagnostic', visitorType: 'real_user' },
    { eventType: 'landing_page_view', pageType: 'agent_risk_diagnostic', visitorType: 'real_user' },
    { eventType: 'landing_page_view', pageType: 'agent_risk_diagnostic', visitorType: 'bot' },
    { eventType: 'landing_page_view', pageType: 'pilot_request', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'diagnostic_book_kickoff', utmSource: 'pricing', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'pricing_team_note_diagnostic', visitorType: 'real_user' },
    { eventType: 'cta_click', ctaId: 'learn_deleted_my_files_diagnostic', visitorType: 'real_user' },
  ];
  const out = summarizePaidPath(entries, 0, true);
  assert.equal(out.diagnosticPageViews, 2);
  assert.equal(out.pilotPageViews, 1);
  assert.equal(out.diagnosticKickoffClicks, 1);
  assert.deepEqual(out.diagnosticKickoffBySource, { pricing: 1 });
  assert.equal(out.diagnosticLinkClicks, 2);
});

test('the diagnostic page states the fixed price, 48 hours and the free-tier gate, with no guarantee', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'agent-risk-diagnostic.html'), 'utf8');
  assert.match(html, /\$1,800 fixed/);
  assert.match(html, /48 hours/);
  assert.match(html, /stays installed on the free tier/);
  assert.match(html, /does not promise catches/);
  assert.doesNotMatch(html, /\$499|Setup Sprint|managed workflow gate|never happens again/i);
  // The refund condition on the page must match Terms 2.4 word for word on the three-call threshold and 7-day window.
  assert.match(html, /at least three high-risk calls/);
  assert.match(html, /Free enforces 3 learned rules/);
  assert.match(html, /already have logging or a gateway/);
  assert.match(html, /within 7 days of receiving it/);
  const terms = fs.readFileSync(path.join(__dirname, '..', 'public', 'terms.html'), 'utf8');
  assert.match(terms, /Agent Risk Diagnostic<\/strong> is a fixed-fee service \(\$1,800/);
  assert.match(terms, /at least three calls that ThumbGate blocked, warned on or held/);
  assert.match(terms, /within <strong>7 days<\/strong> of receiving the report/);
});

test('paidPath reports pilotRequests as null (unknown), never a made-up zero, when none are passed', () => {
  assert.equal(summarizePaidPath([], 0, true).pilotRequests, null);
});

test('summarizePilotRequests windows by receivedAt and returns no names or emails', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const rows = [
    { receivedAt: '2026-12-07T00:00:00Z', source: 'pricing', name: 'A', email: 'a@x.test' },
    { receivedAt: '2026-11-01T00:00:00Z', source: 'home' },
    { receivedAt: 'garbage', source: 'home' },
  ];
  const week = summarizePilotRequests(rows, 7, now);
  assert.deepEqual(week, { count: 1, bySource: { pricing: 1 } });
  assert.equal(summarizePilotRequests(rows, 60, now).count, 2);
});

test('cap upgrade line names the team pilot only for a team repo', () => {
  const plain = rateLimiter.capUpgradeLine('npm test failed', 3, 4);
  assert.doesNotMatch(plain, /pilot/i);
  const team = rateLimiter.capUpgradeLine('npm test failed', 3, 4, { team: true });
  assert.match(team, /48-hour diagnostic, \$1,800 fixed: https:\/\/thumbgate\.ai\/agent-risk-diagnostic\?utm_source=cli/);
  assert.match(team, /Pro keeps every learned rule active/);
});

test('looksLikeTeamRepo: CODEOWNERS or THUMBGATE_TEAM=1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-team-'));
  const saved = process.env.THUMBGATE_TEAM;
  try {
    delete process.env.THUMBGATE_TEAM;
    assert.equal(rateLimiter.looksLikeTeamRepo(dir), false);
    fs.mkdirSync(path.join(dir, '.github'));
    fs.writeFileSync(path.join(dir, '.github', 'CODEOWNERS'), '* @team\n');
    assert.equal(rateLimiter.looksLikeTeamRepo(dir), true);
    fs.rmSync(path.join(dir, '.github'), { recursive: true });
    process.env.THUMBGATE_TEAM = '1';
    assert.equal(rateLimiter.looksLikeTeamRepo(dir), true);
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_TEAM; else process.env.THUMBGATE_TEAM = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('high-intent pages carry a tracked pilot link', () => {
  const pub = path.join(__dirname, '..', 'public');
  for (const file of ['pricing.html', 'learn/claude-code-deleted-my-files.html', 'learn/claude-code-force-pushed-to-main.html', 'learn/claude-code-dropped-my-database.html']) {
    const html = fs.readFileSync(path.join(pub, file), 'utf8');
    assert.match(html, /href="\/pilot\?utm_source=[^"]*"[^>]*data-cta-id="[a-z_]*_pilot"/, file);
    assert.match(html, /href="\/agent-risk-diagnostic\?utm_source=[^"]*"[^>]*data-cta-id="[a-z_]*_diagnostic"/, file);
    assert.doesNotMatch(html, /\$499|Setup Sprint|managed workflow gate/i, file);
  }
});
