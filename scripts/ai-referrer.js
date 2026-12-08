'use strict';

// Classifies AI-assistant traffic: a human who clicked a link inside an answer from ChatGPT, Perplexity, Claude,
// Gemini and friends (referrer host or utm_source), and the AI fetchers that read our pages (ChatGPT-User,
// Perplexity-User, Claude-User). Keep AI_SOURCES in step with the copy inside public/js/site-funnel.js
// (tests/ai-referrer.test.js checks they match).

const AI_SOURCES = Object.freeze([
  { label: 'chatgpt', hosts: ['chatgpt.com', 'chat.openai.com', 'openai.com'] },
  { label: 'perplexity', hosts: ['perplexity.ai'] },
  { label: 'claude', hosts: ['claude.ai', 'anthropic.com'] },
  { label: 'gemini', hosts: ['gemini.google.com'] },
  { label: 'copilot', hosts: ['copilot.microsoft.com'] },
  { label: 'deepseek', hosts: ['deepseek.com'] },
  { label: 'grok', hosts: ['grok.com'] },
  { label: 'meta_ai', hosts: ['meta.ai'] },
  { label: 'you', hosts: ['you.com'] },
  { label: 'poe', hosts: ['poe.com'] },
]);

// The GA4 channel-group regex from the AEO brief (Session source matches regex, placed above Referral).
const AI_AGENT_REGEX = '^(.*\\.)?(chatgpt\\.com|chat\\.openai\\.com|openai\\.com|perplexity\\.ai|claude\\.ai|anthropic\\.com|gemini\\.google\\.com|copilot\\.microsoft\\.com|deepseek\\.com|grok\\.com|meta\\.ai|you\\.com|poe\\.com)';

const AI_BOT_USER_AGENTS = Object.freeze([
  { pattern: /ChatGPT-User|OAI-SearchBot/i, label: 'chatgpt' },
  { pattern: /Perplexity-User|PerplexityBot/i, label: 'perplexity' },
  { pattern: /Claude-User|Claude-SearchBot|Claude-Web/i, label: 'claude' },
  { pattern: /Google-Extended|Gemini-Deep-Research/i, label: 'gemini' },
  { pattern: /MistralAI-User/i, label: 'mistral' },
  { pattern: /DuckAssistBot/i, label: 'duckassist' },
]);

