'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '..', 'public', 'tools', 'hook-inspector.html');
const html = fs.readFileSync(htmlPath, 'utf8');

function mountInspector(initialValue) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'hook-inspector.html must include an inline script');
  const listeners = {};
  const cfg = {
    value: initialValue,
    addEventListener(event, fn) {
      listeners[event] = fn;
    },
  };
  const out = { innerHTML: '' };
  const document = {
    getElementById(id) {
      if (id === 'cfg') return cfg;
      if (id === 'out') return out;
      return null;
    },
  };
  vm.runInNewContext(scriptMatch[1], { document });
  return {
    cfg,
    out,
    setValue(next) {
      cfg.value = next;
      listeners.input();
    },
  };
}

test('hook-inspector clears stale findings when input changes to null, array, primitive, or empty', () => {
  const initialTextarea = html.match(/<textarea id="cfg"[^>]*>([\s\S]*?)<\/textarea>/);
  assert.ok(initialTextarea, 'missing #cfg textarea');
  const ui = mountInspector(initialTextarea[1]);

  assert.match(ui.out.innerHTML, /Broken ThumbGate statusLine subcommand/);
  assert.match(ui.out.innerHTML, /Fail-open hook detected/);

  ui.setValue('null');
  assert.doesNotMatch(ui.out.innerHTML, /Broken ThumbGate statusLine subcommand/, 'must clear stale findings after entering null');
  assert.match(ui.out.innerHTML, /INVALID CONFIG/);
  assert.match(ui.out.innerHTML, /Got JSON <code>null<\/code>/);

  ui.setValue('[]');
  assert.match(ui.out.innerHTML, /INVALID CONFIG/);
  assert.match(ui.out.innerHTML, /Got JSON <code>array<\/code>/);

  ui.setValue('123');
  assert.match(ui.out.innerHTML, /INVALID CONFIG/);
  assert.match(ui.out.innerHTML, /Got JSON <code>number<\/code>/);

  ui.setValue('   ');
  assert.match(ui.out.innerHTML, /EMPTY/);
  assert.match(ui.out.innerHTML, /No config pasted/);

  ui.setValue('{}');
  assert.match(ui.out.innerHTML, /No common hook or config hazards detected/);
});
