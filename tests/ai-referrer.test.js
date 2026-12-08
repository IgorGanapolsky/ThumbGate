'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ai = require('../scripts/ai-referrer');
const { sanitizeTelemetryPayload } = require('../scripts/telemetry-analytics');
const mp = require('../scripts/ga-measurement-protocol');

const funnelJs = fs.readFileSync(path.resolve(__dirname, '../public/js/site-funnel.js'), 'utf8');

test('classifies AI referrer hosts and utm_source, never plain Direct', () => {
  assert.equal(ai.classifyAiSource({ referrer: 'https://chatgpt.com/' }), 'chatgpt');
  assert.equal(ai.classifyAiSource({ referrerHost: 'www.perplexity.ai' }), 'perplexity');
  assert.equal(ai.classifyAiSource({ utmSource: 'chatgpt.com' }), 'chatgpt');
  assert.equal(ai.classifyAiSource({ utmSource: 'ai_agent' }), 'ai_other');
  assert.equal(ai.classifyAiSource({ referrer: 'https://news.ycombinator.com/' }), null);
  assert.equal(ai.classifyAiSource({}), null);
  assert.equal(ai.classifyAiSource({ utmSource: 'website' }), null);
});

test('AI fetcher user agents are recognised', () => {
  assert.equal(ai.classifyAiBotUserAgent('Mozilla/5.0 ChatGPT-User/1.0'), 'chatgpt');
  assert.equal(ai.classifyAiBotUserAgent('Perplexity-User/1.0'), 'perplexity');
  assert.equal(ai.classifyAiBotUserAgent('Claude-User'), 'claude');
  assert.equal(ai.classifyAiBotUserAgent('Mozilla/5.0 Chrome/120'), null);
});

test('the browser detector knows the same hosts as the server list', () => {
  for (const source of ai.AI_SOURCES) {
    for (const host of source.hosts) assert.ok(funnelJs.includes(`'${host}'`), `site-funnel.js is missing ${host}`);
  }
  assert.match(funnelJs, /ai_agent_click/);
  assert.match(funnelJs, /view_pricing/);
  assert.match(funnelJs, /click_pro_cta/);
});

