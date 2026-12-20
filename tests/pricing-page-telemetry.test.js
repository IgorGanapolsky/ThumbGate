'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const pricingHtml = fs.readFileSync(path.resolve(__dirname, '../public/pricing.html'), 'utf8');

test('pricing telemetry attributes Pro clicks to the configured canonical price', () => {
  assert.match(pricingHtml, /pricing_cta_click/);
  assert.match(pricingHtml, /Number\(value \|\| 0\)/);
  assert.match(pricingHtml, /data-plan-id="pro"/);
  assert.match(pricingHtml, /data-value="__PRO_PRICE_DOLLARS__"/);
  assert.match(pricingHtml, /data-cta-id="pricing_pro_checkout"/);
  assert.match(pricingHtml, /data-primary-checkout>[\s\S]*?href="\/checkout\/pro"[^>]*data-revenue-cta/);
});

test('pricing preserves free installation and truthful self-serve Pro boundaries', () => {
  assert.match(pricingHtml, /href="\/install"/);
  assert.match(pricingHtml, /keeps every learned rule active and adds recall, lesson search and exports/);
  assert.match(pricingHtml, /__PRO_PRICE_LABEL__/);
  assert.match(pricingHtml, /SSO.*not generally available/);
  assert.doesNotMatch(pricingHtml, /\$499|Setup Sprint|diagnostic-pay|workflow-sprint|48h turnaround/);
  assert.doesNotMatch(pricingHtml, /80%|120\+|Most Popular|universal savings/i);
  for (const match of pricingHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(match[1]);
});


test('pricing preserves proof links and rejects unsupported claims', () => {
  assert.match(pricingHtml, /href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/blob\/main\/docs\/VERIFICATION_EVIDENCE\.md"/);
  assert.doesNotMatch(pricingHtml, /\$1,500|\$3,000|\$10,000|\$15,000|\$15k\+ loaded|Never reliable/);
  assert.doesNotMatch(pricingHtml, /IrashTech|blank to growth/i);
});


test('pricing preserves private first-party page views and Pro checkout clicks', () => {
  assert.match(pricingHtml, /\/v1\/telemetry\/ping/);
  assert.doesNotMatch(pricingHtml, /\/v1\/telemetry\/event/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('pricing_page_view'/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('cta_click', props\)/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('checkout_start', props\)/);
  assert.match(pricingHtml, /\^\\\/checkout\\\/pro\(\\\?\|\$\)\/\.test\(link\.getAttribute\('href'\)/);
  assert.match(pricingHtml, /link.dataset.value \|\| '0'/);
  assert.match(pricingHtml, /navigator.globalPrivacyControl === true/);
  assert.match(pricingHtml, /navigator.doNotTrack === '1'/);
  assert.match(pricingHtml, /window.doNotTrack === '1'/);
  assert.match(pricingHtml, /if \(privacySignalOptOut\(\)\) return;/);
});

test('pricing stage picker routes each stage to one next step and records the pick', () => {
  assert.match(pricingHtml, /id="stage-picker"/);
  assert.match(pricingHtml, /Where are you right now\?/);
  for (const stage of ['exploring', 'broke_once', 'repeats_mistakes', 'team_rollout']) {
    assert.match(pricingHtml, new RegExp(`data-stage="${stage}"`));
    assert.match(pricingHtml, new RegExp(`data-stage-answer="${stage}"`));
  }
  assert.match(pricingHtml, /data-stage-answer="repeats_mistakes"[\s\S]*?href="\/checkout\/pro"[^>]*data-cta-id="pricing_stage_repeats_pro"/);
  assert.match(pricingHtml, /data-stage-answer="team_rollout"[\s\S]*?href="#team-seats"[^>]*data-cta-id="pricing_stage_team_seats"/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('stage_picked'/);
  assert.match(pricingHtml, /if \(!record \|\| privacySignalOptOut\(\)\) return;/);
});

test('pricing keeps CLI attribution on pings and checkout links so the funnel counts the click', () => {
  assert.match(pricingHtml, /function visitAttribution\(\)/);
  assert.match(pricingHtml, /source: attr\.utmSource \|\| 'pricing'/);
  assert.match(pricingHtml, /function withAttribution\(href\)/);
  const { sanitizeTelemetryPayload } = require('../scripts/telemetry-analytics');
  const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
  const body = { event: 'checkout_start', page: '/pricing', source: 'cli', utmSource: 'cli', utmMedium: 'cli', utmCampaign: 'pro_education', props: { ctaId: 'pricing_pro_checkout' } };
  const entry = sanitizeTelemetryPayload(body, {});
  assert.equal(entry.utmSource, 'cli');
  assert.equal(summarizeActivationFunnel([entry]).cliCheckoutClicks, 1);
  const organic = sanitizeTelemetryPayload({ event: 'checkout_start', page: '/pricing', source: 'pricing', props: {} }, {});
  assert.equal(summarizeActivationFunnel([organic]).cliCheckoutClicks, 0);
});

test('pricing Team seat form sends checkout_start on a valid submit and shows seats x $24 before checkout', () => {
  assert.match(pricingHtml, /data-team-seats-form/);
  assert.match(pricingHtml, /form\.addEventListener\('submit'[\s\S]*?checkout_start/);
  assert.match(pricingHtml, /id="team-seat-total"/);
  assert.match(pricingHtml, /\(n \* 24\)/);
  assert.doesNotMatch(pricingHtml, /shared guardrails/i);
});

test('pricing Team seat form defaults to five seats, requires a quantity and clears the sticky nav', () => {
  assert.match(pricingHtml, /name="seat_count" type="number" min="5" max="100" value="5" required/);
  assert.match(pricingHtml, /#team-seats \{ scroll-margin-top:92px; \}/);
});
