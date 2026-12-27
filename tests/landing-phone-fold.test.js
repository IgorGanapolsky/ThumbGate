'use strict';
// 22 Dec 2026: on phones the free install command leads and Get Pro is a quiet link (CSS order only; the DOM order below is unchanged).
// 28 Nov 2026 daily grade: on phones the consent banner covered both hero buttons,
// fine print sat above the fold, and the hero had no demo link.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const clarity = require('../scripts/clarity');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('the demo link sits right under the hero, and the tester comes before the install steps', () => {
  const actions = html.indexOf('class="hero-install"');
  const demo = html.indexOf('href="/demo" data-cta-id="hero_demo_link"');
  const tester = html.indexOf('<section id="try">');
  const install = html.indexOf('<section id="install">');
  assert.ok(actions > 0 && demo > actions && demo < tester, 'walkthrough follows the introduction and precedes the tester');
  assert.ok(tester < install, 'the tester precedes detailed installation');
  assert.match(html, /class="button-primary" href="\/checkout\/pro"[^>]*data-cta-id="hero_pro_checkout"/, "the paid option still links directly to checkout");
  assert.match(html, /<button[^>]*data-cta-id="hero_install_copy_primary"/, "the free install copy button stays beside it");
  // 21 Dec 2026 (Igor): one primary CTA in the hero; the Session 1 vs 12 replay stays on the page below.
  assert.doesNotMatch(html, /data-cta-id="hero_replay_sessions"/, 'the hero has one CTA, no replay button');
  assert.doesNotMatch(html, /id="session-replay"/, "the Session 1 vs 12 replay moved off the plain homepage");
  // 14 Dec 2026 re-review: the paste test sat 4,000px down, behind a 1,800px replay. It is now the first section
  // after the hero, and the replay moved below the offers.
  assert.ok(tester < html.indexOf('<section id="see-it"'), 'the tester comes before the teach replay');
  assert.ok(html.indexOf('<section id="hero"') === -1 && html.indexOf('<section class="hero">') < tester);
});

test('phones get a slim consent bar with shorter wording', () => {
  const page = clarity.injectAnalyticsTags('<html><head></head><body></body></html>', { pathname: '/', headers: { host: 'thumbgate.ai' } });
  assert.match(page, /var narrow=\(w\.innerWidth\|\|1024\)<640/);
  assert.match(page, /left:0;right:0;bottom:0/);
  assert.match(page, /"short":"May Microsoft Clarity and Orion measure your visit\? Neither loads unless you accept\. Declining also turns off Google Analytics cookies\."/);
});

test('footer and offer link rows give standalone links a 24px target (WCAG 2.5.8)', () => {
  assert.match(html, /\.footer-links a, \.offer-links a \{ display: inline-flex; align-items: center; min-height: 24px; \}/);
  assert.match(html, /<p class="offer-links"><a href="\/install">Start with the free CLI<\/a>/);
});

test('phone hero leads with the free install command, then the two-step thumbs-down to rule strip, Pro last (22 Dec 2026)', () => {
  assert.match(html, /<ol class="hero-steps"[^>]*>[\s\S]*?Flag a command[\s\S]*?warns your assistant by default[\s\S]*?command can still run[\s\S]*?<\/ol>/);
  const phone = html.slice(html.indexOf('@media (max-width: 700px) {\n      /* 22 Dec 2026: phone page'));
  const order = (sel) => {
    let pos = 0;
    while ((pos = phone.indexOf(sel, pos)) !== -1) {
      const end = phone.indexOf('}', pos);
      const block = end === -1 ? phone.slice(pos) : phone.slice(pos, end);
      const match = block.match(/order:\s*(\d+)/);
      if (match) return Number(match[1]);
      pos += sel.length;
    }
    return NaN;
  };
  assert.ok(order('.hero-right .hero-install') < order('.hero-steps'), 'install before the strip');
  assert.ok(order('.hero-steps') < order('.hero-copy .actions'), 'Pro link after the strip');
  assert.ok(html.indexOf('id="answers"') > html.indexOf('data-cta-id="hero_pro_checkout"'));
  assert.ok(html.indexOf('href="/play"') > html.indexOf('id="answers"'), 'demonstration follows the explanation');
  assert.doesNotMatch(html, /\.hero-install-free\s*\{[^}]*display:\s*none/, 'phone visitors can start the free install');
});

