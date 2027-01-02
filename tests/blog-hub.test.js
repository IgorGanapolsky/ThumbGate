'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('blog hub is a Poolside-style series index with CTAs', () => {
  const hub = read('public', 'blog.html');
  assert.match(hub, /Agent Firewall Engineering/i);
  assert.match(hub, /Process over outcome/i);
  assert.match(hub, /Inside your boundary/i);
  assert.match(hub, /href="\/blog\/process-over-outcome-gates"/);
  assert.match(hub, /href="\/blog\/inside-your-boundary"/);
  assert.match(hub, /href="\/blog\/a-10-dollar-vps-is-not-a-computer"/);
  assert.match(hub, /Igor Ganapolsky · 7 min read/);
assert.match(hub, /href="\/blog\/a-receipt-is-not-world-state"/);
  assert.match(hub, /Igor Ganapolsky · 11 min read/);

  assert.match(hub, /class="nav-buy" href="\/pilot">Team pilot · by request<\/a>/);
  assert.doesNotMatch(hub, /Enterprise gate · \$499/);
  assert.match(hub, /"@type": "Blog"/);
});

test('blog posts exist with honest process and boundary claims', () => {
  const processPost = read('public', 'blog', 'process-over-outcome-gates.html');
  const boundaryPost = read('public', 'blog', 'inside-your-boundary.html');

  assert.match(processPost, /Process over outcome/i);
  assert.match(processPost, /not(?:<\/strong>)?\s*retrain your model/i);
  assert.match(processPost, /Autoresearch safety/i);
  // The $499 Setup Sprint is retired; posts point teams at the pilot.
  assert.doesNotMatch(processPost, /\$499|Setup Sprint/);
  assert.match(processPost, /href="\/pilot"/);

  assert.match(boundaryPost, /inside your boundary/i);
  assert.match(boundaryPost, /Local-first checks/i);
  assert.match(boundaryPost, /14-day team pilot/i);
  assert.doesNotMatch(boundaryPost, /\$499|Setup Sprint/);
  assert.match(boundaryPost, /do not claim a full air-gapped/i);

  const computerPost = read('public', 'blog', 'a-10-dollar-vps-is-not-a-computer.html');
  assert.match(computerPost, /A \$10 VPS is not a Computer/);
  assert.match(computerPost, /Igor Ganapolsky · 7 min read/);
  assert.match(computerPost, /CHAT_COMPLETIONS_ONLY/);
  assert.match(computerPost, /POLICY_CUE_NOT_DRIVER/);
  assert.doesNotMatch(computerPost, /https?:\/\/thumbgate\.app/i);
  assert.match(computerPost, /href="\/install"/);
  assert.match(computerPost, /cursor\.com\/blog/);
  assert.match(computerPost, /Related posts/);
  assert.doesNotMatch(computerPost, /\$499/);
  assert.doesNotMatch(computerPost, /Continuity/);
  assert.doesNotMatch(computerPost, /1,800/);
const receiptPost = read('public', 'blog', 'a-receipt-is-not-world-state.html');
  assert.match(receiptPost, /A receipt is not world-state/);
  assert.match(receiptPost, /Igor Ganapolsky · 11 min read/);
  assert.match(receiptPost, /Table of Contents/);
  assert.match(receiptPost, /Related posts/);
  assert.match(receiptPost, /cursor\.com\/blog/);
  assert.match(receiptPost, /thumbgate\.ai\/guide\?utm_source=blog/);
  assert.match(receiptPost, /"@type": "FAQPage"/);
  assert.match(receiptPost, /articleSection": "research"/);
  assert.doesNotMatch(receiptPost, /\$499/);
  assert.doesNotMatch(receiptPost, /Hashnode/i);

});

test('server maps /blog/* posts like learn and guides', () => {
  const server = read('src', 'api', 'server.js');
  assert.match(server, /const BLOG_DIR = /);
  assert.match(server, /BLOG_PAGE_PATHS_BY_SLUG/);
  assert.match(server, /pathname\.startsWith\('\/blog\/'\)/);
  assert.match(server, /dir: 'blog', route: '\/blog'/);
});

test('the long-form article template follows the blog style guide', () => {
  const guide = read('docs', 'BLOG_STYLE_GUIDE.md');
  assert.match(guide, /approaches only/i);
  assert.match(guide, /What this does not do/);
  const css = read('public', 'assets', 'blog-article.css');
  assert.match(css, /--measure: 40rem/);
  assert.match(css, /\.figure-wide/);
  // Borrow approaches, not branding: no third-party web fonts or another company's type names.
  assert.doesNotMatch(css, /@import|@font-face|anthropic/i);
  const js = read('public', 'assets', 'blog-article.js');
  assert.match(js, /requestAnimationFrame/);
});

test('no-llm-in-the-gate uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'no-llm-in-the-gate.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /0 of 67/);
  assert.match(post, /27 of 27/);
  // Force-push and rm -rf on home or root are default denies; never describe them as warn-only again.
  assert.doesNotMatch(post, /Warn \+ log<\/td><td><code>rm -rf/);
});

