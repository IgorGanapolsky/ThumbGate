'use strict';

// Team manager approval kit (Dec 18, 2026): /team-approval serves a copy-ready approval email and a one-page ROI table,
// linked under the Team seat picker on /pricing. Numbers must stay the published December 18 safety-bench results.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
process.env.THUMBGATE_API_KEY = process.env.THUMBGATE_API_KEY || 'test-api-key';
const PAGE = path.join(ROOT, 'public', 'team-approval.html');
const { startServer } = require('../src/api/server');

describe('public/team-approval.html', () => {
  const html = fs.readFileSync(PAGE, 'utf-8');

  it('carries the canonical URL and the copy button', () => {
    assert.ok(html.includes('rel="canonical"') && html.includes('thumbgate.ai/team-approval'));
    assert.match(html, /id="copy-email"/);
    assert.match(html, /id="approval-email"/);
  });

  it('uses only the published December 18, 2026 benchmark numbers', () => {
    for (const s of ['3,748 / 3,748', '0.19', '1 / 5,359', '79 / 80', '0 false blocks', '8 / 9', 'INC-07']) {
      assert.ok(html.includes(s), 'missing ' + s);
    }
    assert.match(html, /\$24\/user\/month/);
    assert.match(html, /\$19\/month/);
  });

  it('labels the incident-cost example as illustrative and sends Team buyers to the seat picker', () => {
    assert.match(html, /Illustrative math only/);
    assert.match(html, /href="\/pricing\?utm_source=team_approval[^"]*#team-seats"/);
    assert.doesNotMatch(html, /href="\/checkout\/pro\?plan_id=team/);
  });

  it('never says the Team trial takes a card: checkout starts it without one', () => {
    // The approval request itself must not promise a charge that a card-less trial never makes.
    assert.doesNotMatch(html, /unless we cancel/i);
    assert.match(html, /without one, nothing is charged/);
    for (const file of ['public/team-approval.html', 'public/whitepaper.html', 'README.md', 'docs/business/open-core-boundary.json']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf-8');
      assert.match(text, /no card (is needed )?to start/i, file);
      assert.doesNotMatch(text, /card (at|is entered at|must be entered at|is required at) checkout|card charged on day 14|with a card at checkout|card is required/i, file);
    }
  });

  it('is linked under the Team seat picker on /pricing', () => {
    const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf-8');
    const seats = pricing.indexOf('id="team-seats"');
    const link = pricing.indexOf('data-cta-id="pricing_team_approval_kit"');
    assert.ok(seats > 0 && link > seats, 'approval link must come after the Team seat form opens');
    assert.match(pricing, /<a href="\/team-approval[^>]*>Copy the 1-page Team ROI email/);
  });
});

describe('GET /team-approval route', () => {
  let handle;
  let base;
  before(async () => {
    handle = await startServer({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${handle.port}`;
  });
  after(async () => {
    if (handle) await new Promise((resolve) => handle.server.close(resolve));
  });
  for (const route of ['/team-approval', '/team-approval.html']) {
    it(`serves the page at ${route}`, async () => {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes('Need manager sign-off for ThumbGate Team?'));
    });
  }
});
