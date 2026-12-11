'use strict';

// OpenAI Ads measurement (AGENT-3841). Server side: build and send one Conversions API
// event when a live Stripe checkout completes. Everything here is a no-op until both
// OPENAI_ADS_PIXEL_ID and OPENAI_ADS_CAPI_KEY are set. No email, name or phone is sent.
// Docs: https://developers.openai.com/ads/conversions-api

const CAPI_ENDPOINT = 'https://bzr.openai.com/v1/events';
const INTEGRATION_SOURCE = 'thumbgate';
const MAX_ATTEMPTS = 3;
const SYNTHETIC_UA = /headlesschrome|playwright|puppeteer|phantomjs|thumbgatejourney|thumbgate-journey|lighthouse|curl\/|python-requests|node-fetch|undici/i;

function adsConfig(env = process.env) {
  const pixelId = String(env.OPENAI_ADS_PIXEL_ID || '').trim();
  const apiKey = String(env.OPENAI_ADS_CAPI_KEY || '').trim();
  return { pixelId, apiKey, enabled: Boolean(pixelId && apiKey) };
}

function isSyntheticUserAgent(userAgent) {
  return SYNTHETIC_UA.test(String(userAgent || ''));
}

function cleanText(value, max) {
  const text = String(value == null ? '' : value).trim();
  return text ? text.slice(0, max) : '';
}

// Origin and path only, whatever the browser sent: a query string can hold a prefilled email.
function httpUrlOrEmpty(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}${url.pathname}` : '';
  } catch {
    return '';
  }
}

// Lowercase, and drop a +tag from the local part so owner+ads@host matches owner@host.
function normalizeEmail(email) {
  const [local = '', domain = ''] = String(email || '').trim().toLowerCase().split('@');
  return `${local.split('+')[0]}@${domain}`;
}

function isOwnerEmail(email, env) {
  if (!email) return false;
  const owners = String(env.THUMBGATE_OWNER_EMAILS || '').split(/[\s,;]+/).filter(Boolean).map(normalizeEmail);
  return owners.includes(normalizeEmail(email));
}

// Returns the event body for one completed Stripe Checkout Session, or null when it must
// not be reported (test mode, unpaid, synthetic, owner's own purchase, no usable amount).
// The email is only used locally to skip owner purchases; it is never put in the payload.
function buildCapiEvent(session, env = process.env, nowMs = Date.now()) {
  if (!session || session.livemode !== true) return null;
  const metadata = session.metadata || {};
  if (metadata.synthetic === 'true' || metadata.probe === 'true') return null;
  // Opt-in only: the browser puts the ad references in checkout metadata solely after the visitor
  // chose Allow (and no GPC/DNT signal), so no references means no consent and nothing is reported.
  if (!cleanText(metadata.oai_oppref, 512) && !cleanText(metadata.oai_obref, 512)) return null;
  if (isOwnerEmail(session.customer_details?.email || session.customer_email, env)) return null;
  const amount = Number.isInteger(session.amount_total) ? session.amount_total : null;
  if (amount === null || amount <= 0) return null;
  const currency = cleanText(session.currency || 'usd', 3).toUpperCase();
  const sourceUrl = httpUrlOrEmpty(metadata.oai_source_url)
    || `${cleanText(env.THUMBGATE_PUBLIC_APP_ORIGIN, 200) || 'https://thumbgate.ai'}/pricing`;
  const isSubscription = session.mode === 'subscription';
  const createdMs = Number.isFinite(session.created) ? session.created * 1000 : nowMs;
  const timestampMs = Math.min(Math.max(createdMs, nowMs - 6 * 24 * 3600 * 1000), nowMs);
  const planId = cleanText(metadata.planId || 'pro', 64);
  const event = {
    id: cleanText(session.id, 255),
    type: isSubscription ? 'subscription_created' : 'order_created',
    timestamp_ms: timestampMs,
    action_source: 'web',
    source_url: sourceUrl,
    data: isSubscription
      ? { type: 'plan_enrollment', plan_id: planId, amount, currency }
      : { type: 'contents', amount, currency, contents: [{ id: planId, quantity: 1, amount, currency }] },
  };
  const oppref = cleanText(metadata.oai_oppref, 512);
  if (oppref) event.oppref = oppref;
  const obref = cleanText(metadata.oai_obref, 512);
  if (obref) event.user = { obref };
  return event;
}

async function postEvents(events, { env = process.env, fetchImpl = globalThis.fetch, validateOnly = false, sleep } = {}) {
  const cfg = adsConfig(env);
  if (!cfg.enabled) return { sent: false, reason: 'not_configured' };
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const body = JSON.stringify({
    integration_source: INTEGRATION_SOURCE,
    ...(validateOnly ? { validate_only: true } : {}),
    events,
  });
  let lastStatus = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetchImpl(`${CAPI_ENDPOINT}?pid=${encodeURIComponent(cfg.pixelId)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
        body,
      });
      lastStatus = res.status;
      if (res.ok) return { sent: true, status: res.status, attempts: attempt };
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break; // retrying a rejected body cannot help
    } catch (err) {
      lastStatus = `network:${err && err.code ? err.code : 'error'}`;
    }
    if (attempt < MAX_ATTEMPTS) await wait(250 * 2 ** (attempt - 1));
  }
  return { sent: false, reason: 'send_failed', status: lastStatus };
}

const PIXEL_PAGES = ['/', '/pricing', '/how-it-works', '/checkout/pro', '/success'];