function hostOf(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function labelForHost(host) {
  if (!host) return null;
  for (const source of AI_SOURCES) {
    if (source.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return source.label;
  }
  return null;
}

function labelForUtmSource(utmSource) {
  const value = String(utmSource || '').trim().toLowerCase();
  if (!value) return null;
  if (value.includes('chatgpt') || value === 'openai') return 'chatgpt';
  if (value.includes('perplexity')) return 'perplexity';
  if (value.includes('claude')) return 'claude';
  if (value.includes('gemini')) return 'gemini';
  if (value.includes('copilot')) return 'copilot';
  if (value.includes('deepseek')) return 'deepseek';
  if (value.includes('grok')) return 'grok';
  const asHost = labelForHost(hostOf(value));
  if (asHost) return asHost;
  if (value === 'ai' || value === 'ai_agent' || value === 'ai_search' || value.startsWith('ai_') || value.includes('agent')) return 'ai_other';
  return null;
}

// utm_source first (it survives more often), then the referrer host. Returns a short label or null.
function classifyAiSource({ referrer, referrerHost, utmSource } = {}) {
  return labelForUtmSource(utmSource) || labelForHost(hostOf(referrerHost || referrer));
}

function classifyAiBotUserAgent(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return null;
  const hit = AI_BOT_USER_AGENTS.find((bot) => bot.pattern.test(ua));
  return hit ? hit.label : null;
}

const CHECKOUT_START_EVENTS = new Set(['checkout_direct_post', 'checkout_interstitial_shown', 'checkout_start']);
const PRO_MONTHLY_LIST_USD = 19;

function ratio(n, d) { return d ? Number((n / d).toFixed(4)) : null; }

// AI-referred funnel for /v1/metrics/real, reported as a floor and a ceiling.
//   Floor   = confirmed: a human session whose referrer host or utm_source named an AI assistant (aiSource), counted
//             from the ai_agent_click event and the events that follow it in the same visit.
//   Ceiling = floor plus paid orders whose buyer self-reported an AI assistant (heard_from after purchase).
// Plain Direct traffic is never counted as AI. Paid orders come from checkout_success_page_view, which the server only
// logs for a session Stripe reports paid. aiBot* counts the AI fetchers (ChatGPT-User, Perplexity-User, Claude-User).
function summarizeAiAgentFunnel(entries = [], stripePaidOrders = null) {
  const bump = (map, key) => { map[key] = (map[key] || 0) + 1; };
  const isHuman = (e) => !(e.visitorType === 'bot' || e.visitorType === 'ci' || e.visitorType === 'owner');
  // Session-level sets key on the session first (a returning visitor is a new session); visitor is only a fallback.
  const key = (e) => e.sessionId || e.visitorId || e.traceId || e.acquisitionId;
  const ai = { sessions: new Set(), pricing: new Set(), pro: new Set(), start: new Set(), paid: new Map() };
  const site = { sessions: new Set(), pricing: new Set(), pro: new Set(), start: new Set(), paid: new Map() };
  const bySource = {};
  const landing = {};
  const paidAiKeys = new Set();
  const selfAi = new Map();
  const selfAll = {};
  const firstTouch = new Map();
  const daysById = new Map();
  const out = { aiBotHits: 0, aiBotByAgent: {} };
  let anon = 0;
  const add = (set, e) => { set.add(key(e) || `anon:${anon++}`); };
  for (const e of entries) {
    if (e.aiBot) { out.aiBotHits += 1; bump(out.aiBotByAgent, e.aiBot); }
    if (!isHuman(e)) continue;
    const type = e.eventType || e.event || '';
    const web = (e.clientType || e.client) === 'web';
    const group = (g) => {
      if (type === 'ai_agent_click' || (web && type === 'landing_page_view')) add(g.sessions, e);
      else if (type === 'view_pricing') add(g.pricing, e);
      else if (type === 'click_pro_cta') add(g.pro, e);
      else if (CHECKOUT_START_EVENTS.has(type)) add(g.start, e);
      else if (type === 'checkout_success_page_view') {
        const id = e.traceId || e.sessionId || key(e) || `paid:${g.paid.size}`;
        if (!g.paid.has(id)) g.paid.set(id, Number(e.value) > 0 ? Number(e.value) : PRO_MONTHLY_LIST_USD);
      }
    };
    group(site);
    if (type === 'purchase_attribution' && e.firstAiSource) {
      const id = e.traceId || e.sessionId || key(e) || `first:${firstTouch.size}`;
      firstTouch.set(id, e.firstAiSource);
      const at = Date.parse(e.firstAiAt || '');
      const bought = Date.parse(e.receivedAt || e.timestamp || '');
      if (Number.isFinite(at) && Number.isFinite(bought) && bought >= at) daysById.set(id, (bought - at) / 86400000);
    }
    if (type === 'heard_from' && e.heardFrom) {
      bump(selfAll, e.heardFrom);
      if (e.heardFrom === 'ai_assistant' || e.heardFrom === 'perplexity' || e.heardFrom === 'claude') {
        selfAi.set(e.traceId || e.sessionId || key(e) || `self:${selfAi.size}`, e.heardFrom);
      }
    }
    if (!e.aiSource) continue;
    group(ai);
    if (type === 'ai_agent_click') {
      if (!bySource[e.aiSource]) bySource[e.aiSource] = new Set();
      add(bySource[e.aiSource], e);
      const page = String(e.landingPath || e.page || '/').split('?')[0].slice(0, 120);
      bump(landing, page);
    }
    if (type === 'checkout_success_page_view') paidAiKeys.add(e.traceId || e.sessionId || key(e));
  }
  const aiSessions = ai.sessions.size;
  const siteSessions = Math.max(site.sessions.size, aiSessions);
  const aiPaid = ai.paid.size;
  const sitePaid = site.paid.size;
  // Attribution beacons are public and unauthenticated: only ids that match a Stripe-reported paid order count.
  const paidIds = new Set(site.paid.keys());
  for (const id of [...firstTouch.keys()]) if (!paidIds.has(id)) firstTouch.delete(id);
  for (const id of [...selfAi.keys()]) if (!paidIds.has(id)) selfAi.delete(id);
  for (const id of [...paidAiKeys]) if (!paidIds.has(id)) paidAiKeys.delete(id);
  const firstClickIds = [...firstTouch.keys()];
  const assistedOnly = firstClickIds.filter((id) => !paidAiKeys.has(id)).length;
  const daysToPurchase = [...daysById.entries()].filter(([id]) => paidIds.has(id)).map(([, d]) => d).sort((a, b) => a - b);
  const medianDays = daysToPurchase.length ? Number(daysToPurchase[Math.floor(daysToPurchase.length / 2)].toFixed(2)) : null;
  const selfOnly = [...selfAi.keys()].filter((id) => !paidAiKeys.has(id)).length;
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
  // Headline: every paid order with any AI signal (last click, first touch or self-report), counted once.
  const influencedIds = new Set([...paidAiKeys, ...firstTouch.keys(), ...selfAi.keys()].filter(Boolean));
  const influencedRevenue = [...influencedIds].reduce((acc, id) => acc + (site.paid.get(id) || PRO_MONTHLY_LIST_USD), 0);
  // Never report more AI-influenced orders than Stripe reconciled for the window (telemetry can hold test checkouts).
  const capped = Number.isFinite(stripePaidOrders) && influencedIds.size > stripePaidOrders;
  const headlineOrders = capped ? stripePaidOrders : influencedIds.size;
  return {
    headline: {
      aiInfluencedPaidOrders: headlineOrders,
      aiInfluencedRevenueUsd: capped ? (influencedIds.size ? Math.round(influencedRevenue * headlineOrders / influencedIds.size) : 0) : influencedRevenue,
      cappedToStripe: capped,
      shareOfPaidOrders: ratio(headlineOrders, Number.isFinite(stripePaidOrders) ? stripePaidOrders : sitePaid),
      note: 'last click + first AI touch + self-report, each order once; revenue at list price unless the event carries a value',
    },
    basis: 'floor = confirmed AI referrer/utm sessions; ceiling = floor + self-reported AI buyers; plain Direct is never AI',
    floor: {
      sessions: aiSessions,
      sessionShare: ratio(aiSessions, siteSessions),
      bySource: Object.fromEntries(Object.entries(bySource).map(([k, v]) => [k, { sessions: v.size, share: ratio(v.size, siteSessions) }])),
      pricingViews: ai.pricing.size,
      aiToPricingRate: ratio(ai.pricing.size, aiSessions),
      proCtaClicks: ai.pro.size,
      checkoutStarts: ai.start.size,
      paidOrders: aiPaid,
      aiToPaidRate: ratio(aiPaid, aiSessions),
      attributedRevenueUsd: sum(ai.paid),
      topLandingPages: Object.entries(landing).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([page, sessions]) => ({ page, sessions })),
    },
    site: {
      sessions: siteSessions,
      pricingViews: site.pricing.size,
      sitePricingRate: ratio(site.pricing.size, siteSessions),
      paidOrders: sitePaid,
      telemetryPaidOrders: sitePaid,
      sitePaidRate: ratio(sitePaid, siteSessions),
      revenueUsd: sum(site.paid),
      // Authority for paid orders: Stripe-reconciled count. Telemetry success views can include untagged test checkouts.
      stripeReconciledPaidOrders: Number.isFinite(stripePaidOrders) ? stripePaidOrders : null,
    },
    attribution: {
      lastClickPaidOrders: aiPaid,
      firstClickPaidOrders: firstTouch.size,
      assistedOnlyPaidOrders: assistedOnly,
      selfReportedPaidOrders: selfAi.size,
      medianDaysFirstAiTouchToPurchase: medianDays,
      note: 'first click = first AI touch remembered in the browser (30 days, analytics consent only); assisted-only = bought in a session with no AI referrer',
    },
    ceiling: {
      selfReportedAiPaidOrders: selfAi.size,
      paidOrders: aiPaid + selfOnly,
      gap: selfOnly,
      note: 'gap = AI-self-reported buyers with no confirmed AI referrer: the hidden dark-funnel share',
    },
    selfReported: selfAll,
    aiBotHits: out.aiBotHits,
    aiBotByAgent: out.aiBotByAgent,
    revenueNote: `list price assumed ($${PRO_MONTHLY_LIST_USD}/mo) unless the event carries a value`,
  };
}

module.exports = {
  summarizeAiAgentFunnel,
  AI_SOURCES,
  AI_AGENT_REGEX,
  AI_BOT_USER_AGENTS,
  classifyAiSource,
  classifyAiBotUserAgent,
  labelForHost,
  labelForUtmSource,
};
