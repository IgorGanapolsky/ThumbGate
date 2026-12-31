'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const publicDir = path.join(__dirname, '..', 'public');
const pages = fs.readdirSync(publicDir).filter((name) => name.endsWith('.html'));

test('no public page calls posthog.capture without a PostHog loader on the same page', () => {
  const orphans = [];
  for (const name of pages) {
    const html = fs.readFileSync(path.join(publicDir, name), 'utf8');
    if (!/posthog\s*\.\s*capture\s*\(/.test(html)) continue;
    if (!/posthog\.com|posthog-js|posthog\.init|posthog\.load/i.test(html)) orphans.push(name);
  }
  assert.deepEqual(orphans, []);
});

const vm = require('node:vm');
const { resolveHostedBillingConfig } = require('../scripts/hosted-config');
const { __test__: { loadPublicMarketingTemplateHtml, injectPosthog, injectSiteFunnelScript } } = require('../src/api/server');
const key = ['phc', 'fixture_ingestion_token_not_real'].join('_');
const html = (page) => fs.readFileSync(path.join(publicDir, page), 'utf8');
const stub = (page) => html(page).match(/<script data-tg-posthog>([\s\S]*?)<\/script>/)?.[1];

test('home, pricing, install and every helper page initialize the proxied SDK once', () => {
  for (const page of pages) {
    if (!['index.html', 'pricing.html', 'install.html'].includes(page) && !/(tg-analytics|site-funnel)\.js/.test(html(page))) continue;
    assert.match(stub(page), /__POSTHOG_API_KEY__/, page);
    assert.match(stub(page), /posthog\.init\(key, \{ api_host: '\/ingest'/, page);
    assert.equal(stub(page), stub('index.html'));
    assert.equal(html(page).split('posthog.init(').length, 2);
  }
});

test('server substitutes only configured project tokens, including helper pages, never private pages', () => {
  for (const value of [undefined, '', '__POSTHOG_API_KEY__', 'phx_private', "phc_</script>", key]) {
    const env = { POSTHOG_API_KEY: value, THUMBGATE_POSTHOG_ENABLED: '1' };
    const config = resolveHostedBillingConfig({}, env);
    const expected = value === key ? key : '';
    for (const page of ['index.html', 'pricing.html', 'install.html']) {
      const file = path.join(publicDir, page);
      const rendered = loadPublicMarketingTemplateHtml(file, config);
      assert.ok(rendered.includes("tgPostHog('" + expected + "'"), page);
      assert.ok(!rendered.includes('__POSTHOG_API_KEY__'));
      assert.ok(!loadPublicMarketingTemplateHtml(file, config, { privacyOptOut: true }).includes(key));
    }
    const source = '<body><script src="/js/site-funnel.js" defer></script></body>';
    const result = injectPosthog(source, '/guide', {}, env);
    assert.equal(result.includes('posthog.init'), Boolean(expected));
    assert.equal(injectPosthog(result, '/guide', {}, env), result);
    for (const route of ['/r/a', '/receipt', '/receipts/a', '/sign-in', '/signin', '/success', '/checkout/pro', '/admin']) {
      assert.doesNotMatch(injectPosthog(html('index.html'), route, {}, env), /posthog\.init/);
    }
    for (const headers of [{ dnt: '1' }, { 'sec-gpc': '1' }]) {
      assert.doesNotMatch(injectPosthog(html('index.html'), '/', headers, env), /posthog\.init/);
    }
  }
});

test('project configuration requires the explicit shared enable flag', () => {
  for (const enabled of [undefined, '', '0', 'true']) {
    const env = { POSTHOG_API_KEY: key, THUMBGATE_POSTHOG_ENABLED: enabled };
    assert.equal(resolveHostedBillingConfig({}, env).posthogApiKey, '');
    assert.doesNotMatch(injectPosthog(html('index.html'), '/', {}, env), /posthog\.init/);
  }
  assert.equal(resolveHostedBillingConfig({}, { POSTHOG_API_KEY: key, THUMBGATE_POSTHOG_ENABLED: '1' }).posthogApiKey, key);
});

function boot({ token = key, consent = 'granted', scope = 'granted', signals = {}, pathname = '/pricing', search = '', referrer = '', hostname = 'thumbgate.ai' } = {}) {
  const scripts = [];
  const storage = { thumbgate_analytics_consent: consent, thumbgate_posthog_consent: scope };
  const context = {
    navigator: signals, Blob, URL, URLSearchParams, localStorage: { getItem: (name) => storage[name] },
    location: { pathname, search, hostname },
    document: { referrer, createElement: () => ({}), head: { appendChild: (s) => scripts.push(s) } },
    addEventListener: (name, cb) => { if (name === 'storage') context.onStorage = cb; },
  };
  context.window = context;
  vm.runInNewContext(html('tg-analytics.js'), context);
  vm.runInNewContext(stub('index.html').replace('__POSTHOG_API_KEY__', token), context);
  return { context, storage, scripts };
}

function extractInlineScript(doc) {
  const open = doc.indexOf('<script>');
  const close = open >= 0 ? doc.indexOf('</script>', open + 8) : -1;
  assert.ok(open >= 0 && close > open, 'expected inline <script> block in play.html');
  return doc.slice(open + 8, close);
}

// Run the real click handlers without loading external scripts, images or the SDK.
function demoUI(w) {
  const nodes = {};
  const node = (id) => nodes[id] ||= {
    children: [], focus() {}, getAttribute() { return null; }, setAttribute() {},
    addEventListener(type, cb) { this[type] = cb; }, querySelectorAll: () => [],
    appendChild(el) { this.children.push(el); },
  };
  Object.assign(w.document, { getElementById: node, documentElement: node('root'), addEventListener() {}, querySelectorAll: () => [] });
  node('td-reason').value = 'private reason';
  node('dots').children = [{}, {}, {}, {}];
  w.fetch = () => Promise.reject(new Error('offline'));
  w.setTimeout = () => {};
  const source = w.location.pathname === '/'
    ? html('index.html').match(/\(function initTeachDemo\(\)[\s\S]*?\n    \}\)\(\);/)[0]
    : extractInlineScript(html('play.html'));
  vm.runInNewContext(source, w);
  return node;
}

test('teach demo and /play count one answer and one revealed result per page, including replays', async () => {
  const env = { POSTHOG_API_KEY: key, THUMBGATE_POSTHOG_ENABLED: '1' };
  const rendered = injectPosthog(injectSiteFunnelScript(html('play.html'), { pathname: '/play' }), '/play', {}, env);
  assert.equal(rendered.split('posthog.init(').length, 2);
  for (const pathname of ['/', '/play']) {
    const { context: w } = boot({ pathname });
    const node = demoUI(w);
    const names = () => Array.from(w.posthog, ([, name]) => name);
    assert.deepEqual(names(), ['$pageview']);
    if (pathname === '/') {
      node('td-down').click();
      assert.deepEqual(names(), ['$pageview', 'demo_interacted']);
      node('td-new-session').click();
      assert.equal(node('td-more').hidden, false);
      assert.equal(names().at(-1), 'demo_result_viewed');
      node('td-reset').click();
      node('td-down').click();
      node('td-new-session').click();
    } else {
      for (const answer of ['fine', 'down']) {
        node(answer === 'fine' ? 'start' : 'again').click();
        if (answer === 'fine') assert.deepEqual(names(), ['$pageview']);
        for (let i = 0; i < 4; i++) {
          node(answer).click();
          if (answer === 'fine') assert.deepEqual(names(), ['$pageview', 'demo_interacted']);
          node('next').click();
        }
        assert.equal(node('next').textContent, 'See what happens');
        if (answer === 'fine') assert.equal(names().length, 2);
        node('next').click();
        assert.equal(node('s3').textContent, answer === 'fine' ? 'No warning' : 'Warned first');
        assert.equal(names().at(-1), 'demo_result_viewed');
        node('next').click();
      }
    }
    assert.deepEqual(names(), ['$pageview', 'demo_interacted', 'demo_result_viewed']);
    const sent = [];
    w.navigator.sendBeacon = (_, blob) => sent.push(blob);
    const distinct_id = '12345678-1111-4444-8888-000000000000';
    for (const [, event, props] of w.posthog.slice(1)) {
      assert.deepEqual({ ...props }, { page: pathname });
      const properties = { ...props, distinct_id, page: '/private', plan_id: 'pro', cta_id: 'hero_install_copy',
        reason: 'private', command: 'private', choice: 'down', $current_url: '/?private', utm_source: 'private' };
      assert.equal(w.posthog._i[0][1].before_send({ event, properties }), null);
      assert.deepEqual(JSON.parse(await sent.at(-1).text()).properties, {
        page: pathname, token: key, distinct_id, is_test: false, $process_person_profile: false, $geoip_disable: true,
      });
    }
    assert.equal(sent.length, 2);
  }
});

test('demo milestones require scope, a supported page and an in-order consented interaction', () => {
  for (const opts of [{ pathname: '/pricing' }, { consent: 'denied' }, { scope: null },
    { signals: { globalPrivacyControl: true } }, { signals: { doNotTrack: '1' } }]) {
    const { context: w } = boot({ pathname: '/play', ...opts });
    const events = [];
    w.posthog = { capture: (name) => events.push(name) };
    w.tgPostHogCapture('demo_interacted');
    w.tgPostHogCapture('demo_result_viewed');
    assert.deepEqual(events, []);
  }
  const { context: w, storage } = boot({ pathname: '/play.html', scope: null });
  w.tgPostHogCapture('demo_interacted');
  storage.thumbgate_posthog_consent = 'granted';
  w.tgPostHogConsent();
  w.tgPostHogCapture('demo_result_viewed');
  assert.equal(w.posthog.length, 1, 'no replay or orphan result after consent');
  w.tgPostHogCapture('demo_interacted');
  assert.deepEqual({ ...w.posthog[1][2] }, { page: '/play' });
  storage.thumbgate_posthog_consent = 'denied';
  w.onStorage({ key: 'thumbgate_posthog_consent' });
  w.tgPostHogCapture('demo_result_viewed');
  assert.equal(w.posthog.length, 0);
});

test('no SDK on missing config, opt-out, legacy or GA-only grants', () => {
  for (const opts of [{ token: '' }, { token: '__POSTHOG_API_KEY__' }, { consent: 'denied' }, { scope: null },
    { signals: { globalPrivacyControl: true } }, { signals: { doNotTrack: '1' } }]) {
    const { context, scripts } = boot(opts);
    assert.equal(scripts.length, 0);
    assert.equal(context.posthog, undefined);
  }
});

test('late grant, one pageview, SDK enrichment filtering, withdrawal while loading and cross-tab denial', async () => {
  const { context: w, storage, scripts } = boot({ consent: null });
  storage.thumbgate_analytics_consent = 'granted';
  w.tgPostHogConsent();
  w.tgPostHogConsent();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, '/ingest/static/array.js');
  assert.equal(w.posthog.length, 1);
  assert.equal(w.posthog[0][1], '$pageview');
  const config = w.posthog._i[0][1];
  assert.equal(config.api_host, '/ingest');
  assert.equal(config.ui_host, 'https://us.posthog.com');
  assert.equal(config.person_profiles, 'identified_only');
  assert.equal(config.autocapture, false);
  assert.equal(config.capture_pageview, false);
  assert.equal(config.disable_session_recording, true);
  const sent = [];
  w.navigator.sendBeacon = (url, blob) => { sent.push({ url, blob }); return false; };
  const event = { event: '$pageview', properties: { distinct_id: '12345678-1111-4444-8888-000000000000', email: 'private', is_test: true, $current_url: '/?secret', $referrer: 'private' }, $set: { name: 'private' } };
  assert.equal(config.before_send(event), null);
  assert.equal(sent[0].url, '/ingest/capture/');
  const payload = await sent[0].blob.text();
  assert.equal(JSON.parse(payload).event, '$pageview');
  assert.equal(JSON.parse(payload).properties.is_test, false);
  assert.doesNotMatch(payload, /private|secret/);
  assert.equal(config.before_send({ event: 'stripe_paid', properties: {} }), null);
  storage.thumbgate_analytics_consent = 'denied';
  w.onStorage({ key: 'thumbgate_analytics_consent' });
  assert.equal(w.posthog.length, 0);
  assert.equal(config.before_send(event), null);
  assert.equal(sent.length, 1);
});

test('/udemy attribution: pageview keeps plain utm tokens and the referrer hostname; /udemy cta ids are kept', async () => {
  const { context: w } = boot();
  const config = w.posthog._i[0][1];
  const sent = [];
  w.navigator.sendBeacon = (url, blob) => { sent.push(blob); return true; };
  const distinct_id = '12345678-1111-4444-8888-000000000000';
  const payload = async (i) => JSON.parse(await sent[i].text()).properties;

  config.before_send({ event: '$pageview', properties: { distinct_id, utm_source: 'udemy', utm_medium: 'course', utm_campaign: 'udemy_course', $referrer: 'https://www.udemy.com/course/x/?couponCode=abc' } });
  let props = await payload(0);
  assert.equal(props.utm_source, 'udemy');
  assert.equal(props.utm_medium, 'course');
  assert.equal(props.utm_campaign, 'udemy_course');
  assert.equal(props.referrer, 'www.udemy.com');
  assert.doesNotMatch(JSON.stringify(props), /couponCode|course.x/);

  const longHost = `${'a'.repeat(60)}.${'b'.repeat(60)}.com`;
  config.before_send({ event: '$pageview', properties: { distinct_id, utm_source: '<script>', utm_medium: 'a b', $referrer: `https://${longHost}/path` } });
  props = await payload(1);
  assert.equal('utm_source' in props, false);
  assert.equal('utm_medium' in props, false);
  assert.equal('referrer' in props, false, 'over-100-char referrer hostnames are omitted rather than truncated');

  for (const cta_id of ['udemy_course_link', 'udemy_npm', 'udemy_github', 'udemy_pro_checkout']) {
    w.tgPostHogCapture('cta_click', { cta_id, utm_source: 'udemy' });
    const queued = w.posthog[w.posthog.length - 1];
    assert.equal(queued[2].cta_id, cta_id);
    config.before_send({
      event: 'cta_click',
      properties: {
        distinct_id,
        ...queued[2],
        utm_source: 'udemy',
        utm_medium: 'course',
        utm_campaign: 'udemy_course',
        $referrer: 'https://www.udemy.com/course/x',
      },
    });
    props = await payload(sent.length - 1);
    assert.equal(props.cta_id, cta_id);
    assert.equal('utm_source' in props, false, 'utm kept on $pageview only');
    assert.equal('utm_medium' in props, false, 'utm_medium kept on $pageview only');
    assert.equal('utm_campaign' in props, false, 'utm_campaign kept on $pageview only');
    assert.equal('referrer' in props, false, 'referrer kept on $pageview only');
  }
  w.tgPostHogCapture('click_pro_cta', { cta_id: 'udemy_pro_checkout' });
  assert.equal('cta_id' in w.posthog[w.posthog.length - 1][2], false, 'udemy CTA ids stay scoped to cta_click');
  w.tgPostHogCapture('cta_click', { cta_id: 'not_allowlisted' });
  assert.equal('cta_id' in w.posthog[w.posthog.length - 1][2], false);
});

test('/udemy funnel: every consented event on /udemy carries the fixed source "udemy"; other pages do not', async () => {
  const { context: w } = boot();
  const config = w.posthog._i[0][1];
  const sent = [];
  w.navigator.sendBeacon = (url, blob) => { sent.push(blob); return true; };
  const distinct_id = '12345678-1111-4444-8888-000000000000';
  const payload = async (i) => JSON.parse(await sent[i].text()).properties;

  w.location.pathname = '/udemy';
  for (const cta_id of ['udemy_pro_checkout', 'udemy_team_trial', 'udemy_walkthrough']) {
    w.tgPostHogCapture('cta_click', { cta_id });
    config.before_send({ event: 'cta_click', properties: { distinct_id, ...w.posthog[w.posthog.length - 1][2] } });
    const props = await payload(sent.length - 1);
    assert.equal(props.cta_id, cta_id);
    assert.equal(props.source, 'udemy');
    assert.equal(props.page, '/udemy');
  }
  config.before_send({ event: '$pageview', properties: { distinct_id, utm_source: 'udemy', utm_campaign: 'udemy_bridge' } });
  let props = await payload(sent.length - 1);
  assert.equal(props.source, 'udemy');
  assert.equal(props.utm_campaign, 'udemy_bridge');

  w.location.pathname = '/pricing';
  w.tgPostHogCapture('cta_click', { cta_id: 'pricing_pro_checkout', source: 'udemy' });
  config.before_send({ event: 'cta_click', properties: { distinct_id, ...w.posthog[w.posthog.length - 1][2], source: 'spoofed' } });
  props = await payload(sent.length - 1);
  assert.equal('source' in props, false, 'source is only the fixed /udemy label, never caller-supplied');
});

test('AGENT-4785: consented Medium landing records landing utm_source/utm_medium/utm_campaign on initial $pageview, strips extra query/path data, and honors non-consent/GPC/DNT', async () => {
  const mediumSearch = '?utm_source=medium&utm_medium=article&utm_campaign=test-slug&email=private@example.com&ref_code=leak_me';
  const referrer = 'https://medium.com/p/429a3630c58f?source=friends_link';
  const pathname = '/learn/how-we-test-whether-learned-rules-help';

  for (const blocked of [
    { consent: null },
    { consent: 'denied' },
    { scope: null },
    { signals: { globalPrivacyControl: true } },
    { signals: { doNotTrack: '1' } },
  ]) {
    const { context, scripts } = boot({ ...blocked, pathname, search: mediumSearch, referrer });
    assert.equal(scripts.length, 0);
    assert.equal(context.posthog, undefined);
  }

  const { context: w } = boot({ pathname, search: mediumSearch, referrer });
  assert.equal(w.posthog[0][1], '$pageview');
  assert.deepEqual(JSON.parse(JSON.stringify(w.posthog[0][2])), {
    page: '/learn/how-we-test-whether-learned-rules-help',
    utm_source: 'medium',
    utm_medium: 'article',
    utm_campaign: 'test-slug',
    referrer: 'medium.com',
  });

  const sent = [];
  w.navigator.sendBeacon = (_url, blob) => { sent.push(blob); return true; };
  w.posthog._i[0][1].before_send({
    event: '$pageview',
    properties: {
      distinct_id: '12345678-1111-4444-8888-000000000000',
      ...w.posthog[0][2],
      $current_url: `https://thumbgate.ai${pathname}${mediumSearch}`,
    },
  });
  const wire = await sent[0].text();
  const parsed = JSON.parse(wire);
  assert.equal(parsed.properties.utm_source, 'medium');
  assert.equal(parsed.properties.utm_medium, 'article');
  assert.equal(parsed.properties.utm_campaign, 'test-slug');
  assert.equal(parsed.properties.referrer, 'medium.com');
  assert.doesNotMatch(wire, /private@example\.com|leak_me|friends_link|429a3630c58f|\$current_url/);

  w.tgPostHogCapture('cta_click', { cta_id: 'hero_install_copy_primary', utm_source: 'medium' });
  w.posthog._i[0][1].before_send({
    event: 'cta_click',
    properties: { distinct_id: '12345678-1111-4444-8888-000000000000', ...w.posthog[w.posthog.length - 1][2] },
  });
  const ctaProps = JSON.parse(await sent[1].text()).properties;
  assert.equal('utm_source' in ctaProps, false);
  assert.equal('referrer' in ctaProps, false);
});

test('AGENT-4785: an explicit referrer hostname survives the second beforeSend filter', async () => {
  const { context: w } = boot({
    pathname: '/pricing',
    search: '?utm_source=medium',
    referrer: 'https://medium.com/p/abc',
  });
  w.tgPostHogCapture('$pageview', { $referrer: 'https://example.org/path', utm_source: 'newsletter' });
  const queued = w.posthog[w.posthog.length - 1][2];
  assert.equal(queued.referrer, 'example.org');
  assert.equal(queued.utm_source, 'newsletter');
  const sent = [];
  w.navigator.sendBeacon = (_url, blob) => { sent.push(blob); return true; };
  w.posthog._i[0][1].before_send({
    event: '$pageview',
    properties: { distinct_id: '12345678-1111-4444-8888-000000000000', ...queued },
  });
  const wire = JSON.parse(await sent[0].text());
  assert.equal(wire.properties.referrer, 'example.org');
  assert.equal(wire.properties.utm_source, 'newsletter');
  assert.doesNotMatch(await sent[0].text(), /example\.org\/path|medium\.com/);
});
