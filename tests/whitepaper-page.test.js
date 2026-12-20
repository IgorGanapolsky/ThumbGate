'use strict';

// Guards public/whitepaper.html (thumbgate.ai/whitepaper): structure, honesty rules, sourced prices and the
// interactive-diagram markup. The browser behaviour is proven in tests/e2e/whitepaper-diagrams.spec.js.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'whitepaper.html'), 'utf8');
const text = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('whitepaper page', () => {
  it('has every section of the paper with a table of contents entry', () => {
    for (const id of ['abstract', 'problem', 'threat-model', 'architecture', 'hooks', 'decision', 'baseline', 'learning',
      'override', 'proactive', 'risk', 'data', 'evaluation', 'eval-method', 'eval-gate', 'eval-spot', 'eval-latency',
      'eval-embeddings', 'eval-risk', 'eval-learning', 'fail-mode', 'limitations', 'alternatives', 'deployment', 'pricing', 'roadmap',
      'corrections', 'references']) {
      assert.match(html, new RegExp('id="' + id + '"'), 'missing section #' + id);
      assert.match(html, new RegExp('class="toc"[\\s\\S]*href="#' + id + '"'), 'table of contents misses #' + id);
    }
  });

  it('every in-page link and diagram component points at an element that exists', () => {
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const refs = [...html.matchAll(/(?:href|data-href)="#([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 40);
    for (const ref of refs) assert.ok(ids.has(ref), 'dangling #' + ref);
  });

  it('keeps the anchors edition 2.0 published, so old links still land on the right section', () => {
    // public/evaluations.html links /whitepaper#retractions (review of #6471).
    for (const id of ['retractions', 'comparison', 'design', 'methodology', 'golden-dataset', 'tool-call-correctness', 'red-team',
      'latency', 'learning', 'human-review', 'monitoring', 'reproduce', 'threat-model', 'problem', 'abstract', 'references']) {
      assert.match(html, new RegExp(' id="' + id + '"'), 'missing anchor #' + id);
    }
  });

  it('carries a last-updated date, the audited commit and the release', () => {
    assert.match(html, /Last updated: <time datetime="\d{4}-\d{2}-\d{2}">/);
    assert.match(html, /commit\/[0-9a-f]{40}/);
    assert.match(html, /"dateModified": "\d{4}-\d{2}-\d{2}"/);
    assert.match(text, /release 1\.\d+\.\d+/);
  });

  it('has no leftover UPDATE markers now that the December 18 results are filled in', () => {
    assert.ok(!html.includes('UPDATE-WITH-NEW-RESULTS'), 'a placeholder marker is still in the page');
    for (const filled of ['190 cases: 181 pass, 9 stricter', '8 of 9 verified public incidents', '79 of 80 pass', '3,748 of 3,748', '0.19 per 1,000', '117 of 1,174']) {
      assert.ok(text.includes(filled), 'missing filled result: ' + filled);
    }
  });

  it('makes none of the banned claims', () => {
    for (const re of [/NIST compliant/i, /CrowdStrike recommended/i, /prevents prompt injection/i, /15 blocked/i,
      /self-improving firewall/i, /learns and adapts automatically/i, /cannot repeat this mistake/i, /hard-blocks every rule/i]) {
      assert.doesNotMatch(text, re);
    }
    const facts = JSON.parse(fs.readFileSync(path.join(root, 'config', 'product-facts.json'), 'utf8'));
    for (const { pattern, why } of facts.bannedClaims) {
      assert.doesNotMatch(text, new RegExp(pattern, 'i'), why);
    }
  });

  it('states the weak results next to the strong ones', () => {
    assert.match(text, /-0\.7 points/);
    assert.match(text, /Retracted/);
    assert.match(text, /10 of 20 by the lesson/);
    assert.match(text, /59 \/ 59/);
    assert.match(text, /89 \/ 89/);
    assert.match(text, /45 \/ 59/);
    assert.match(text, /a deny where an ask was expected is reported separately as stricter/);
    assert.match(text, /all-MiniLM-L6-v2/);
    assert.match(text, /word-hash vector/);
    assert.match(text, /Still optional/);
    assert.match(text, /not a validated prediction/);
    assert.match(text, /0\.60 on familiar action types and 0\.52 on novel ones/);
    assert.match(text, /Not a sandbox/);
  });

  it('quotes prices and limits that match the code', () => {
    const offer = require('../scripts/commercial-offer');
    const limits = require('../scripts/rate-limiter');
    assert.ok(text.includes('$' + offer.PRO_MONTHLY_PRICE_DOLLARS + ' per month'));
    assert.ok(text.includes('$' + offer.PRO_ANNUAL_PRICE_DOLLARS + ' per year'));
    assert.ok(text.includes('$' + offer.TEAM_MONTHLY_PRICE_DOLLARS + ' per user per month'));
    assert.ok(text.includes(limits.FREE_TIER_MAX_GATES + ' active learned rules'));
    assert.ok(text.includes(limits.TRIAL_DAYS + ' days of full Pro'));
  });

  it('ships interactive, accessible, self-contained diagrams', () => {
    const figures = html.match(/<figure class="dg"/g) || [];
    assert.ok(figures.length >= 5, 'expected at least 5 diagrams');
    assert.equal((html.match(/<figure class="dg" id="fig-/g) || []).length, figures.length);
    assert.ok((html.match(/class="part"/g) || []).length >= 20);
    for (const m of html.matchAll(/<g class="part"([^>]*)>/g)) {
      assert.match(m[1], /data-title="[^"]+"/);
      assert.match(m[1], /data-desc="[^"]+"/);
      assert.match(m[1], /data-href="#[^"]+"/);
    }
    assert.match(html, /id="wp-lightbox"[^>]*role="dialog"[^>]*aria-modal="true"/);
    assert.match(html, /<svg class="dgs"[^>]*role="img"/);
    assert.doesNotMatch(html, /<script[^>]+src="https:\/\/(?!plausible\.io)/, 'no third-party script besides analytics');
    assert.match(html, /@media print/);
    assert.ok(!html.includes('<' + '\\/'), 'an escaped closing tag (<\\/script>) would swallow the page');
  });

  it('cites every reference it lists', () => {
    const listed = [...html.matchAll(/<li id="(ref-\d+)"/g)].map((m) => m[1]);
    assert.ok(listed.length >= 10);
    for (const id of listed) assert.ok(html.includes('href="#' + id + '"'), id + ' is listed but never cited');
  });

  it('keeps diagrams readable and touch-friendly on narrow phone screens', () => {
    const mobileBlock = html.match(/@media \(max-width:560px\)\{[^\n]+\}/);
    assert.ok(mobileBlock, 'missing <=560px mobile media query');
    assert.doesNotMatch(mobileBlock[0], /button\[data-a="fit"\]\{display:none\}/, 'Fit button must stay accessible on phone');
    assert.match(mobileBlock[0], /figure\.dg\{overflow-x:auto/);
    assert.match(mobileBlock[0], /figure\.dg svg\{min-width:600px\}/);
    assert.match(mobileBlock[0], /\.lb-panel\{left:\.6rem;right:\.6rem;bottom:2\.6rem;max-width:none/);
    assert.match(html, /gesture\.moved <= 12/, 'touch tap drift tolerance should allow finger taps up to 12px');
  });
});