test('first AI touch is only remembered after analytics consent', () => {
  assert.match(funnelJs, /thumbgate_analytics_consent'\) === 'granted'/);
  assert.match(funnelJs, /30 \* 24 \* 60 \* 60 \* 1000/);
});

test('telemetry entries carry aiSource, aiBot, heardFrom and first-touch fields', () => {
  const e = sanitizeTelemetryPayload({ event: 'view_pricing', clientType: 'web', referrer: 'https://claude.ai/chat/x', heardFrom: 'perplexity', firstAiSource: 'gemini', firstAiAt: '2026-12-01T00:00:00Z' }, { 'user-agent': 'Mozilla/5.0' });
  assert.equal(e.aiSource, 'claude');
  assert.equal(e.heardFrom, 'perplexity');
  assert.equal(e.firstAiSource, 'gemini');
  assert.equal(e.firstAiAt, '2026-12-01T00:00:00.000Z');
  const bot = sanitizeTelemetryPayload({ event: 'landing_page_view', clientType: 'web' }, { 'user-agent': 'Claude-User' });
  assert.equal(bot.aiBot, 'claude');
  const junk = sanitizeTelemetryPayload({ event: 'x', heardFrom: 'a@b.c', aiSource: 'evil' }, {});
  assert.equal(junk.heardFrom, undefined);
  assert.equal(junk.aiSource, undefined);
});

test('metrics summary reports floor, ceiling and attribution', () => {
  const out = ai.summarizeAiAgentFunnel([
    { eventType: 'landing_page_view', clientType: 'web', visitorId: 'v1' },
    { eventType: 'landing_page_view', clientType: 'web', visitorId: 'v2' },
    { eventType: 'ai_agent_click', clientType: 'web', visitorId: 'v3', aiSource: 'chatgpt', landingPath: '/guides/force-push' },
    { eventType: 'view_pricing', visitorId: 'v3', aiSource: 'chatgpt' },
    { eventType: 'checkout_success_page_view', traceId: 't1', visitorId: 'v3', aiSource: 'chatgpt' },
    { eventType: 'checkout_success_page_view', traceId: 't2', visitorId: 'v1' },
    { eventType: 'purchase_attribution', traceId: 't2', firstAiSource: 'perplexity', firstAiAt: '2026-12-01T00:00:00Z', receivedAt: '2026-12-03T00:00:00Z' },
    { eventType: 'heard_from', traceId: 't2', heardFrom: 'ai_assistant' },
    { eventType: 'landing_page_view', visitorId: 'bot', aiBot: 'chatgpt', visitorType: 'bot' },
  ]);
  assert.equal(out.floor.sessions, 1);
  assert.equal(out.floor.bySource.chatgpt.sessions, 1);
  assert.equal(out.floor.pricingViews, 1);
  assert.equal(out.floor.paidOrders, 1);
  assert.equal(out.floor.attributedRevenueUsd, 19);
  assert.equal(out.floor.topLandingPages[0].page, '/guides/force-push');
  assert.equal(out.site.paidOrders, 2);
  assert.equal(out.attribution.firstClickPaidOrders, 1);
  assert.equal(out.attribution.assistedOnlyPaidOrders, 1);
  assert.equal(out.attribution.medianDaysFirstAiTouchToPurchase, 2);
  assert.equal(out.ceiling.selfReportedAiPaidOrders, 1);
  assert.equal(out.ceiling.gap, 1);
  assert.equal(out.aiBotHits, 1);
});

test('server-side purchase respects config, privacy signals and consent', async () => {
  const event = { name: 'purchase', params: { value: 19, currency: 'USD' } };
  const base = { event, transactionId: 'cs_1', measurementId: 'G-TEST123', searchParams: new URLSearchParams('utm_source=chatgpt.com') };
  assert.equal((await mp.sendServerPurchase({ ...base, headers: {}, env: {} })).reason, 'not_configured');
  const env = { THUMBGATE_GA_API_SECRET: 's' };
  assert.equal((await mp.sendServerPurchase({ ...base, headers: { 'sec-gpc': '1', cookie: '_ga=GA1.1.1.2' }, env })).reason, 'privacy_signal');
  assert.equal((await mp.sendServerPurchase({ ...base, headers: {}, env })).reason, 'no_analytics_consent');
  const payload = mp.buildPurchasePayload({ clientId: '1.2', transactionId: 'cs_1', event, searchParams: base.searchParams });
  assert.equal(payload.events[0].params.ai_source, 'chatgpt');
  assert.equal(payload.events[0].params.transaction_id, 'cs_1');
});

test('a returning visitor is a new session, and unmatched beacons never create revenue', () => {
  const out = ai.summarizeAiAgentFunnel([
    { eventType: 'ai_agent_click', clientType: 'web', visitorId: 'v1', sessionId: 's1', aiSource: 'claude' },
    { eventType: 'ai_agent_click', clientType: 'web', visitorId: 'v1', sessionId: 's2', aiSource: 'claude' },
    { eventType: 'purchase_attribution', traceId: 'fake', firstAiSource: 'claude', firstAiAt: '2026-12-01T00:00:00Z' },
    { eventType: 'heard_from', traceId: 'fake2', heardFrom: 'ai_assistant' },
  ]);
  assert.equal(out.floor.sessions, 2);
  assert.equal(out.headline.aiInfluencedPaidOrders, 0);
  assert.equal(out.headline.aiInfluencedRevenueUsd, 0);
  assert.equal(out.attribution.firstClickPaidOrders, 0);
  assert.equal(out.ceiling.selfReportedAiPaidOrders, 0);
});

test('the landing referrer host carried through checkout still classifies as AI', () => {
  const e = sanitizeTelemetryPayload({ eventType: 'checkout_success_page_view', utmSource: 'newsletter', referrerHost: 'chatgpt.com' }, { referer: 'https://checkout.stripe.com/' });
  assert.equal(e.aiSource, 'chatgpt');
});

test('headline never exceeds the Stripe-reconciled paid orders', () => {
  const events = [
    { eventType: 'ai_agent_click', clientType: 'web', sessionId: 's1', aiSource: 'chatgpt' },
    { eventType: 'checkout_success_page_view', traceId: 't1', sessionId: 's1', aiSource: 'chatgpt' },
  ];
  const capped = ai.summarizeAiAgentFunnel(events, 0);
  assert.equal(capped.headline.aiInfluencedPaidOrders, 0);
  assert.equal(capped.headline.aiInfluencedRevenueUsd, 0);
  assert.equal(capped.headline.cappedToStripe, true);
  assert.equal(capped.site.stripeReconciledPaidOrders, 0);
  assert.equal(ai.summarizeAiAgentFunnel(events, 3).headline.aiInfluencedPaidOrders, 1);
  assert.equal(ai.summarizeAiAgentFunnel(events).headline.aiInfluencedPaidOrders, 1);
});
