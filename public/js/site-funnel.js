// Site-wide funnel helpers for thumbgate.ai, added to public pages by scripts/site-funnel-tag.js.
//
// 1. "Get Pro" goes straight to Stripe. A click on any same-site link to /checkout/pro asks the server for a
//    single-use click token (the same human-click gate the checkout page uses) and posts to /go/pro-direct
//    (or /go/pro-annual), which answers with a redirect to Stripe Checkout. Crawlers never run this, so a bare
//    GET of /checkout/pro still only shows the one-button page and never opens a Stripe session.
//    If anything fails, the link is followed as before.
// 2. Every element with data-cta-id, every install-command copy and the in-browser tester send one event to
//    GA4 (consent mode decides what GA keeps) and to the first-party /v1/telemetry/ping. GPC/DNT visitors send nothing.
(function () {
  'use strict';
  if (window.__tgSiteFunnel) return;
  window.__tgSiteFunnel = true;

  var ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'creator', 'community',
    'post_id', 'comment_id', 'campaign_variant', 'offer_code', 'install_id', 'trace_id', 'acquisition_id', 'visitor_id',
    'cta_id', 'cta_placement', 'plan_id', 'billing_cycle', 'seat_count', 'landing_path', 'referrer_host'];

  function optedOut() {
    try {
      return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1';
    } catch (_) { return false; }
  }

  function clean(value, max) {
    return String(value == null ? '' : value).replace(/[^\w:./-]/g, '_').slice(0, max || 80);
  }

  // ---- AI-assistant click detector ---------------------------------------------------------------------------
  // A human who clicks a link inside a ChatGPT / Perplexity / Claude / Gemini answer lands with an AI referrer host
  // or utm_source. Detect it once per visit (utm first, it survives more often), keep it for the session, send one
  // ai_agent_click, and attach it to every later event so it travels with pricing views, checkout and the purchase.
  // Keep the host list in step with scripts/ai-referrer.js (tests/ai-referrer.test.js checks they match).
  var AI_SOURCES = [
    ['chatgpt', ['chatgpt.com', 'chat.openai.com', 'openai.com']], ['perplexity', ['perplexity.ai']],
    ['claude', ['claude.ai', 'anthropic.com']], ['gemini', ['gemini.google.com']],
    ['copilot', ['copilot.microsoft.com']], ['deepseek', ['deepseek.com']], ['grok', ['grok.com']],
    ['meta_ai', ['meta.ai']], ['you', ['you.com']], ['poe', ['poe.com']]
  ];
  function aiLabelForHost(host) {
    host = String(host || '').toLowerCase();
    for (var i = 0; i < AI_SOURCES.length; i++) {
      for (var j = 0; j < AI_SOURCES[i][1].length; j++) {
        var h = AI_SOURCES[i][1][j];
        if (host === h || host.slice(-(h.length + 1)) === '.' + h) return AI_SOURCES[i][0];
      }
    }
    return null;
  }
  function aiLabelForUtm(utm) {
    utm = String(utm || '').toLowerCase();
    if (!utm) return null;
    if (utm.indexOf('chatgpt') > -1 || utm === 'openai') return 'chatgpt';
    var names = ['perplexity', 'claude', 'gemini', 'copilot', 'deepseek', 'grok'];
    for (var i = 0; i < names.length; i++) if (utm.indexOf(names[i]) > -1) return names[i];
    var asHost = aiLabelForHost(utm);
    if (asHost) return asHost;
    if (utm === 'ai' || utm === 'ai_agent' || utm === 'ai_search' || utm.indexOf('ai_') === 0 || utm.indexOf('agent') > -1) return 'ai_other';
    return null;
  }
  function refHost() {
    try { return document.referrer ? new URL(document.referrer).hostname.toLowerCase() : ''; } catch (_) { return ''; }
  }
  function aiSource() {
    try { var kept = sessionStorage.getItem('tg_ai_source'); if (kept) return kept; } catch (_) {}
    return null;
  }
  (function detectAiClick() {
    if (optedOut() || aiSource()) return;
    var label = null;
    try { label = aiLabelForUtm(new URLSearchParams(location.search).get('utm_source')); } catch (_) {}
    var host = refHost();
    if (!label) label = aiLabelForHost(host);
    if (!label) return;
    try { sessionStorage.setItem('tg_ai_source', label); if (host && !aiLabelForHost(location.hostname)) sessionStorage.setItem('tg_ai_ref_host', host); } catch (_) {}
    window.__tgAiSource = label;
  })();

  // First AI touch, remembered for 30 days in this browser so a later Direct visit that buys still counts as AI-assisted.
  // First-party localStorage, and only after the visitor accepts analytics on the banner (never for GPC/DNT).
  var FIRST_AI_KEY = 'tg_first_ai';
  var FIRST_AI_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  function analyticsGranted() {
    try { return localStorage.getItem('thumbgate_analytics_consent') === 'granted'; } catch (_) { return false; }
  }
  function firstAiTouch() {
    if (optedOut() || !analyticsGranted()) return null;
    try {
      var t = JSON.parse(localStorage.getItem(FIRST_AI_KEY) || 'null');
      if (t && t.source && t.at && Date.now() - t.at < FIRST_AI_TTL_MS) return t;
      if (t) localStorage.removeItem(FIRST_AI_KEY);
    } catch (_) {}
    return null;
  }
  function rememberFirstAi() {
    var label = aiSource();
    if (!label || firstAiTouch() || !analyticsGranted()) return;
    try { localStorage.setItem(FIRST_AI_KEY, JSON.stringify({ source: label, at: Date.now() })); } catch (_) {}
  }
  window.tgFirstAiTouch = firstAiTouch;
  window.addEventListener('storage', rememberFirstAi);
  // The banner choice can arrive after load: try again on the next click or pageshow, once consent exists.
  document.addEventListener('click', rememberFirstAi, true);
  rememberFirstAi();
  (function setFirstAiProperty() {
    var t = firstAiTouch();
    try { if (t && typeof window.gtag === 'function') window.gtag('set', 'user_properties', { first_ai_source: t.source }); } catch (_) {}
  })();

  function track(name, props) {
    if (optedOut()) return;
    var p = props || {};
    p.page = p.page || location.pathname;
    var ai = aiSource();
    if (ai) p.ai_source = ai;
    // Keep the existing first-party, GA and Plausible event names and counts.
    if (window.tgTrack && ['hero_install_copy_primary', 'hero_install_copy', 'nav_install_free'].includes(p.cta_id)) {
      window.tgTrack('install_click', p, true);
    } else if (window.tgPostHogCapture) {
      window.tgPostHogCapture(name, p);
    }
    try { if (typeof window.gtag === 'function') window.gtag('event', name, p); } catch (_) {}
    try { if (typeof window.plausible === 'function') window.plausible(name, { props: p }); } catch (_) {}
    try {
      // First-party ingestion (scripts/telemetry-analytics.js) reads camelCase fields; the GA-style
      // names above are for gtag. `source` is left out on purpose: it would be stored as the utm source.
      var here = new URLSearchParams(location.search);
      var utm = storedUtm();
      var body = JSON.stringify({
        event: name,
        clientType: 'web',
        page: location.pathname,
        ctaId: p.cta_id || undefined,
        ctaPlacement: p.cta_placement || p.placement || undefined,
        utmSource: here.get('utm_source') || utm.utm_source || undefined,
        utmMedium: here.get('utm_medium') || utm.utm_medium || undefined,
        utmCampaign: here.get('utm_campaign') || utm.utm_campaign || undefined,
        utmContent: here.get('utm_content') || utm.utm_content || undefined,
        planId: p.plan_id || undefined,
        aiSource: ai || undefined,
        firstAiSource: (firstAiTouch() || {}).source,
        firstAiAt: (firstAiTouch() || {}).at ? new Date(firstAiTouch().at).toISOString() : undefined,
        referrer: refHost() ? 'https://' + refHost() + '/' : undefined,
        landingPath: p.landing_page || undefined,
        value: p.value,
        currency: p.currency
      });
      if (navigator.sendBeacon) { navigator.sendBeacon('/v1/telemetry/ping', new Blob([body], { type: 'application/json' })); return; }
      fetch('/v1/telemetry/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    } catch (_) {}
  }
  window.tgFunnelTrack = track;

  // Where an install command was copied from: the campaign that brought the visitor, else the page.
  function installRef() {
    var utm = '';
    try { utm = new URLSearchParams(location.search).get('utm_source') || ''; } catch (_) {}
    if (!utm) { try { utm = (JSON.parse(sessionStorage.getItem('tg_utm') || '{}').utm_source) || ''; } catch (_) {} }
    var ref = String(utm).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (ref.length < 2) {
      var path = location.pathname.replace(/\.html$/, '').replace(/^\/+|\/+$/g, '');
      ref = path ? path.split('/').pop().toLowerCase().replace(/[^a-z0-9_-]/g, '-') : 'home';
    }
    return ref.slice(0, 32);
  }
  window.tgInstallRef = installRef;

  // Every data-cta-id click, once. Install copies and Pro checkout clicks get their own names as well.
  document.addEventListener('click', function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest('[data-cta-id],[data-copy-install],[data-copy-plugin]') : null;
    // Links with data-offer-link already send their own cta_click from the page script.
    if (!target || target.hasAttribute('data-offer-link')) return;
    var ctaId = clean(target.getAttribute('data-cta-id') || 'unlabelled');
    var placement = clean(target.getAttribute('data-cta-placement') || '');
    if (target.hasAttribute('data-copy-install') || target.hasAttribute('data-copy-plugin')) {
      track('install_copy', { cta_id: ctaId, ref: installRef(), route: target.hasAttribute('data-copy-plugin') ? 'plugin' : 'script' });
      return;
    }
    track('cta_click', { cta_id: ctaId, cta_placement: placement, href: clean((target.getAttribute('href') || '').split('?')[0], 120) });
  }, true);

  // ---- Direct checkout -------------------------------------------------------------------------------------
  var gestureSeen = false;
  function markGesture(ev) { if (ev && ev.isTrusted) gestureSeen = true; }
  document.addEventListener('pointerdown', markGesture, true);
  document.addEventListener('keydown', markGesture, true);

  function checkoutUrlOf(link) {
    var href = link.getAttribute('href') || '';
    if (!href) return null;
    try {
      var url = new URL(href, location.href);
      if (url.origin !== location.origin || url.pathname !== '/checkout/pro') return null;
      return url;
    } catch (_) { return null; }
  }

  function storedUtm() {
    try { return JSON.parse(sessionStorage.getItem('tg_utm') || '{}') || {}; } catch (_) { return {}; }
  }

  // OpenAI Ads attribution (AGENT-3841). The pixel loader only exists, and the SDK only writes its cookies, after the
  // visitor taps Allow on its banner; obref is sent only while that choice is "yes". Nothing is added for GPC/DNT.
  function readCookie(name) {
    var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    try { return m ? decodeURIComponent(m[1]) : ''; } catch (_) { return ''; }
  }
  function addOpenAiAdsFields(fields) {
    if (optedOut()) return;
    var consent = ''; try { consent = localStorage.getItem('tg_oai_consent') || ''; } catch (_) {}
    if (consent !== 'yes') return;
    var oppref = readCookie('__oppref');
    var obref = readCookie('__obref');
    if (oppref) fields.oai_oppref = oppref;
    if (obref) fields.oai_obref = obref;
    // Origin and path only: a query string can carry a prefilled email or other personal data.
    if (oppref || obref) fields.oai_source_url = location.origin + location.pathname;
  }

  // How the click was made, for the checkout record in Stripe (see the privacy page). Never blocks a purchase.
  function visitFacts() {
    try {
      if (optedOut()) return { optOut: true };
      var from = document.referrer;
      return {
        automated: typeof navigator.webdriver === 'boolean' ? navigator.webdriver : null,
        fromSite: !!from && new URL(from).origin === location.origin,
        seconds: performance.now() / 1000
      };
    } catch (_) {}
  }

  function postToStripe(link, url) {
    var params = url.searchParams;
    var annual = params.get('billing_cycle') === 'annual';
    var fields = {};
    var utm = storedUtm();
    var here = new URLSearchParams(location.search);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach(function (k) {
      fields[k] = here.get(k) || utm[k] || '';
    });
    ATTRIBUTION_KEYS.forEach(function (k) { if (params.get(k)) fields[k] = params.get(k); });
    // Unknown UTM values stay absent: /go/pro-direct restores the landing-UTM cookie first,
    // then fills the tracked link's own defaults (website / checkout_interstitial / campaign).
    fields.cta_id = fields.cta_id || link.getAttribute('data-cta-id') || 'direct_checkout';
    fields.cta_placement = fields.cta_placement || link.getAttribute('data-cta-placement') || location.pathname;
    fields.landing_path = fields.landing_path || location.pathname;
    fields.plan_id = 'pro';
    var ai = aiSource();
    if (ai) {
      // The landing referrer is lost by the time Stripe returns: keep the AI label in utm_source when none was set.
      if (!fields.utm_source) fields.utm_source = ai;
      var keptHost = ''; try { keptHost = sessionStorage.getItem('tg_ai_ref_host') || ''; } catch (_) {}
      if (keptHost) fields.referrer_host = keptHost;
    }
    fields.billing_cycle = annual ? 'annual' : 'monthly';
    addOpenAiAdsFields(fields);

    return fetch('/v1/checkout/click-token', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buttonId: clean(fields.cta_id), landingPage: location.pathname, visit: visitFacts() })
    }).then(function (r) {
      if (!r.ok) throw new Error('token ' + r.status);
      return r.json();
    }).then(function (data) {
      if (!data || !data.token) throw new Error('no token');
      var form = document.createElement('form');
      form.method = 'POST';
      form.action = annual ? '/go/pro-annual' : '/go/pro-direct';
      form.style.display = 'none';
      fields.click_token = data.token;
      try { if (typeof window.tgOaiCheckoutStarted === 'function') window.tgOaiCheckoutStarted(data.token); } catch (_) {}
      Object.keys(fields).forEach(function (k) {
        if (!fields[k]) return;
        var input = document.createElement('input');
        input.type = 'hidden';
        input.name = k;
        // A cut token is an invalid token.
        input.value = k === 'click_token' ? fields[k] : String(fields[k]).slice(0, 512);
        form.appendChild(input);
      });
      document.body.appendChild(form);
      track('checkout_direct_post', { cta_id: clean(fields.cta_id), plan_id: 'pro', billing_cycle: fields.billing_cycle, value: annual ? 149 : 19, currency: 'USD', route: 'direct' });
      try { if (typeof window.tgPostHogCapture === 'function') window.tgPostHogCapture('checkout_stripe_redirect', { plan_id: 'pro', billing_cycle: fields.billing_cycle }); } catch (_) {}
      form.submit();
    });
  }

  // Coming back from Stripe with the Back button restores this page from the cache: free the links again.
  function clearBusy(a) {
    a.removeAttribute('data-busy');
    a.removeAttribute('aria-busy');
    var orig = a.getAttribute('data-orig-label');
    if (orig !== null) {
      a.textContent = orig;
      a.removeAttribute('data-orig-label');
    }
  }
  window.addEventListener('pageshow', function () {
    document.querySelectorAll('a[data-busy="1"]').forEach(clearBusy);
  });

  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    if (!ev.isTrusted || !gestureSeen) return;
    var link = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!link || link.hasAttribute('data-no-direct-checkout') || (link.target && link.target !== '_self')) return;
    var url = checkoutUrlOf(link);
    if (!url || url.searchParams.get('plan_id') === 'team') return;
    if (!window.fetch || link.getAttribute('data-busy') === '1') return;
    ev.preventDefault();
    link.setAttribute('data-busy', '1');
    link.setAttribute('aria-busy', 'true');
    if (typeof link.textContent === 'string' && link.textContent.trim()) {
      link.setAttribute('data-orig-label', link.textContent);
      link.textContent = 'Opening Stripe...';
    }
    postToStripe(link, url).catch(function () {
      clearBusy(link);
      location.href = url.toString();
    });
  });
  // ---- AI click, pricing view and Pro CTA events -----------------------------------------------------------------
  // ai_agent_click fires once per visit that arrived from an AI assistant; view_pricing on the pricing page (and the
  // Pro checkout page's own funnel starts there); click_pro_cta on any link into /checkout/pro.
  (function funnelEvents() {
    if (optedOut()) return;
    var label = window.__tgAiSource;
    if (label) track('ai_agent_click', { ai_source: label, landing_page: location.pathname, page_path: location.pathname });
    if (/^\/pricing\/?$/.test(location.pathname)) {
      track('view_pricing', { page_location: location.pathname, source: refHost() || 'direct' });
      // PostHog funnel step name; PostHog only, so GA, Plausible and first-party counts stay unchanged.
      try { if (typeof window.tgPostHogCapture === 'function') window.tgPostHogCapture('pricing_viewed', {}); } catch (_) {}
    }
  })();
  document.addEventListener('click', function (ev) {
    var link = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!link || !checkoutUrlOf(link)) return;
    var planId = checkoutUrlOf(link).searchParams.get('plan_id') === 'team' ? 'team' : 'pro';
    track('click_pro_cta', { plan_id: planId, cta_id: clean(link.getAttribute('data-cta-id') || 'pro_link'), source: refHost() || 'direct' });
    try {
      if (typeof window.tgPostHogCapture === 'function') window.tgPostHogCapture('checkout_cta_clicked', {
        plan_id: planId, billing_cycle: checkoutUrlOf(link).searchParams.get('billing_cycle') === 'annual' ? 'annual' : 'monthly'
      });
    } catch (_) {}
  }, true);
})();
