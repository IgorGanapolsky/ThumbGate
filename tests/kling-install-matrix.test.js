'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INSTALL_HTML = fs.readFileSync(path.join(ROOT, 'public', 'install.html'), 'utf8');
const CONNECT = require(path.join(ROOT, 'public', 'js', 'connect-panel.js'));

const ALL_AGENTS = ['claude', 'grok', 'cursor', 'kiro', 'gemini', 'antigravity', 'codex', 'other'];
const ALL_METHODS = ['plugin', 'mcp', 'cli'];

function mountMatrix({ clipboardReject = false } = {}) {
  const scriptMatch = INSTALL_HTML.match(/<script>([\s\S]*?)<\/script>\s*<script src="\/tg-analytics\.js">/);
  assert.ok(scriptMatch, 'inline matrix script must exist');

  const copied = [];
  function makeEl(tag, attrs = {}) {
    const listeners = {};
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children,
      className: '',
      _text: '',
      get firstChild() { return children[0] || null; },
      removeChild(child) {
        const i = children.indexOf(child);
        if (i >= 0) children.splice(i, 1);
        return child;
      },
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
      async dispatch(type) {
        for (const fn of listeners[type] || []) await fn();
      },
      closest() { return null; },
      nextElementSibling: null,
      classList: { contains: () => false },
    };
    return el;
  }

  function findAll(node, pred, out = []) {
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  }

  const root = makeEl('div', { id: 'agent-setup-matrix' });
  const badgeEl = makeEl('span', { id: 'matrix-enforcement-badge' });
  const noteEl = makeEl('span', { id: 'matrix-note' });
  const gridEl = makeEl('div', { id: 'matrix-steps-grid' });
  const agentBtns = Object.fromEntries(ALL_AGENTS.map((a) => [a, makeEl('button', { 'data-matrix-agent': a })]));
  const methodBtns = Object.fromEntries(ALL_METHODS.map((m) => [m, makeEl('button', { 'data-matrix-method': m })]));

  const doc = {
    getElementById(id) {
      return {
        'agent-setup-matrix': root,
        'matrix-enforcement-badge': badgeEl,
        'matrix-note': noteEl,
        'matrix-steps-grid': gridEl,
      }[id] || null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-matrix-agent]') return Object.values(agentBtns);
      if (sel === '[data-matrix-method]') return Object.values(methodBtns);
      return [];
    },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: String(t) }; },
  };

  vm.runInNewContext(scriptMatch[1], {
    document: doc,
    window: { addEventListener() {} },
    location: { hash: '' },
    navigator: {
      clipboard: {
        writeText: async (text) => {
          if (clipboardReject) throw new Error('denied');
          copied.push(text);
        },
      },
    },
    setTimeout: (fn) => { fn._scheduled = true; return 1; },
    clearTimeout() {},
  });

  return { badgeEl, noteEl, gridEl, agentBtns, methodBtns, copied, findAll };
}

test('/install renders connect-panel and 8x3 setup matrix without duplicated static steps', () => {
  assert.match(INSTALL_HTML, /id="connect-panel" data-install-picker/);
  assert.match(INSTALL_HTML, /id="agent-setup-matrix"/);
  assert.match(INSTALL_HTML, /id="matrix-steps-grid"[^>]*><\/div>/);
  assert.ok(INSTALL_HTML.indexOf('id="connect-panel"') < INSTALL_HTML.indexOf('id="agent-setup-matrix"'));
  for (const agent of ALL_AGENTS) assert.match(INSTALL_HTML, new RegExp(`data-matrix-agent="${agent}"`));
  for (const method of ALL_METHODS) assert.match(INSTALL_HTML, new RegExp(`data-matrix-method="${method}"`));
  assert.doesNotMatch(INSTALL_HTML, /npx thumbgate init|No terminal\?|buy the diagnostic/i);
  assert.doesNotMatch(INSTALL_HTML, /50 tools|50 ThumbGate/);
});