test('process-over-outcome-gates uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'process-over-outcome-gates.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /17 ways to fake a green run/);
});

test('the git-at-agent-scale benchmark runs and measures every operation it reports', () => {
  const { run } = require(path.join(root, 'evals', 'bench', 'git-at-agent-scale.bench.js'));
  const out = run();
  assert.equal(out.trackedFiles, 2000);
  assert.equal(out.sanity.isDirty, true);
  assert.deepEqual(out.sanity.stagedFiles, ['staged.js']);
  for (const key of ['subprocess', 'cacheHit', 'cacheMiss', 'rendezvous', 'hashAnchor']) {
    assert.ok(out.results[key].medianMs >= 0, key);
    assert.ok(out.results[key].p95Ms >= out.results[key].medianMs, key);
  }
});

test('git-at-agent-scale reports reproducible timings and states where each module is used', () => {
  const post = read('public', 'blog', 'git-at-agent-scale.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="table-wrap"/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /bench\/git-at-agent-scale\.bench\.js/);
  assert.match(post, /not in the default check/);
  // The Aug 19 table's unreproducible speedup claims stay gone.
  assert.doesNotMatch(post, /213x|312x|149x/);
  assert.doesNotMatch(post, /<style>/);
});

test('/onboarding 4-step Guardrail Blueprint funnel executes state machine, Windows toggle, Back, Start Over, and Copy', async () => {
  const html = read('public', 'onboarding.html');
  assert.match(html, /id="guardrail-blueprint-funnel"/);
  assert.match(html, /id="zf-seg-4"/);
  assert.doesNotMatch(html, /zeely/i);
  assert.doesNotMatch(html, /0%\s+(?:rule|recall)?\s*decay/i);
  assert.doesNotMatch(html, /\bnpx\s+thumbgate\b/);

  const fnStart = html.indexOf('(function initGuardrailFunnel()');
  const fnEnd = html.indexOf('\n// Initial setup', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'initGuardrailFunnel block must exist');
  const scriptSrc = html.slice(fnStart, fnEnd);

  function makeNode(tag, attrs = {}, text = '') {
    const listeners = {};
    const children = [];
    return {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      style: {},
      disabled: false,
      children,
      _text: text,
      get firstChild() { return children[0] || null; },
      removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); return c; },
      get textContent() { return this._text + children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); children.length = 0; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { children.push(c); return c; },
      addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
      dispatch(t) { for (const fn of listeners[t] || []) fn(); },
    };
  }
  function findAll(node, pred, out = []) {
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  }

  const stage = makeNode('div', { id: 'zf-stage' });
  const backBtn = makeNode('button', { id: 'zf-back-btn' });
  const segs = [1, 2, 3, 4].map((n) => makeNode('div', { id: `zf-seg-${n}` }));
  const byId = { 'zf-stage': stage, 'zf-back-btn': backBtn, 'zf-seg-1': segs[0], 'zf-seg-2': segs[1], 'zf-seg-3': segs[2], 'zf-seg-4': segs[3] };
  const copied = [];
  let pendingTimer = null;

  vm.runInNewContext(scriptSrc, {
    document: {
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => makeNode(tag),
    },
    navigator: {
      clipboard: {
        writeText: (t) => { copied.push(t); return Promise.resolve(); },
      },
    },
    setTimeout: (fn) => { pendingTimer = fn; return 1; },
    clearTimeout: () => { pendingTimer = null; },
  });

  assert.match(stage.textContent, /Step 1 of 4/);
  assert.equal(backBtn.disabled, true);

  const kiroBtn = findAll(stage, (n) => n.getAttribute('data-zf-agent') === 'kiro')[0];
  assert.ok(kiroBtn);
  kiroBtn.dispatch('click');
  assert.ok(pendingTimer);
  pendingTimer();
  assert.match(stage.textContent, /Step 2 of 4/);
  assert.equal(backBtn.disabled, false);

  backBtn.dispatch('click');
  assert.match(stage.textContent, /Step 1 of 4/);

  findAll(stage, (n) => n.getAttribute('data-zf-agent') === 'kiro')[0].dispatch('click');
  pendingTimer();
  const infraBtn = findAll(stage, (n) => n.getAttribute('data-zf-threat') === 'infra')[0];
  infraBtn.dispatch('click');
  pendingTimer();
  assert.match(stage.textContent, /Step 3 of 4/);
  assert.match(stage.textContent, /\[GATE:terraform-destroy\]/);
  assert.match(stage.textContent, /ordinary production deploys warn by default/);

  findAll(stage, (n) => n.getAttribute('id') === 'zf-proof-continue')[0].dispatch('click');
  assert.match(stage.textContent, /Step 4 of 4/);

  findAll(stage, (n) => n.getAttribute('data-zf-team') === 'small')[0].dispatch('click');
  pendingTimer();
  for (let i = 0; i < 4 && pendingTimer; i += 1) {
    const fn = pendingTimer;
    pendingTimer = null;
    fn();
  }

  assert.match(stage.textContent, /Your Local Guardrail Blueprint · Ready/);
  const preUnix = findAll(stage, (n) => n.getAttribute('id') === 'zf-blueprint-cmd')[0];
  assert.match(preUnix.textContent, /cd \/path\/to\/your-project .*thumbgate init --agent kiro/);

  const winToggle = findAll(stage, (n) => n.getAttribute('data-zf-os') === 'windows')[0];
  assert.ok(winToggle);
  winToggle.dispatch('click');
  const preWin = findAll(stage, (n) => n.getAttribute('id') === 'zf-blueprint-cmd')[0];
  assert.match(preWin.textContent, /install\.ps1 \| iex; thumbgate init --agent kiro/);

  const copyBtn = findAll(stage, (n) => n.getAttribute('id') === 'zf-blueprint-copy')[0];
  copyBtn.dispatch('click');
  await Promise.resolve();
  assert.equal(copied[0], preWin.textContent);

  const restartBtn = findAll(stage, (n) => n.getAttribute('id') === 'zf-restart-btn')[0];
  restartBtn.dispatch('click');
  assert.match(stage.textContent, /Step 1 of 4/);
});

