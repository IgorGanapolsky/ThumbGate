'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
const script = html.match(/<script>\s*(function projectFetch[\s\S]*?)<\/script>/)[1];
const source = script.slice(script.indexOf('function renderDecisionTrace('), script.indexOf('function renderGateCards('));

// In-memory elements only. The test has no network, session, storage or clipboard.
class Element {
  children = [];
  attrs = {};
  textContent = '';
  append(...parts) { this.children.push(...parts); }
  setAttribute(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key]; }
  replaceChildren() { this.children = []; }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = true; }
  get text() { return this.textContent + this.children.map(c => typeof c === 'string' ? c : c.text).join(' '); }
}

function fixture() {
  const ids = [...html.matchAll(/id="(decision-trace|trace\w+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  const fields = Object.fromEntries(ids.map(id => [id, new Element()]));
  const rule = new Element();
  rule.click = () => rule.setAttribute('aria-expanded', 'true');
  const tabs = [];
  const context = vm.createContext({
    document: {
      getElementById: id => fields[id],
      createElement: () => new Element(),
      querySelector: query => query === '.gate-toggle[aria-controls="gate-detail-0"]' ? rule : null,
    },
    switchTab: name => tabs.push(name),
  });
  vm.runInContext(source, context);
  function filter(value) {
    fields.traceFilter.value = value;
    fields.traceFilter.onchange();
  }
  return { ...fields, rule, tabs, render: context.renderDecisionTrace, filter };
}

const recent = {
  decision: 'deny', timestamp: '2026-12-20T14:32:00Z', host: 'codex', tool: 'Bash',
  gateId: 'protected-branch-push', gateIndex: 0, scope: 'global', action: 'deny',
  origin: 'built-in', prior: 1, nextIndex: null, overridden: false
};
const older = { ...recent, timestamp: '2026-12-20T12:00:00Z', decision: 'warn', nextIndex: 0, prior: 0, overridden: true };

test('live and demo snapshots render after rule cards, with a standalone executable script', () => {
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /renderGateCards\(gates\.map[\s\S]{1,310}renderDecisionTrace\(data.decisionTrace, false, Boolean\(data.projectKey\)\)/);
  assert.match(script, /renderGateCards\(demoGates\);\s*renderDecisionTrace\(\{ items: \[[\s\S]+?\] \}, true\)/);
  assert.match(script, /function disconnectKey\(\)[\s\S]{1,680}renderDecisionTrace\(null\)/);
  assert.doesNotMatch(source, /innerHTML|fetch\(|localStorage|navigator|location\.|window\.open/);
});

test('select a check, filter overrides, then follow this rule across the filter to position zero', () => {
  const ui = fixture();
  ui.render({ items: [recent, older] });
  assert.equal(ui.traceList.children.length, 2);
  assert.match(ui.tracePath.text, /Blocked · Codex.*total 1.*Built-in · Global · Block.*pull request/);
  assert.equal(ui.traceNext.hidden, true);
  ui.traceList.children[1].onclick();
  assert.equal(ui.traceList.children[0].attrs['aria-pressed'], 'false');
  assert.match(ui.tracePath.text, /Override recorded.*differs from the recorded decision/);
  ui.filter('override');
  assert.equal(ui.traceList.children.length, 1);
  assert.equal(ui.traceNext.hidden, false);
  ui.traceReceipt.open = true;
  ui.traceNext.onclick();
  assert.equal(ui.traceFilter.value, 'all');
  assert.equal(ui.traceList.children[0].focused, true);
  assert.equal(ui.traceReceipt.open, false);
  assert.equal(ui.traceRule.hidden, false);
  ui.traceRule.onclick();
  assert.deepEqual(ui.tabs, ['gates']);
  assert.equal(ui.rule.attrs['aria-expanded'], 'true');
  assert.ok(ui.rule.focused && ui.rule.scrolled);
  ui.filter('warn');
  assert.equal(ui.traceList.children.length, 1);
  ui.filter('deny');
  assert.equal(ui.traceList.children.length, 1);
});

test('summary contains only fixed labels and clears when data disappears or changes', () => {
  const ui = fixture();
  const row = { ...recent, host: '/private/custom', tool: 'Read', message: 'private', gateId: 'private',
    origin: '__proto__', scope: 'private', action: 'private', toolInput: { command: 'private' } };
  ui.render({ incomplete: true, items: [row] }, true);
  assert.match(ui.traceNote.text, /incomplete/);
  assert.match(ui.tracePath.text, /Host unknown/);
  assert.equal(ui.traceText.text, 'ThumbGate · Sample\nBlocked\nCurrent rule · Origin unknown\nExecution unconfirmed · Partial history');
  ui.filter('warn');
  assert.equal(ui.traceBody.hidden, true);
  assert.equal(ui.traceText.text, '');
  assert.match(ui.traceNote.text, /No matches/);
  ui.render({ items: [{ ...older, gateIndex: null, gateId: null, nextIndex: 999 }] });
  assert.equal(ui.traceRule.hidden, true);
  assert.equal(ui.traceNext.hidden, true);
  assert.match(ui.tracePath.text, /No unique active rule/);
  assert.doesNotMatch(ui.traceText.text, /Sample/);
  ui.render({ items: [] });
  assert.match(ui.traceNote.text, /Select a project/);
  assert.match(ui.traceWindow.text, /Primary log only.*Loaded.*Reload/);
  ui.render({ items: [] }, false, true);
  assert.match(ui.traceWindow.text, /Selected project/);
  assert.match(ui.traceNote.text, /thumbgate doctor/);
  ui.render({ items: [], incomplete: true });
  assert.match(ui.traceNote.text, /No usable checks/);
  ui.render(null);
  assert.equal(ui['decision-trace'].hidden, true);
  assert.equal(ui.traceList.children.length, 0);
  assert.equal(ui.traceRule.onclick, null);
  assert.equal(ui.traceFilter.onchange, null);
});

test('a recorded baseline check reaches the view with attributed host and safe severity', () => {
  const { computeDecisionTrace } = require('../scripts/dashboard');
  const record = { ...recent, source: 'security-baseline', severity: 'critical', gateId: 'private-name',
    message: 'private reason', toolInput: { command: 'private command' } };
  const ui = fixture();
  ui.render(computeDecisionTrace([record], [], { now: recent.timestamp }));
  assert.match(ui.tracePath.text, /Codex.*Security baseline · critical severity/);
  assert.match(ui.traceText.text, /critical severity/);
  assert.doesNotMatch(ui.traceList.text + ui.tracePath.text + ui.traceText.text, /private/);
});
