'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

function mkEl(attrs = {}) {
  const classes = new Set();
  const map = new Map();
  return {
    attrs: { ...attrs }, style: {}, textContent: '', innerHTML: '', _span: null,
    classList: { toggle: (n, f) => (f ? classes.add(n) : classes.delete(n)), contains: (n) => classes.has(n) },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    addEventListener(t, fn) { map.set(t, [...(map.get(t) || []), fn]); },
    click() { for (const fn of map.get('click') || []) fn(); },
    querySelector(s) { return s === 'span' ? this._span : null; },
  };
}

function bootInstallScript(clipboardWrite) {
  const html = read('install.html');
  const start = html.indexOf('<script>', html.indexOf('<header id="top"'));
  const end = html.indexOf('</script>', start);
  const ids = ['ivgCmd', 'ivgNote', 'ivgCheckCmd', 'installVgCopy', 'installHeroCopyPrimary', 'installVgCopyForAgent'];
  const selectors = {
    '[data-ivg-agent]': ['claude', 'grok', 'cursor', 'codex', 'gemini', 'hermes'].map((v) => ['data-ivg-agent', v]),
    '[data-ivg-mode]': ['install', 'verify', 'uninstall'].map((v) => ['data-ivg-mode', v]),
    '[data-ivg-fmt]': ['native', 'script'].map((v) => ['data-ivg-fmt', v]),
    '[data-ivg-pill]': ['claude', 'grok', 'cursor', 'codex', 'gemini'].map((v) => ['data-ivg-pill', v]),
  };
  const byId = Object.fromEntries(ids.map((id) => [id, mkEl()]));
  const groups = Object.fromEntries(
    Object.entries(selectors).map(([sel, items]) => [sel, items.map(([k, v]) => mkEl({ [k]: v }))]),
  );
  const doc = {
    getElementById: (id) => byId[id] || null,
    querySelector: () => null,
    querySelectorAll: (sel) => groups[sel] || [],
  };
  vm.runInNewContext(html.slice(start + 8, end), {
    document: doc,
    navigator: { clipboard: clipboardWrite ? { writeText: clipboardWrite } : undefined },
    setTimeout: () => {},
    Promise,
  });
  return { byId, groups };
}

test('install page adopts Vercel subnav and switcher JS handles install/verify/uninstall/clipboard safely', async () => {
  const install = read('install.html');
  assert.match(install, /class="subnav"/);
  assert.match(install, /class="vg-h1-pill">GUARDRAIL</);
  assert.match(install, /id="connect-panel" data-install-picker/);

  const copied = [];
  const ui = bootInstallScript((t) => { copied.push(t); return Promise.resolve(); });

  assert.match(ui.byId.ivgCmd.textContent, /^claude plugin install thumbgate/);
  for (const idx of [2, 3, 4]) {
    ui.groups['[data-ivg-agent]'][idx].click();
    assert.match(ui.byId.ivgCmd.textContent, /\/tmp\/thumbgate-install\.sh .*&& thumbgate init --agent /);
  }
  ui.groups['[data-ivg-agent]'][1].click();
  ui.groups['[data-ivg-fmt]'][1].click();
  assert.match(ui.byId.ivgCmd.textContent, /\/tmp\/thumbgate-install\.sh.*grok plugin install/);

  ui.groups['[data-ivg-agent]'][5].click();
  assert.doesNotMatch(ui.byId.ivgCmd.textContent, /hermes-gate/);

  ui.groups['[data-ivg-agent]'][0].click();
  ui.groups['[data-ivg-fmt]'][1].click();
  ui.groups['[data-ivg-mode]'][1].click();
  assert.equal(ui.byId.ivgCmd.textContent, 'thumbgate doctor');
  ui.groups['[data-ivg-mode]'][2].click();
  assert.equal(ui.byId.ivgCmd.textContent, 'thumbgate uninstall');

  ui.byId.installHeroCopyPrimary.click();
  await Promise.resolve();
  assert.match(copied[0], /thumbgate init --agent claude/);
  assert.doesNotMatch(copied[0], /uninstall/);

  for (const idx of [3, 4, 5]) {
    ui.groups['[data-ivg-agent]'][idx].click();
    ui.groups['[data-ivg-mode]'][2].click();
    assert.doesNotMatch(ui.byId.ivgCmd.textContent, /^(Remove|Delete) /);
  }

  const failUi = bootInstallScript(() => Promise.reject(new Error('denied')));
  failUi.byId.installHeroCopyPrimary.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(failUi.byId.installHeroCopyPrimary.textContent, 'Copy failed');
});
