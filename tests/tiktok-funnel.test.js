'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('/tiktok mobile funnel ships interactive Allow/Warn/Block test, laptop handoff, video demo, and PostHog loader without innerHTML', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'tiktok.html'), 'utf8');
  assert.match(html, /Would you let your AI agent run this\?/);
  assert.match(html, /\/media\/thumbgate-gate-demo\.mp4/);
  assert.match(html, /Email install command to my laptop/);
  assert.match(html, /utm_source=tiktok/);
  assert.match(html, /<script src="\/tg-analytics\.js"><\/script>/);
  assert.match(html, /window\.tgPostHog/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);

  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
  assert.match(server, /pathname === '\/tiktok-demo'/);
  const analytics = fs.readFileSync(path.join(ROOT, 'public', 'tg-analytics.js'), 'utf8');
  assert.ok(analytics.includes("'/tiktok-demo'"), 'tg-analytics.js allowlists /tiktok-demo');
  assert.ok(analytics.includes("'/sneak'"), 'tg-analytics.js allowlists /sneak');
  const sneak = fs.readFileSync(path.join(ROOT, 'public', 'sneak.html'), 'utf8');
  assert.match(sneak, /Set up ThumbGate on your computer/);
});

const html = fs.readFileSync(path.join(ROOT, 'public', 'tiktok.html'), 'utf8');

function simulate(clipboard) {
  const fields = {};
  const el = id => fields[id] ||= {
    addEventListener(event, listener) { this[event] = listener; },
    setAttribute(key, value) { this[key] = value; }
  };
  const votes = ['allow', 'warn', 'block'].map(choice => Object.assign(el(choice), { getAttribute: () => choice }));
  el('install-cmd').textContent = html.match(/id="install-cmd"[^>]*>([^<]+)/)[1];
  const script = html.match(/<script id="tiktok-demo">([\s\S]*?)<\/script>/)[1];
  require('node:vm').runInNewContext(script, {
    document: { getElementById: el, querySelectorAll: () => votes },
    navigator: { clipboard }
  });
  return fields;
}

test('the interactive example keeps votes local and separates warnings from opt-in blocks', () => {
  const fields = simulate();
  for (const choice of ['allow', 'warn', 'block']) {
    fields[choice].click();
    assert.equal(fields[choice]['aria-pressed'], 'true');
    assert.match(fields['verdict-box'].textContent, /warns by default/i);
    assert.match(fields['verdict-box'].textContent, /blocking/i);
  }
  assert.equal(fields.allow['aria-pressed'], 'false');
  assert.doesNotMatch(html, /zero false denials/i);
  assert.doesNotMatch(html.match(/<div class="vote-row"[\s\S]+?<\/div>/)[0], /data-cta-id/);
});

test('the laptop handoff includes the same command and a working, attributed setup destination', () => {
  const mail = new URL(html.match(/href="(mailto:[^"]+)"/)[1].replaceAll('&amp;', '&'));
  const body = mail.searchParams.get('body');
  assert.equal(mail.pathname, '', 'the visitor chooses the recipient');
  assert.ok(body.includes(simulate()['install-cmd'].textContent));
  assert.ok(body.includes('https://thumbgate.ai/install?utm_source=tiktok&utm_medium=bio&utm_campaign=would_you_let_it_run#setup-claude-code'));
});

test('the clipboard result is announced only after the write finishes', async () => {
  let written;
  const fields = simulate({ writeText: async value => { written = value; } });
  await fields['copy-cmd-btn'].click();
  assert.equal(written, fields['install-cmd'].textContent);
  assert.match(fields['copy-status'].textContent, /copied/i);
  for (const clipboard of [undefined, { writeText: async () => { throw new Error('denied'); } }]) {
    const blocked = simulate(clipboard);
    await blocked['copy-cmd-btn'].click();
    assert.doesNotMatch(blocked['copy-status'].textContent, /copied/i);
    assert.match(blocked['copy-status'].textContent, /select/i);
  }
});

test('only fixed TikTok setup clicks reach the consented campaign funnel', () => {
  const sent = [];
  const navigator = { sendBeacon: (_, payload) => sent.push(payload) };
  const location = { pathname: '/tiktok.html' };
  const window = { localStorage: { getItem: () => 'granted' }, addEventListener() {} };
  const document = { createElement: () => ({}), head: { appendChild() {} } };
  class MockBlob { constructor([raw]) { this.props = JSON.parse(raw).properties; } }
  require('node:vm').runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'tg-analytics.js'), 'utf8'), { window, navigator, document, location, Blob: MockBlob });
  let send;
  window.tgPostHog(['phc', 'test_fixture_only_0000'].join('_'), (_, __, opts) => { send = opts.before_send; });
  const click = (id, event = 'cta_click') => {
    window.tgPostHogCapture(event, { cta_id: id, choice: 'warn' });
    const [, name, props] = window.posthog.pop();
    send({ event: name, properties: { ...props, distinct_id: '00000000-0000-4000-8000-000000000000' } });
    return sent.pop().props;
  };
  for (const id of ['tiktok_setup', 'tiktok_handoff', 'tiktok_command']) {
    const props = click(id);
    assert.equal(props.cta_id, id);
    assert.equal(props.choice, undefined);
    assert.equal(props.page, '/tiktok-demo');
  }
  assert.equal(click('tiktok_warn').cta_id, undefined);
  assert.equal(click('tiktok_setup', 'install_copy').cta_id, undefined);
  for (const path of ['/tiktok-demo', '/tiktok-demo/', '/tiktok.html']) {
    location.pathname = path;
    assert.equal(click('tiktok_setup').cta_id, 'tiktok_setup');
    assert.equal(click('tiktok_setup').page, '/tiktok-demo');
  }
  for (const path of ['/pricing', '/sneak', '/tiktok', '/tiktok/']) {
    location.pathname = path;
    assert.equal(click('tiktok_setup').cta_id, undefined);
  }
  location.pathname = '/tiktok.html';
  navigator.globalPrivacyControl = true;
  const count = window.posthog.length;
  window.tgPostHogCapture('cta_click', { cta_id: 'tiktok_setup' });
  assert.equal(window.posthog.length, count);
});

test('the campaign describes the free app and links its verification evidence', () => {
  const schema = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(schema['@type'], 'SoftwareApplication');
  assert.equal(schema.name, 'ThumbGate');
  assert.equal(schema.offers.price, '0');
  assert.match(html, /docs\/VERIFICATION_EVIDENCE\.md"/);
  assert.match(html, /public\/public-proof\.json"/);
});

test('all active setup clicks have a fixed identifier and votes have none', () => {
  const ids = Array.from(html.matchAll(/data-cta-id="([^"]+)"/g), match => match[1]);
  assert.deepEqual(ids.sort(), ['tiktok_command', 'tiktok_handoff', 'tiktok_setup']);
  assert.match(html, /<link rel="canonical" href="__APP_ORIGIN__\/tiktok-demo"/);
});
