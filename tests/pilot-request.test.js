'use strict';

// AGENT-3667, 24 Nov 2026: "Request a 14-day team pilot" form. Unit checks on the module, then the real server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pilot = require('../scripts/pilot-request');

test('validatePilotRequest accepts a full request and normalises the email', () => {
  const out = pilot.validatePilotRequest({ name: ' Ada ', email: 'Ada@Example.com', teamSize: '6-20', agent: 'Cursor' });
  assert.equal(out.ok, true);
  assert.equal(out.request.email, 'ada@example.com');
  assert.equal(out.request.name, 'Ada');
  assert.match(out.request.id, /^pilot_/);
});

test('validatePilotRequest names every bad field', () => {
  const out = pilot.validatePilotRequest({ name: '', email: 'not-an-email', teamSize: '7', agent: 'Vim' });
  assert.equal(out.ok, false);
  assert.deepEqual(out.errors, ['name', 'email', 'teamSize', 'agent']);
});

test('notifyOwner sends to the first owner address and reports a missing one', async () => {
  const sent = [];
  const request = pilot.validatePilotRequest({ name: 'Ada', email: 'ada@example.com', teamSize: '1-5', agent: 'Codex' }).request;
  const ok = await pilot.notifyOwner(request, { ownerEmails: ['owner@example.test'], sendEmail: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(ok.sent, true);
  assert.equal(sent[0].to, 'owner@example.test');
  assert.match(sent[0].text, /Team size: 1-5/);
  assert.match(sent[0].text, /Agent: Codex/);
  const none = await pilot.notifyOwner(request, { ownerEmails: [], sendEmail: async () => ({ sent: true }) });
  assert.deepEqual(none, { sent: false, reason: 'no_owner_address' });
});

test('store and read round-trip one line per request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pilot-'));
  try {
    const a = pilot.validatePilotRequest({ name: 'A', email: 'a@example.com', teamSize: '1-5', agent: 'Gemini' }).request;
    const b = pilot.validatePilotRequest({ name: 'B', email: 'b@example.com', teamSize: '100+', agent: 'Other' }).request;
    pilot.storePilotRequest(dir, a);
    pilot.storePilotRequest(dir, b);
    assert.deepEqual(pilot.readPilotRequests(dir).map((r) => r.name), ['A', 'B']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the home page sends Team to the seat picker, the pricing page links to /pilot, and the form posts to the intake route', () => {
  const root = path.resolve(__dirname, '..', 'public');
  // One Team path (Dec 12): the home page no longer calls Team "request only"; it goes to the self-serve seat picker.
  const home = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(home, /href="\/pricing#team-seats"[^>]*>Team: \$24\/user\/month, 14-day free trial</);
  assert.doesNotMatch(home, /request only, 14 days/);
  assert.match(fs.readFileSync(path.join(root, 'pricing.html'), 'utf8'), /href="\/pilot[^"]*"[^>]*>Request a 14-day pilot</);
  const page = fs.readFileSync(path.join(root, 'pilot.html'), 'utf8');
  assert.match(page, /action="\/v1\/intake\/pilot-request"/);
  assert.match(page, /Request-only\./, 'the pilot page is request-only');
  assert.doesNotMatch(page, /\$\d/, 'the pilot page shows no dollar figure');
  assert.doesNotMatch(page, /\$500|30-day/, 'the retired $500 / 30-day offer is not on the pilot page');
  for (const field of ['name="name"', 'name="email"', 'name="teamSize"', 'name="agent"']) assert.ok(page.includes(field), field);
  // Dec 14: /pilot had 0 form sends and 0 bookings since Dec 11 while the one human checkout start chose Team,
  // so the page also offers the self-serve Team trial (the one Team path, the seat picker) with no dollar figure.
  assert.match(page, /id="team-self-serve"[^>]*>[^<]*14-day free trial[^<]*<a href="\/pricing\?[^"]*#team-seats" data-cta-id="pilot_team_self_serve">choose your seats<\/a>/);
});

test('real server: page loads, bad request is 400, good request is stored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pilot-srv-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  process.env.THUMBGATE_API_KEY = 'test-key-pilot';
  delete process.env.THUMBGATE_OWNER_EMAILS;
  const { server, port } = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${origin}/pilot`);
    assert.equal(page.status, 200);
    const pilotHtml = await page.text();
    assert.match(pilotHtml, /Request a 14-day team pilot/);
    assert.match(pilotHtml, /Request-only\./, 'the pilot is request-only');
    assert.doesNotMatch(pilotHtml, /\$\d/, 'the pilot shows no dollar figure');
    assert.doesNotMatch(pilotHtml, /\$500|30-day/, 'the retired $500 / 30-day offer is not served');
    assert.match(pilotHtml, /href="https:\/\/calendly\.com\/igorganapolsky\/thumbgate-team-pilot-kickoff/, 'and a direct booking link');

    const bad = await fetch(`${origin}/v1/intake/pilot-request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }) });
    assert.equal(bad.status, 400);
    assert.deepEqual((await bad.json()).fields, ['email', 'teamSize', 'agent']);

    const good = await fetch(`${origin}/v1/intake/pilot-request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Test Person', email: 'test@example.com', teamSize: '6-20', agent: 'Claude Code' }) });
    assert.equal(good.status, 200);
    const json = await good.json();
    assert.equal(json.ok, true);
    assert.equal(json.stored, true);
    assert.equal(json.ownerNotified, false); // no owner address configured in this test
    const rows = pilot.readPilotRequests(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, json.id);
    assert.equal(rows[0].agent, 'Claude Code');

    const badResearch = await fetch(`${origin}/v1/intake/engineer-research`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyAgentsAndMistakes: 'no', email: 'bad-email' }),
    });
    assert.equal(badResearch.status, 400);
    assert.deepEqual((await badResearch.json()).fields, ['dailyAgentsAndMistakes', 'email']);

    const goodResearch = await fetch(`${origin}/v1/intake/engineer-research`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dailyAgentsAndMistakes: 'Claude Code daily; ran a destructive forced branch rewrite on a feature branch',
        currentPrevention: 'Added CLAUDE.md note that gets forgotten after compaction',
        preActionHooksFit: 'PreToolUse before Bash and MCP writes',
        whoElseShouldSee: 'Platform DevEx lead',
        dealbreakers: 'False blocks on read-only commands or >100ms latency',
      }),
    });
    assert.equal(goodResearch.status, 200);
    const rJson = await goodResearch.json();
    assert.equal(rJson.ok, true);
    assert.equal(rJson.stored, true);
    const researchRows = pilot.readEngineerResearch(dir);
    assert.equal(researchRows.length, 1);
    assert.equal(researchRows[0].id, rJson.id);
    assert.match(researchRows[0].dealbreakers, /False blocks/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGENT-4527: For Engineers 5-question research form is linked from / and embedded on /how-it-works with Bevri-style guided stepper', () => {
  const root = path.resolve(__dirname, '..', 'public');
  const home = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(home, /href="\/how-it-works#engineer-research"/);
  const hiw = fs.readFileSync(path.join(root, 'how-it-works.html'), 'utf8');
  assert.match(hiw, /action="\/v1\/intake\/engineer-research"/);
  assert.match(hiw, /0 of 5 answered/);
  assert.match(hiw, /Your progress saves automatically/);
  assert.match(hiw, /UP NEXT/);
  assert.match(hiw, /data-chip="Claude Code"/);
  assert.match(hiw, /Optional &mdash; Get a reply or early access/);
  for (const field of ['name="dailyAgentsAndMistakes"', 'name="currentPrevention"', 'name="preActionHooksFit"', 'name="whoElseShouldSee"', 'name="dealbreakers"']) {
    assert.ok(hiw.includes(field), field);
  }
});
