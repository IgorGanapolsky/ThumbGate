'use strict';
// 24 Dec 2026 guard (Igor: "instead of advertising for all coding agents, we're just putting one Claude command").
// The homepage first screen must always: name every supported agent as a pickable chip, never lead with one agent's
// command, keep a clear tappable Get Pro button, and point non-developers to /for-business.
// Any PR that changes the first screen needs before and after phone pictures (see docs/agents/first-screen.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const hero = html.slice(html.indexOf('<section class="hero">'), html.indexOf('<div class="shell quick-setup"'));
const AGENTS = ['claude', 'grok', 'kiro', 'codex', 'gemini'];

test('first screen shows every supported agent as a chip, and each chip has its own install step', () => {
  for (const key of AGENTS) {
    assert.match(hero, new RegExp(`data-hero-agent="${key}"`), `chip for ${key}`);
    assert.match(html, new RegExp(`\\n\\s+${key}: \\{\\n\\s+auto:`), `setup text for ${key}`);
  }
  assert.match(hero, /Claude Code<\/a>[\s\S]*Grok Build<\/a>[\s\S]*Kiro <small>\(advisory\)<\/small>[\s\S]*ChatGPT \(Codex\) <small>\(still testing\)<\/small>[\s\S]*Gemini <small>\(Beta\)<\/small>/);
});

test('first screen never leads with one agent\'s command', () => {
  assert.match(hero, /id="heroInstall" hidden>/, 'the command box is hidden until an agent is picked');
  assert.match(hero, /id="heroInstallText"><\/span>/, 'and starts empty');
  const beforeChips = hero.slice(0, hero.indexOf('class="hero-agents"'));
  assert.doesNotMatch(beforeChips, /claude plugin install|thumbgate init|curl -fsSL/, 'no command above the picker');
});

test('phone CSS orders: value line, agent picker, send button, Get Pro; and Get Pro stays a tappable button', () => {
  const media = html.slice(html.indexOf('/* 22 Dec 2026: phone page is short and plain'));
  const phone = media.slice(0, media.indexOf('.hero-send{'));
  const order = (sel) => { const m = phone.match(new RegExp(sel.replace(/[.\\/]/g, '\\$&') + ' \\{ order: (\\d+)')); assert.ok(m, `order for ${sel}`); return Number(m[1]); };
  assert.ok(order('.hero-lede-short') < order('.hero-right .hero-agents'));
  assert.ok(order('.hero-right .hero-agents') < order('.hero-right .hero-free'));
  assert.match(html, /class="button-primary" href="\/checkout\/pro"[^>]*data-cta-id="hero_pro_checkout"/);
  assert.match(phone, /\.button-primary:visited/);
  assert.match(phone, /min-height: 48px/);
  assert.doesNotMatch(phone, /\.button-primary[^}]*text-decoration: underline/);
  assert.match(html, /\.hero-send\{display:flex[^}]*min-height:48px/, 'Send to my computer is a real 48px button on phones');
  assert.match(html, /\.hero-chip,\.hero-chip:visited\{[^}]*min-height:44px/, 'chips meet the 44px tap size');
});

test('non-developers have a path to /for-business from the first screen', () => {
  assert.match(hero, /<a href="\/for-business">/);
});

test('in a phone-width browser the chips, Send and Get Pro are all visible, tappable and nothing overflows', async (t) => {
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { return t.skip('playwright not installed'); } }
  const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  let browser;
  try { browser = await chromium.launch(exe ? { executablePath: exe, args: ['--no-sandbox'] } : {}); } catch { return t.skip('no browser available'); }
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('**/*', (r) => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
    const tmp = path.join(root, 'public', '_first-screen-guard.html');
    fs.writeFileSync(tmp, html.replace(/__PRO_PRICE_DOLLARS__/g, '19').replace(/__APP_ORIGIN__/g, 'https://thumbgate.ai'));
    try { await page.goto('file://' + tmp); } finally { fs.unlinkSync(tmp); }
    for (const key of AGENTS) {
      const box = await page.locator(`[data-hero-agent="${key}"]`).boundingBox();
      assert.ok(box && box.height >= 44 && box.width > 40, `${key} chip is visible and 44px tall`);
    }
    for (const sel of ['#heroSend', '[data-cta-id="hero_pro_checkout"]']) {
      const box = await page.locator(sel).boundingBox();
      assert.ok(box && box.height >= 44 && box.width > 200, `${sel} is a wide, 44px+ button`);
    }
    const style = await page.locator('[data-cta-id="hero_pro_checkout"]').evaluate((e) => getComputedStyle(e));
    assert.notEqual(style.textDecorationLine, 'underline');
    assert.ok(await page.locator('#heroInstall').isHidden(), 'no command before a pick');
    await page.click('[data-hero-agent="gemini"]');
    assert.match(await page.locator('#heroInstallText').textContent(), /--agent gemini/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390), 'no sideways scroll at 390px');
  } finally { await browser.close(); }
});

test('type is self-hosted (no reliance on the visitor having Inter) and the headline is large', () => {
  assert.match(html, /@font-face \{ font-family: "Inter Web"; src: url\("\/assets\/fonts\/inter-400\.woff2"\)/);
  assert.match(html, /font-family: "Display Web"; src: url\("\/assets\/fonts\/bricolage-800\.woff2"\)/);
  for (const f of ['inter-400', 'inter-700', 'bricolage-800']) {
    assert.ok(fs.existsSync(path.join(root, 'public', 'assets', 'fonts', `${f}.woff2`)), `${f}.woff2 ships with the site`);
  }
  assert.match(html, /\n    h1 \{[^}]*clamp\(32px, 4\.6vw, 62px\)/, 'desktop headline reaches 62px');
  assert.match(html, /\.eyebrow, \.section-kicker \{[^}]*font-family:inherit/, 'marketing labels are sans, monospace stays for code');
});

test('the header Get Pro button stays visible on phones (not hidden by the 700px rules)', () => {
  assert.doesNotMatch(html, /\.nav-links\s*>\s*\.nav-buy\s*\{\s*display:\s*none/, 'phone CSS must not hide the nav Get Pro button');
});