test('2027-01-01 Amodei + LastKV + Interpretability essay and shared read-with-agent widget work across pages', async () => {
  const slug = '2027-01-01-luck-is-not-a-firewall-kv-cache-amodei-interpretability';
  const post = read('public', 'blog', `${slug}.html`);
  const hub = read('public', 'blog.html');
  const compare = read('public', 'compare', 'anthropic-containment.html');
  const sharedJs = read('public', 'assets', 'read-with-agent.js');
  const sharedCss = read('public', 'assets', 'read-with-agent.css');

  assert.match(hub, new RegExp(`href="/blog/${slug}"`));
  assert.match(post, /Luck Is Not a Firewall/);
  assert.match(post, /Dario Amodei/);
  assert.match(post, /LastKV/);
  assert.match(post, /Assistant Axis/);
  assert.match(post, /What this does not do/);
  assert.match(post, /fallback blocking floor/);
  assert.match(post, /thumbgate init --agent cursor/);
  assert.match(post, /thumbgate init --agent kiro/);
  assert.match(post, /\/assets\/read-with-agent\.css/);
  assert.match(post, /\/assets\/read-with-agent\.js/);
  assert.doesNotMatch(post, /0%\s+(?:rule|recall)?\s*decay/i);
  assert.doesNotMatch(post, /\bnpx\s+thumbgate\b/);

  assert.match(compare, /January 2027 update: luck is not a firewall/);
  assert.match(compare, /\/assets\/read-with-agent\.css/);
  assert.match(compare, /\/assets\/read-with-agent\.js/);
  assert.match(sharedCss, /\.rwa-btn\s*\{[^}]*min-height:\s*44px;/);

  const q0 = { attrs: {}, textContent: 'Question zero?', listeners: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { this.listeners[t] = f; } };
  const q1 = { attrs: {}, textContent: 'Question one?', listeners: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { this.listeners[t] = f; } };
  const chatgpt = { href: '' };
  const claude = { href: '' };
  const perplexity = { href: '' };
  const copyBtn = { textContent: 'Copy', listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
  const rootEl = { getAttribute: (k) => (k === 'data-rwa-url' ? 'https://thumbgate.ai/blog/test' : null), querySelectorAll: () => [q0, q1] };
  const copied = [];

  vm.runInNewContext(sharedJs, {
    document: {
      getElementById: (id) => ({ 'read-with-your-agent': rootEl, 'rwa-chatgpt': chatgpt, 'rwa-claude': claude, 'rwa-perplexity': perplexity, 'rwa-copy': copyBtn }[id] || null),
    },
    navigator: { clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } },
    setTimeout: () => 1,
  });

  assert.equal(q0.attrs['aria-pressed'], 'true');
  assert.match(chatgpt.href, /^https:\/\/chatgpt\.com\/\?q=.*Question%20zero/);
  assert.match(claude.href, /^https:\/\/claude\.ai\/new\?q=.*Question%20zero/);
  assert.match(perplexity.href, /^https:\/\/www\.perplexity\.ai\/search\?q=.*Question%20zero/);
  q1.listeners.click();
  assert.equal(q1.attrs['aria-pressed'], 'true');
  copyBtn.listeners.click();
  await Promise.resolve();
  assert.match(copied[0], /https:\/\/thumbgate\.ai\/blog\/test.*Question one\?/);
});
