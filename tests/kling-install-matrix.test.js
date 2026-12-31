'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const INSTALL_HTML = fs.readFileSync(path.join(ROOT, 'public', 'install.html'), 'utf8');

test('/install renders the 2-axis Agent x Method (Plugin | MCP | CLI) matrix with Kling MCP split-card UX', () => {
  assert.match(INSTALL_HTML, /id="agent-setup-matrix"/);
  assert.match(INSTALL_HTML, /data-agent-matrix/);
  assert.match(INSTALL_HTML, /id="connect-panel" data-install-picker/);

  for (const agent of ['claude', 'grok', 'cursor', 'kiro', 'gemini', 'antigravity', 'codex', 'other']) {
    assert.match(INSTALL_HTML, new RegExp(`data-matrix-agent="${agent}"`), `missing agent tab: ${agent}`);
  }
  for (const method of ['plugin', 'mcp', 'cli']) {
    assert.match(INSTALL_HTML, new RegExp(`data-matrix-method="${method}"`), `missing method tab: ${method}`);
  }

  assert.match(INSTALL_HTML, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(INSTALL_HTML, /grok plugin install 'IgorGanapolsky\/ThumbGate' --trust/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/mcp/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/install\.sh/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/install\.ps1/);
  assert.match(INSTALL_HTML, /matrix-mcp-split/);
  assert.match(INSTALL_HTML, /Install via AI Agent/);
  assert.match(INSTALL_HTML, /Install MCP manually/);
  assert.match(INSTALL_HTML, /Recommended/);
  assert.match(INSTALL_HTML, /Please help me set up a new custom MCP server via the following endpoint/);
  assert.match(INSTALL_HTML, /"thumbgate": \{"url": "https:\/\/thumbgate\.ai\/mcp"\}/);
  assert.match(INSTALL_HTML, /ThumbGate Universal Installer/);
});

test('/install matrix stays honest on MCP advisory scope, Gemini CLI shell blocking, and Codex status', () => {
  assert.match(INSTALL_HTML, /MCP tools alone cannot block local shell commands/i);
  assert.match(INSTALL_HTML, /Gemini CLI local shell blocking \(latest release\)/);
  assert.match(INSTALL_HTML, /verification pending/i);
  assert.doesNotMatch(INSTALL_HTML, /npx thumbgate init/);
  assert.doesNotMatch(INSTALL_HTML, /No terminal\?/);
  assert.doesNotMatch(INSTALL_HTML, /buy the diagnostic/i);
});

test('/install matrix script renders panel and switches agent and method state', () => {
  const vm = require('node:vm');
  const scriptMatch = INSTALL_HTML.match(/<script>([\s\S]*?)<\/script>\s*<script src="\/tg-analytics\.js">/);
  assert.ok(scriptMatch, 'inline matrix script must exist');

  function makeEl(tag, attrs = {}) {
    const listeners = {};
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children,
      className: '',
      _text: '',
      get textContent() {
        return this._text + children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        this._text = String(v);
        children.length = 0;
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(child) { children.push(child); return child; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type) { (listeners[type] || []).forEach((fn) => fn()); },
      closest() { return null; },
      nextElementSibling: null,
      classList: { contains: () => false },
    };
    return el;
  }

  const root = makeEl('div', { id: 'agent-setup-matrix' });
  const badgeEl = makeEl('span', { id: 'matrix-enforcement-badge' });
  const noteEl = makeEl('span', { id: 'matrix-note' });
  const gridEl = makeEl('div', { id: 'matrix-steps-grid' });
  const agentBtns = ['claude', 'cursor', 'antigravity', 'codex'].map((a) => makeEl('button', { 'data-matrix-agent': a }));
  const methodBtns = ['plugin', 'mcp', 'cli'].map((m) => makeEl('button', { 'data-matrix-method': m }));

  const doc = {
    getElementById(id) {
      return { 'agent-setup-matrix': root, 'matrix-enforcement-badge': badgeEl, 'matrix-note': noteEl, 'matrix-steps-grid': gridEl }[id] || null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-matrix-agent]') return agentBtns;
      if (sel === '[data-matrix-method]') return methodBtns;
      return [];
    },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: String(t) }; },
  };

  vm.runInNewContext(scriptMatch[1], {
    document: doc,
    window: { addEventListener() {} },
    location: { hash: '' },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
  });

  assert.match(gridEl.textContent, /claude plugin install thumbgate/);
  agentBtns[2].dispatch('click'); // antigravity defaults to mcp
  assert.equal(agentBtns[2].getAttribute('aria-selected'), 'true');
  assert.equal(methodBtns[1].getAttribute('aria-selected'), 'true');
  assert.match(gridEl.textContent, /Install via AI Agent/);
  methodBtns[0].dispatch('click'); // antigravity -> plugin
  assert.match(gridEl.textContent, /thumbgate init --agent antigravity/);
});
