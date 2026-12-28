'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'theme.js'), 'utf8');

test('homepage starts in light mode before first paint and offers a switch (24 Dec 2026)', () => {
  const head = page.slice(0, page.indexOf('</head>'));
  assert.match(head, /localStorage\.getItem\('thumbgate-theme'\)==='dark'/);
  assert.match(head, /var t='light'/);
  assert.match(page, /<button[^>]*class="theme-toggle"[^>]*data-theme-toggle[^>]*aria-pressed="false"/);
  assert.match(page, /<script src="\/js\/theme\.js" defer><\/script>/);
  assert.match(page, /rel="stylesheet" href="\/css\/theme\.css"/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'theme.css'), 'utf8'), /:root\[data-theme="light"\]/);
});

test('shared setting: attribute, storage key and change event are the documented ones', () => {
  assert.match(script, /'thumbgate-theme'/);
  assert.match(script, /setAttribute\('data-theme'/);
  assert.match(script, /'thumbgate:themechange'/);
  assert.match(script, /detail: \{ theme: theme \}/);
});

test('toggle script flips light and dark, saves the choice and fires the event', () => {
  const store = {};
  const attrs = {};
  const events = [];
  const listeners = {};
  const toggle = { getAttribute() { return null; }, setAttribute() {}, querySelector() { return null; } };
  const sandbox = {
    document: {
      documentElement: { getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v; } },
      querySelectorAll: () => [toggle],
      addEventListener: (n, fn) => { listeners[n] = fn; },
      dispatchEvent: (e) => { events.push(e.detail.theme); },
    },
    window: { addEventListener() {} },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    CustomEvent: function (name, init) { this.type = name; this.detail = init.detail; },
  };
  attrs['data-theme'] = 'light';
  new Function('document', 'window', 'localStorage', 'CustomEvent', script)(sandbox.document, sandbox.window, sandbox.localStorage, sandbox.CustomEvent);
  const click = { target: { closest: () => toggle } };
  listeners.click(click);
  assert.equal(attrs['data-theme'], 'dark');
  assert.equal(store['thumbgate-theme'], 'dark');
  listeners.click(click);
  assert.equal(attrs['data-theme'], 'light');
  assert.equal(store['thumbgate-theme'], 'light');
  assert.deepEqual(events, ['dark', 'light']);
});
