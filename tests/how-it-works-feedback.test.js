'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readPublic = name => readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const html = readPublic('how-it-works.html');
const diagram = readPublic('media/thumbgate-how-it-works.svg');

test('the explainer describes protection and correction before the demonstration', () => {
  const intro = html.slice(html.indexOf('<h1>'), html.indexOf('<section id="live-game"'));
  assert.match(intro, /AI assistant/);
  assert.match(intro, /block a destructive command/);
  assert.match(intro, /warns on the next match by default/);
  assert.match(intro, /cannot undo/);
  assert.doesNotMatch(intro, /play:|win a free|coding agent/i);
  assert.match(html, /href="\/break-it" data-cta-id="how_break_it"/);
  assert.match(html, /id="tgl-reset-status" role="status"/);
  assert.match(html, /aria-describedby="tgl-sub"/);
  assert.match(html, /--agent cursor/);
  assert.match(html, /\.cursor\/hooks\.json/);
});

test('the diagram, alt text and plain-phrase prompt use the same assistant terminology', () => {
  const desc = diagram.match(/<desc id="d">([^<]+)<\/desc>/)[1];
  assert.ok(html.includes('alt="' + desc + '"'));
  assert.match(diagram, />Your AI assistant<\/text>/);
  assert.doesNotMatch(diagram, /coding agent|Cursor/i);
  assert.doesNotMatch(html, /coding agent/i);
});

// Execute the page script against a fake tab. No commands, network or real lessons.
function demo(reset) {
  const nodes = new Map();
  const element = () => ({
    style: {},
    append(...children) { this.lastChild = children.at(-1); },
    prepend() {},
    focus() {},
    querySelectorAll: () => [],
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const source = html.split('<section id="live-game"')[1].split('<script>')[1].split('</script>')[0];
  vm.runInNewContext(source, {
    document: { getElementById: get, createElement: element },
    sessionStorage: { getItem: () => 'a'.repeat(32) },
    fetch: async url => {
      if (url === '/v1/break-it/status') return { json: async () => ({}) };
      assert.equal(url, '/v1/live-game/reset');
      return reset();
    },
  });
  get('tgl-log').textContent = 'previous result';
  get('tgl-note').value = 'previous correction';
  return get;
}

test('a rejected or unconfirmed reset preserves history and offers a retry', async () => {
  for (const response of [
    { ok: false, json: async () => ({ error: 'Busy' }) },
    { ok: true, json: async () => ({}) },
    { ok: true, json: async () => ({ ok: false }) },
  ]) {
    const get = demo(() => response);
    await get('tgl-reset').onclick();
    assert.match(get('tgl-reset-status').textContent, /Could not confirm/);
    assert.equal(get('tgl-log').textContent, 'previous result');
    assert.equal(get('tgl-note').value, 'previous correction');
    response.ok = true;
    response.json = async () => ({ ok: true });
    await get('tgl-reset').onclick();
    assert.match(get('tgl-reset-status').textContent, /cleared for this tab/);
    assert.equal(get('tgl-log').textContent, '');
    assert.equal(get('tgl-note').value, '');
  }
});
