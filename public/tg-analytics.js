// Shared event helper for thumbgate.ai. PostHog requires a scoped public grant.
(function () {
  // Each demo can reach these milestones in order once per page load, including replays.
  var demoSteps = ['demo_interacted', 'demo_result_viewed'];
  var nextDemoStep = 0;
  var events = ['$pageview', 'install_click', 'install_copy', 'cta_click', 'click_pro_cta', 'checkout_direct_post',
    'view_pricing', 'pricing_view', 'matrix_view', 'ai_agent_click',
    'pricing_viewed', 'checkout_cta_clicked', 'checkout_stripe_redirect', 'pilot_requested'].concat(demoSteps);
  var dimensions = {
    cta_id: ['hero_install_copy_primary', 'hero_install_copy', 'nav_install_free', 'pricing_team_seats_checkout',
      'pricing_pro_checkout', 'pricing_pro_annual_checkout', 'hero_pro_link', 'hero_pro_checkout', 'nav_pro_checkout'],
    plan_id: ['pro', 'team'], route: ['plugin', 'script'], billing_cycle: ['monthly', 'annual']
  };
  var udemyCtaIds = ['udemy_course_link', 'udemy_npm', 'udemy_github', 'udemy_pro_checkout',
    'udemy_team_trial', 'udemy_walkthrough', 'udemy_guide', 'udemy_install_page', 'udemy_home'];
  // Campaign attribution kept on $pageview only: utm_* values must be short plain tokens, and the
  // referrer is reduced to its http(s) hostname so no path, query or other URL data is sent.
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'];
  function attribution(input) {
    var out = {};
    if (!input) return out;
    UTM_KEYS.forEach(function (k) {
      var v = input[k];
      if (typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v)) out[k] = v;
    });
    var ref = input.$referrer || input.referrer;
    if (typeof ref === 'string' && ref) {
      var host = '';
      try {
        var u = new URL(ref);
        host = u.hostname ? u.hostname.toLowerCase() : '';
        if (!((u.protocol === 'https:' || u.protocol === 'http:') && host)) host = '';
      } catch (_) {
        // A prior safeProps pass already reduced the referrer to a hostname.
        // Accept that hostname only when it is exactly a bare host, so the
        // second beforeSend filter does not drop an explicit referrer.
        try {
          var bare = ref.toLowerCase();
          var v = new URL('https://' + ref);
          if (!v.username && !v.password && !v.port && v.pathname === '/' && !v.search && !v.hash && v.hostname && v.hostname.toLowerCase() === bare && bare.includes('.')) {
            host = bare;
          }
        } catch (_) {}
      }
      if (host && host.length <= 100 && host !== location.hostname) out.referrer = host;
    }
    return out;
  }
  function readLandingAttribution() {
    var raw = {};
    try {
      var q = new URLSearchParams(location.search || '');
      UTM_KEYS.forEach(function (k) {
        var v = q.get(k);
        if (v !== null) raw[k] = v;
      });
    } catch (_) {}
    try {
      if (typeof document !== 'undefined' && document.referrer) raw.referrer = document.referrer;
    } catch (_) {}
    return attribution(raw);
  }
  function consented() {
    try {
      return navigator.globalPrivacyControl !== true && navigator.doNotTrack !== '1' && window.doNotTrack !== '1'
        && window.localStorage.getItem('thumbgate_analytics_consent') === 'granted'
        && window.localStorage.getItem('thumbgate_posthog_consent') === 'granted';
    } catch (_) { return false; }
  }
  function safeProps(input, eventName) {
    var page = location.pathname.replace(/\.html$/, '').replace(/\/$/, '') || '/';
    if (location.pathname === '/tiktok.html') page = '/tiktok-demo';
    if (page === '/index') page = '/';
    // Never attach commands, reasons, choices or other dimensions to a demo milestone.
    if (demoSteps.includes(eventName)) return page === '/' || page === '/play' ? { page: page } : null;
    if (page === '/' && eventName === 'cta_click' && input) {
      if (input.cta_id === 'hero_interactive_demo') return { page: page, cta_id: 'hero_interactive_demo' };
      // site-funnel also observes these two buttons. Use the rendered milestones only.
      if (input.cta_id === 'teach_demo_thumbs_down' || input.cta_id === 'teach_demo_new_session') return null;
    }
    var props = { page: ['/', '/play', '/pricing', '/install', '/grok', '/udemy', '/tiktok-demo', '/sneak', '/host-matrix', '/pilot', '/break-it', '/calculator', '/graph', '/demo', '/learn/how-we-test-whether-learned-rules-help', '/learn/compromised-vendor-phishing-ai-agents'].includes(page) ? page : 'other' };
    // /udemy funnel attribution: a fixed label from the page path (never from the URL or a form), so every
    // consented event on the Udemy page can be tied back to the course. Other pages are unchanged.
    if (page === '/udemy') props.source = 'udemy';
    // Only the demo template's fixed setup links are reportable. Votes stay on the device.
    if (page === '/tiktok-demo' && eventName === 'cta_click' && input &&
        ['tiktok_handoff', 'tiktok_setup', 'tiktok_command'].includes(input.cta_id)) {
      props.cta_id = input.cta_id;
    }
    if (eventName === '$pageview' && consented()) {
      var landing = readLandingAttribution();
      Object.keys(landing).forEach(function (k) { props[k] = landing[k]; });
      var explicit = attribution(input);
      Object.keys(explicit).forEach(function (k) { props[k] = explicit[k]; });
    }
    Object.keys(dimensions).forEach(function (field) {
      if (!input) return;
      var val = input[field];
      if (dimensions[field].includes(val) || (field === 'cta_id' && eventName === 'cta_click' && udemyCtaIds.includes(val))) props[field] = val;
    });
    return props;
  }
  function capture(name, props) {
    try {
      if (!window.posthog || !consented() || !events.includes(name)) return;
      var safe = safeProps(props, name);
      var step = demoSteps.indexOf(name);
      if (!safe || (step !== -1 && step !== nextDemoStep)) return;
      window.posthog.capture(name, safe);
      if (step !== -1) nextDemoStep++;
    } catch (_) {}
  }
  window.tgPostHogCapture = capture;
  window.tgPostHog = function (key, init) {
    if (!/^phc_[a-zA-Z0-9_-]{16,}$/.test(key) || window.tgPostHogConsent) return;
    var started = false;
    // The SDK adds URLs, referrers and other properties after capture. Rebuild the
    // wire event here so even SDK-added metadata cannot contain form or URL data.
    function beforeSend(data) {
      if (!consented() || !events.includes(data.event)) return null;
      var props = safeProps(data.properties, data.event);
      if (!props) return null;
      props.token = key;
      props.is_test = false;
      props.$process_person_profile = false;
      props.$geoip_disable = true;
      var id = data.properties && data.properties.distinct_id;
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return null;
      props.distinct_id = id;
      // The SDK retries failed beacons after withdrawal. Own the single attempt
      // and return null so the SDK neither duplicates nor queues this payload.
      try {
        var payload = JSON.stringify({ api_key: key, event: data.event, properties: props });
        navigator.sendBeacon('/ingest/capture/', new Blob([payload], { type: 'application/json' }));
      } catch (_) {}
      return null;
    }
    function sync() {
      try {
        if (!consented()) {
          if (started && Array.isArray(window.posthog)) window.posthog.length = 0;
          return;
        }
        if (started || window.posthog) return;
        started = true;
        // Minimal PostHog snippet queue. array.js consumes _i and replays capture calls.
        var q = window.posthog = [];
        q._i = [];
        q.people = [];
        q.__SV = 1;
        q.init = function (token, options) { q._i.push([token, options, 'posthog']); };
        q.capture = function (name, props) { q.push(['capture', name, props]); };
        init(q, key, {
          capture_pageview: false, capture_pageleave: false, autocapture: false, capture_exceptions: false,
          disable_session_recording: true, disable_surveys: true, advanced_disable_feature_flags: true,
          advanced_disable_flags: true, disable_external_dependency_loading: true, disable_web_experiments: true,
          persistence: 'memory', request_batching: false, api_transport: 'sendBeacon', before_send: beforeSend
        });
        capture('$pageview');
        var script = document.createElement('script');
        script.async = true;
        script.referrerPolicy = 'no-referrer';
        script.src = '/ingest/static/array.js';
        document.head.appendChild(script);
      } catch (_) {}
    }
    window.tgPostHogConsent = sync;
    window.addEventListener('storage', sync);
    sync();
  };

  function tgTrack(name, params, posthogOnly) {
    capture(name, params);
    if (posthogOnly === true) return;
    var p = params || {};
    try {
      if (typeof window.gtag === 'function') window.gtag('event', name, p);
    } catch (e) {}
    try {
      if (typeof window.plausible === 'function') window.plausible(name, { props: p });
    } catch (e) {}
  }

  function tgUtm() {
    var out = {};
    try {
      var stored = sessionStorage.getItem('tg_utm');
      if (stored) return JSON.parse(stored);
    } catch (e) {}
    try {
      var q = new URLSearchParams(window.location.search);
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].forEach(function (k) {
        var v = q.get(k);
        if (v) out[k] = v;
      });
      if (Object.keys(out).length) sessionStorage.setItem('tg_utm', JSON.stringify(out));
    } catch (e) {}
    return out;
  }

  window.tgTrack = tgTrack;
  window.tgUtm = tgUtm;
})();