test('/install matrix renders all 8 agents x 3 methods honestly and wires copy handlers', async () => {
  const { badgeEl, noteEl, gridEl, agentBtns, methodBtns, copied, findAll } = mountMatrix();

  assert.equal(agentBtns.claude.getAttribute('aria-pressed'), 'true');
  assert.ok(gridEl.textContent.includes(CONNECT.AGENTS[0].initCmd), 'Claude plugin command must match connect-panel.js');

  for (const agent of ALL_AGENTS) {
    await agentBtns[agent].dispatch('click');
    assert.equal(agentBtns[agent].getAttribute('aria-pressed'), 'true');
    for (const method of ALL_METHODS) {
      await methodBtns[method].dispatch('click');
      assert.equal(methodBtns[method].getAttribute('aria-pressed'), 'true');
      assert.ok(badgeEl.textContent.length > 0, `${agent}/${method} missing badge`);
      assert.ok(noteEl.textContent.length > 0, `${agent}/${method} missing note`);
      assert.ok(gridEl.children.length > 0, `${agent}/${method} rendered empty grid`);
      assert.doesNotMatch(badgeEl.textContent + noteEl.textContent, /50 tools|50 ThumbGate/);
      if (method === 'mcp' && agent !== 'grok') {
        assert.match(badgeEl.textContent, /5 free \/ 8 Pro account tools/);
        assert.doesNotMatch(gridEl.textContent, /\bgate_check\b/, `${agent}/mcp must not tell OAuth accounts to call gate_check`);
        assert.match(gridEl.textContent, /feedback_stats/);
      }
      if (method === 'mcp' && ['cursor', 'antigravity', 'other'].includes(agent)) {
        const codes = findAll(gridEl, (n) => n.tagName === 'CODE').map((n) => n.textContent);
        const jsonSnippet = codes.find((c) => c.startsWith('{'));
        assert.ok(jsonSnippet, `${agent}/mcp must render valid JSON snippet`);
        const parsed = JSON.parse(jsonSnippet);
        assert.equal(parsed.mcpServers.thumbgate.url, 'https://thumbgate.ai/mcp');
      }
    }
  }

  // Spot-check specific review fixes across Grok, Kiro, Gemini, Codex, Other
  await agentBtns.grok.dispatch('click');
  assert.ok(gridEl.textContent.includes(CONNECT.AGENTS[1].initCmd), 'Grok plugin command must match connect-panel.js');
  assert.match(gridEl.textContent, /git init && grok/);
  assert.match(gridEl.textContent, /git push --force --dry-run/);
  await methodBtns.cli.dispatch('click');
  assert.match(gridEl.textContent, /grok plugin install 'IgorGanapolsky\/ThumbGate' --trust/);
  assert.match(noteEl.textContent, /install\.sh installs the thumbgate CLI only/);

  await agentBtns.kiro.dispatch('click');
  assert.match(gridEl.textContent, /thumbgate init --agent kiro/);

  await agentBtns.gemini.dispatch('click');
  assert.equal(methodBtns.mcp.getAttribute('aria-pressed'), 'true');
  assert.match(gridEl.textContent, /Install via AI Agent/);
  await methodBtns.cli.dispatch('click');
  assert.match(badgeEl.textContent, /Gemini CLI local shell blocking \(latest release\)/);

  await agentBtns.codex.dispatch('click');
  assert.match(noteEl.textContent, /thumbgate uninstall/);
  assert.match(noteEl.textContent, /hooks\.json/);

  await agentBtns.other.dispatch('click');
  assert.match(gridEl.textContent, /ThumbGate Universal Installer/);
  assert.match(gridEl.textContent, /thumbgate init --agent opencode/);

  // Verify copy button click handler copies command and updates text
  const copyButtons = findAll(gridEl, (n) => n.attrs && 'data-matrix-copy' in n.attrs);
  assert.ok(copyButtons.length >= 4, 'other/plugin renders copy buttons for every command');
  await copyButtons[1].dispatch('click');
  assert.match(copied[0], /thumbgate init --agent opencode/);
  assert.equal(copyButtons[1].textContent, 'Copied');

  // Verify clipboard rejection fallback
  const denied = mountMatrix({ clipboardReject: true });
  const btn = denied.findAll(denied.gridEl, (n) => n.attrs && 'data-matrix-copy' in n.attrs)[0];
  await btn.dispatch('click');
  assert.equal(btn.textContent, 'Select to copy');
});