test('phone hero offers "Send this to my computer" via the share sheet or copies the text to paste to yourself, tracked, no server (22 Dec 2026)', () => {
  assert.match(html, /<button type="button" class="hero-send" id="heroSend" data-cta-id="hero_send_to_computer">Send this to my computer<\/button>/);
  assert.match(html, /navigator\.share\(\{ title: 'Install ThumbGate', text: text \}\)/);
  assert.match(html, /navigator\.clipboard\.writeText\(text\)/);
  assert.doesNotMatch(html, /mailto:/i, 'the landing page carries no mailto links');
  assert.match(html, /tgTrack\('send_to_computer_tap'/);
  assert.match(html, /\.hero-send\{display:none\}/, 'hidden on desktop');
});

test('closing band repeats one install call to action and keeps Pro as a quiet link to checkout (22 Dec 2026)', () => {
  const final = html.slice(html.indexOf('<section class="final">'));
  assert.match(final, /<a class="nav-buy" href="#install" data-cta-id="final_install_free">Install free<\/a>/);
  assert.match(final, /<a class="final-pro-link" href="\/checkout\/pro" data-offer-link data-cta-id="final_pro_checkout">Or get Pro<\/a>/);
  assert.doesNotMatch(final.slice(0, final.indexOf('launch-list')), /class="nav-buy" href="\/checkout\/pro"/);
});

test('send-to-computer handler shares, falls back to copy, stays quiet on cancel and shows the command when both fail (22 Dec 2026)', async () => {
  const vm = require('node:vm');
  const marker = "var b = document.getElementById('heroSend');";
  const markerPos = html.indexOf(marker);
  assert.ok(markerPos > 0, 'heroSend script marker not found');
  const openTagStart = html.lastIndexOf('<script>', markerPos);
  const closeTagStart = html.indexOf('</script>', markerPos);
  assert.ok(openTagStart >= 0 && closeTagStart > openTagStart, 'heroSend script tags not found');
  const script = html.slice(openTagStart + '<script>'.length, closeTagStart);
  const run = async (nav) => {
    let click; const types = [];
    const button = { textContent: 'Send this to my computer', addEventListener: (type, fn) => { types.push(type); click = fn; } };
    const events = [];
    const ctx = {
      document: { getElementById: (id) => (id === 'heroSend' ? button : { textContent: 'claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate' }) },
      navigator: nav,
      window: { tgTrack: (name, params) => events.push([name, params.method]) },
    };
    vm.runInNewContext(script, ctx);
    click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(types, ['click'], 'the handler is registered on click');
    return { button, events };
  };
  const shared = [];
  let r = await run({ share: (d) => { shared.push(d); return Promise.resolve(); } });
  assert.deepEqual(r.events, [['send_to_computer_tap', 'share_sheet']]);
  assert.match(shared[0].text, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(shared[0].text, /thumbgate\.ai/);
  const copied = [];
  r = await run({ share: () => Promise.reject({ name: 'NotAllowedError' }), clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } });
  assert.equal(copied.length, 1, 'a failed share falls back to copy');
  assert.match(copied[0], /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(copied[0], /https:\/\/thumbgate\.ai\//);
  assert.match(r.button.textContent, /^Copied/);
  r = await run({ share: () => Promise.reject({ name: 'AbortError' }), clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } });
  assert.equal(copied.length, 1, 'cancel is silent');
  r = await run({});
  assert.equal(r.events[0][1], 'copy');
  assert.match(r.button.textContent, /^Could not send\. On your computer run: claude plugin install/);
});

test('phone Get Pro stays a clear, tappable button in every link state (24 Dec 2026: it rendered as a grey underlined link that read as disabled)', () => {
  const phone = html.slice(html.indexOf('@media (max-width: 700px) {\n      /* 22 Dec 2026: phone page'));
  const rules = [...phone.matchAll(/\.hero-copy \.actions \.button-primary[^{]*\{([^}]*)\}/g)].map((m) => m[0]);
  assert.ok(rules.length >= 2, 'base and interactive-state rules exist');
  const all = rules.join('\n');
  assert.doesNotMatch(all, /text-decoration:\s*underline/, 'no underline: it looks like a link, not a button');
  assert.doesNotMatch(all, /color:\s*var\(--muted\)/, 'label is not grey');
  assert.match(all, /:visited/, 'visited keeps the button look');
  assert.match(all, /:hover/);
  assert.match(all, /:focus-visible/);
  assert.match(all, /:active/);
  assert.match(all, /min-height:\s*48px/, 'tap target is at least 44px');
  assert.match(all, /padding:\s*0 20px/, 'label has side padding');
  assert.match(all, /border:\s*1\.5px solid/, 'visible edge');
  assert.match(html, /<a class="button-primary" href="\/checkout\/pro"[^>]*data-cta-id="hero_pro_checkout"/, 'still goes to checkout');
});