// Browser loader served at /js/openai-ads-pixel.js. Empty unless both env vars are set and
// the caller is not a synthetic user agent. Consent is false until the visitor taps Allow;
// the choice is kept in localStorage. Only the pixel id (public) is embedded, never the key.
function renderPixelLoader(env = process.env, userAgent = '') {
  const cfg = adsConfig(env);
  if (!cfg.enabled || isSyntheticUserAgent(userAgent)) return '/* openai ads measurement off */\n';
  return `(function () {
  var PAGES = ${JSON.stringify(PIXEL_PAGES)};
  var path = location.pathname.replace(/\\/+$/, '') || '/';
  if (PAGES.indexOf(path) === -1) return;
  var KEY = 'tg_oai_consent';
  // Global Privacy Control or Do Not Track: load nothing and ask nothing, whatever was chosen before.
  try { if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1') return; } catch (_) {}
  var stored = ''; try { stored = localStorage.getItem(KEY) || ''; } catch (_) {}
  // Nothing from OpenAI is requested until the visitor has said yes: no script, no cookies, no pings.
  var booted = false;
  function boot() {
    if (booted) return; booted = true;
    window.oaiq = window.oaiq || function () { (window.oaiq.q = window.oaiq.q || []).push(arguments); };
    oaiq('consent', true);
    var s = document.createElement('script'); s.async = true; s.src = 'https://bzrcdn.openai.com/sdk/oaiq.min.js';
    document.head.appendChild(s);
    oaiq('init', { pixelId: ${JSON.stringify(cfg.pixelId)} });
    oaiq('measure', 'page_viewed', { type: 'contents', contents: [{ id: path }] });
    // Stripe-verified live purchase (the server sets this on /success only): counts toward the "Pro subscription" event.
    var buy = window.__tgOaiPurchase;
    if (buy && buy.id) oaiq('measure', 'subscription_created', { type: 'plan_enrollment', plan_id: String(buy.plan || 'pro') }, { event_id: String(buy.id) });
  }
  // The Pro interstitial form gets the same attribution fields the pricing flow sends, only after the visitor said yes.
  window.tgOaiAddFields = function (form) {
    if (!booted || !form) return;
    function cookie(n) { var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; } }
    var vals = { oai_oppref: cookie('__oppref'), oai_obref: cookie('__obref') };
    if (vals.oai_oppref || vals.oai_obref) vals.oai_source_url = location.origin + location.pathname;
    Object.keys(vals).forEach(function (k) {
      if (!vals[k]) return;
      var i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = String(vals[k]).slice(0, 512); form.appendChild(i);
    });
  };
  window.tgOaiCheckoutStarted = function (eventId) {
    if (!booted) return;
    oaiq('measure', 'checkout_started', { type: 'contents', contents: [{ id: 'pro', quantity: 1 }] }, eventId ? { event_id: String(eventId) } : undefined);
  };
  if (stored === 'yes') { boot(); return; }
  // The banner is for people who clicked an ad (oppref in the landing URL, remembered for the tab); everyone else sees nothing.
  var fromAd = /[?&]oppref=/.test(location.search);
  try { if (fromAd) sessionStorage.setItem('tg_oai_ad', '1'); else fromAd = sessionStorage.getItem('tg_oai_ad') === '1'; } catch (_) {}
  if (stored || !fromAd) return;
  function choose(yes) {
    try { localStorage.setItem(KEY, yes ? 'yes' : 'no'); } catch (_) {}
    if (yes) boot();
    bar.remove();
  }
  var bar = document.createElement('div');
  bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'Ad measurement choice');
  bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483000;max-width:560px;margin:0 auto;padding:12px 14px;background:#111;color:#fff;font:14px/1.4 system-ui,sans-serif;border-radius:10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;box-shadow:0 4px 18px rgba(0,0,0,.35)';
  var txt = document.createElement('span'); txt.style.flex = '1 1 240px';
  txt.textContent = 'Let OpenAI Ads measure whether an ad led you here? It sets two cookies. No email or name is shared. ';
  var more = document.createElement('a'); more.href = '/privacy#openai-ads'; more.textContent = 'Details'; more.style.color = '#9cf'; txt.appendChild(more);
  function btn(label, yes, bg) { var b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.style.cssText = 'min-height:44px;min-width:44px;padding:0 14px;border-radius:8px;border:1px solid #fff;font:inherit;cursor:pointer;background:' + bg + ';color:' + (yes ? '#111' : '#fff'); b.addEventListener('click', function () { choose(yes); }); return b; }
  bar.appendChild(txt); bar.appendChild(btn('Allow', true, '#fff')); bar.appendChild(btn('No thanks', false, 'transparent'));
  function mount() { document.body.appendChild(bar); }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
`;
}

// Fire and forget from the Stripe webhook. Never throws and never logs the key or the body.
async function reportCompletedCheckout(session, options = {}) {
  try {
    const env = options.env || process.env;
    if (!adsConfig(env).enabled) return { sent: false, reason: 'not_configured' };
    const event = buildCapiEvent(session, env, options.nowMs);
    if (!event) return { sent: false, reason: 'not_reportable' };
    return await postEvents([event], options);
  } catch {
    return { sent: false, reason: 'error' };
  }
}

module.exports = { adsConfig, isSyntheticUserAgent, buildCapiEvent, postEvents, reportCompletedCheckout, renderPixelLoader, CAPI_ENDPOINT };
