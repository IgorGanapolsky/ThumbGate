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

test('/install renders Vercel Eve For you | For your agent bar and Antigravity 3-card hub cleanly', async () => {
  assert.match(INSTALL_HTML, /id="eve-audience-bar"/);
  assert.match(INSTALL_HTML, /data-eve-audience="human"[^>]*>For you<\/button>/);
  assert.match(INSTALL_HTML, /data-eve-audience="agent"[^>]*>For your agent<\/button>/);
  assert.match(INSTALL_HTML, /npx skills add IgorGanapolsky\/ThumbGate/);
  assert.match(INSTALL_HTML, /id="antigravity-install-hub"/);
  assert.match(INSTALL_HTML, /data-hub-card="cli"/);
  assert.match(INSTALL_HTML, /data-hub-card="ide"/);
  assert.match(INSTALL_HTML, /data-hub-card="skills-mcp"/);
  assert.match(INSTALL_HTML, /brew install igorganapolsky\/tap\/thumbgate/);
  assert.match(INSTALL_HTML, /scoop bucket add thumbgate https:\/\/github\.com\/IgorGanapolsky\/homebrew-tap/);
  assert.match(INSTALL_HTML, /curl -fsSL https:\/\/thumbgate\.ai\/install\.sh -o tg\.sh &amp;&amp; sh tg\.sh &amp;&amp; rm -f tg\.sh/);
  assert.doesNotMatch(INSTALL_HTML, /Registry versions checked 12 Dec 2026/);

  const scriptMatch = INSTALL_HTML.match(/<script>([\s\S]*?)<\/script>\s*<script src="\/tg-analytics\.js">/);
  assert.ok(scriptMatch);
  const copied = [];
  function el(tag, attrs = {}, text = '') {
    const listeners = {};
    const children = [];
    return {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children,
      hidden: false,
      className: '',
      _text: text,
      get firstChild() { return children[0] || null; },
      removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); return c; },
      get textContent() { return this._text + children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); children.length = 0; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { children.push(c); return c; },
      addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
      async dispatch(t) { for (const fn of listeners[t] || []) await fn(); },
      closest() { return null; },
      scrollIntoView() {},
      classList: { contains: () => false },
    };
  }
  const eveCode = el('code', { id: 'eve-cmd-code' });
  const eveNote = el('span', { id: 'eve-cmd-note' });
  const eveCopy = el('button', { id: 'eve-copy-btn' });
  const eveHuman = el('button', { 'data-eve-audience': 'human' });
  const eveAgent = el('button', { 'data-eve-audience': 'agent' });
  const cliCode = el('code', { id: 'hub-cli-code' });
  const cliDesc = el('p', { id: 'hub-cli-desc' });
  const cliCopy = el('button', { id: 'hub-cli-copy' });
  const cliBrew = el('button', { 'data-cli-os': 'brew' });
  const cliWin = el('button', { 'data-cli-os': 'windows' });
  const cliScoop = el('button', { 'data-cli-os': 'scoop' });
  const ideAgentsBtn = el('button', { 'data-ide-mode': 'agents' });
  const ideExtBtn = el('button', { 'data-ide-mode': 'extensions' });
  const ideAgentsBox = el('div', { id: 'hub-ide-agents' });
  const ideExtBox = el('div', { id: 'hub-ide-extensions' });
  const ideDesc = el('p', { id: 'hub-ide-desc' }, 'Bring local PreToolUse blocks and learned lessons into your agent.');
  const jumpCursor = el('button', { 'data-hub-jump': 'cursor' });
  const sdkCode = el('code', { id: 'hub-sdk-code' });
  const sdkCopy = el('button', { id: 'hub-sdk-copy' });
  const sdkDesc = el('p', { id: 'hub-sdk-desc' });
  const sdkSkill = el('button', { 'data-sdk-mode': 'skill' });
  const sdkMcp = el('button', { 'data-sdk-mode': 'mcp' });
  const sdkRelease = el('button', { 'data-sdk-mode': 'release' });
  const badgeVer = el('span', { 'data-tg-version-badge': '' }, 'Latest');
  const navCta = el('a', { href: '/checkout/pro', 'data-cta-id': 'install_nav_pro_checkout' });
  const teamCta = el('a', { href: '/pricing?utm_source=install_page&utm_medium=owned_page&utm_campaign=team_seats#team-seats', 'data-cta-id': 'install_page_team_seats' });
  const pilotCta = el('a', { href: '/pilot?utm_source=install_page&utm_medium=owned_page&utm_campaign=team_pilot', 'data-cta-id': 'install_page_team_pilot' });
  const bottomProCta = el('a', { href: '/checkout/pro?utm_source=install_page&utm_medium=owned_page&utm_campaign=install_pro_cta', 'data-cta-id': 'install_page_pro_checkout' });
  const handoffCopy = el('button', { id: 'mobile-handoff-copy', 'data-cta-id': 'install_mobile_handoff_copy' }, 'Copy link for laptop');
  const handoffEmail = el('a', { id: 'mobile-handoff-email', href: 'mailto:' });
  const ldNode = { textContent: '{"softwareVersion":"1.107.2"}' };
  const gridEl = el('div', { id: 'matrix-steps-grid' });
  const badgeEl = el('span', { id: 'matrix-enforcement-badge' });
  const noteEl = el('span', { id: 'matrix-note' });
  const matrixAgents = Object.fromEntries(ALL_AGENTS.map((a) => [a, el('button', { 'data-matrix-agent': a })]));
  const matrixMethods = Object.fromEntries(ALL_METHODS.map((m) => [m, el('button', { 'data-matrix-method': m })]));
  const byId = {
    'eve-cmd-code': eveCode, 'eve-cmd-note': eveNote, 'eve-copy-btn': eveCopy,
    'hub-cli-code': cliCode, 'hub-cli-desc': cliDesc, 'hub-cli-copy': cliCopy,
    'hub-ide-agents': ideAgentsBox, 'hub-ide-extensions': ideExtBox, 'hub-ide-desc': ideDesc,
    'hub-sdk-code': sdkCode, 'hub-sdk-copy': sdkCopy, 'hub-sdk-desc': sdkDesc,
    'matrix-steps-grid': gridEl, 'matrix-enforcement-badge': badgeEl, 'matrix-note': noteEl,
    'agent-setup-matrix': el('div', { id: 'agent-setup-matrix' }),
    'mobile-handoff-copy': handoffCopy, 'mobile-handoff-email': handoffEmail,
  };
  vm.runInNewContext(scriptMatch[1], {
    URLSearchParams,
    document: {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => {
        if (sel === 'script[type="application/ld+json"]') return ldNode;
        if (sel === 'a[data-cta-id="install_nav_pro_checkout"]') return navCta;
        if (sel === 'a[data-cta-id="install_page_team_seats"]') return teamCta;
        if (sel === 'a[data-cta-id="install_page_team_pilot"]') return pilotCta;
        if (sel === 'a[data-cta-id="install_page_pro_checkout"]') return bottomProCta;
        return null;
      },
      querySelectorAll: (sel) => ({
        '[data-matrix-agent]': Object.values(matrixAgents),
        '[data-matrix-method]': Object.values(matrixMethods),
        '[data-tg-version-badge]': [badgeVer],
        '[data-eve-audience]': [eveHuman, eveAgent],
        '[data-cli-os]': [cliBrew, cliWin, cliScoop],
        '[data-ide-mode]': [ideAgentsBtn, ideExtBtn],
        '[data-hub-jump]': [jumpCursor],
        '[data-sdk-mode]': [sdkSkill, sdkMcp, sdkRelease],
      }[sel] || []),
      createElement: (t) => el(t),
      createTextNode: (t) => ({ textContent: String(t) }),
    },
    window: { addEventListener() {} },
    location: { origin: 'https://thumbgate.ai', hash: '', search: '?utm_source=x&utm_campaign=install_hub' },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    setTimeout: () => 1,
    clearTimeout() {},
  });

  assert.equal(badgeVer.textContent, 'v1.107.2');
  assert.equal(navCta.getAttribute('href'), '/checkout/pro?utm_source=x&utm_campaign=install_hub');
  assert.equal(teamCta.getAttribute('href'), '/pricing?utm_source=x&utm_campaign=install_hub#team-seats');
  assert.equal(pilotCta.getAttribute('href'), '/pilot?utm_source=x&utm_campaign=install_hub');
  assert.equal(bottomProCta.getAttribute('href'), '/checkout/pro?utm_source=x&utm_campaign=install_hub');
  assert.match(INSTALL_HTML, /id="mobile-handoff-bar"/);
  assert.match(handoffEmail.getAttribute('href'), /^mailto:\?subject=Set%20up%20ThumbGate%20on%20your%20laptop&body=https%3A%2F%2Fthumbgate\.ai%2Finstall%3Futm_source%3Dx%26utm_campaign%3Dinstall_hub/);
  await handoffCopy.dispatch('click');
  assert.equal(copied[0], 'https://thumbgate.ai/install?utm_source=x&utm_campaign=install_hub');
  assert.equal(handoffCopy.textContent, 'Link copied for laptop');
  await eveAgent.dispatch('click');
  assert.equal(eveCode.textContent, 'npx skills add IgorGanapolsky/ThumbGate');
  await eveCopy.dispatch('click');
  assert.equal(copied[1], 'npx skills add IgorGanapolsky/ThumbGate');
  await cliWin.dispatch('click');
  assert.equal(cliCode.textContent, 'irm https://thumbgate.ai/install.ps1 | iex; thumbgate init --agent claude; thumbgate doctor');
  await cliScoop.dispatch('click');
  assert.equal(cliCode.textContent, 'scoop bucket add thumbgate https://github.com/IgorGanapolsky/homebrew-tap; scoop install thumbgate/thumbgate; thumbgate init --agent claude; thumbgate doctor');
  assert.match(INSTALL_HTML, /\.hub-pills\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(INSTALL_HTML, /\.hub-link\s*\{[^}]*min-height:\s*44px;/);
  assert.doesNotMatch(INSTALL_HTML, /data-hub-copy/);
  assert.match(INSTALL_HTML, /releases\/tag\/channel-github/);
  assert.match(INSTALL_HTML, /still points to the frozen npm package/);
  await ideExtBtn.dispatch('click');
  assert.equal(ideAgentsBox.hidden, true);
  assert.equal(ideExtBox.hidden, false);
  await jumpCursor.dispatch('click');
  assert.equal(matrixAgents.cursor.getAttribute('aria-pressed'), 'true');
  await sdkMcp.dispatch('click');
  assert.equal(sdkCode.textContent, 'https://thumbgate.ai/mcp');
  await sdkRelease.dispatch('click');
  assert.equal(sdkCode.textContent, 'https://github.com/IgorGanapolsky/ThumbGate/releases/tag/channel-github');
});
