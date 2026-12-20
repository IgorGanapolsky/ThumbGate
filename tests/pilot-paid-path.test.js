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
  assert.match(team, /Rolling this out to a team\? Request a team pilot: https:\/\/thumbgate\.ai\/pilot\?utm_source=cli/);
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
    assert.doesNotMatch(html, /\$499|Setup Sprint|managed workflow gate/i, file);
  }
});

test('the pilot points Claude Code teams to the current plugin setup', () => {
  const readPage = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const pilot = readPage('pilot.html');
  const steps = pilot.match(/<ol class="steps">([\s\S]*?)<\/ol>/)[1];
  assert.match(steps, /Start with one repo and one agent\./);
  assert.match(steps, /Decide at day 14\./);
  assert.doesNotMatch(steps, /thumbgate init|\/install#github-tarball/i);
  assert.match(steps, /href="\/install#claude-code-plugin"/);
  assert.match(steps, /href="\/install">setup for other agents<\/a>/);
  assert.match(steps, /verify the setup together on the kickoff call/i);
  const setup = steps.indexOf('href="/install#claude-code-plugin"');
  const ignore = steps.indexOf('<code>.thumbgate/</code> to <code>.gitignore</code>');
  assert.ok(ignore >= 0 && ignore < setup, 'protect local logs before enabling the plugin');
  assert.match(steps, /already tracks (?:these|those) files/i);
  assert.match(steps, /logs can include command inputs/i);
  const check = steps.indexOf('git check-ignore .thumbgate/feedback-log.jsonl');
  assert.ok(check > ignore && check < setup, 'verify local log exclusion before installing');
  assert.match(steps, /git ls-files .thumbgate\//);
  assert.match(steps, /direct shell commands/i);
  assert.match(steps, /inline skill commands and web or MCP results out of the report/);
  assert.doesNotMatch(steps, /records shell results/i);
  assert.match(steps, /same machine and in the same repo[\s\S]*thumbgate inventory[\s\S]*standalone CLI/i);
  assert.match(steps, /without the CLI[\s\S]*kickoff/i);
  assert.doesNotMatch(steps, /every decision|each allow, warn and block is logged/i);
  const limit = 'Kiro is advisory only. It cannot capture thumbs-down feedback or enforce a block.';
  assert.ok(steps.includes(limit));
  assert.ok(steps.indexOf(limit) < steps.indexOf('Your team decides.'));
  const install = readPage('install.html');
  const plugin = install.match(/<article class="card" id="claude-code-plugin">([\s\S]*?)<\/article>/)[1];
  assert.match(plugin, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(plugin, /claude plugin list/);
});
