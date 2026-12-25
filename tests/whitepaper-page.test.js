'use strict';

// Guards public/whitepaper.html (thumbgate.ai/whitepaper): structure, honesty rules, sourced prices and the
// interactive-diagram markup. The browser behaviour is proven in tests/e2e/whitepaper-diagrams.spec.js.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function stripHtmlToText(source) {
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    if (lower.startsWith('<script', i)) {
      const next = lower[i + 7];
      if (!next || /[\s>/]/.test(next)) {
        const closeStart = lower.indexOf('</script', i + 7);
        if (closeStart === -1) break;
        const closeEnd = source.indexOf('>', closeStart + 8);
        i = closeEnd === -1 ? source.length : closeEnd + 1;
        out += ' ';
        continue;
      }
    }
    if (source[i] === '<') {
      const tagEnd = source.indexOf('>', i + 1);
      if (tagEnd === -1) break;
      i = tagEnd + 1;
      out += ' ';
      continue;
    }
    out += source[i];
    i += 1;
  }
  return out.replaceAll('&amp;', '&').replace(/\s+/g, ' ');
}

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'whitepaper.html'), 'utf8');
const text = stripHtmlToText(html);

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
    // Learning numbers: a scripted replay, free plan and Pro limits (test license) side by side, never one headline.
    assert.match(text, /scripted replay/);
    assert.match(text, /After 10 thumbs-downs \(scripted replay\)\s*Free plan\s*Pro limits \(test license\)/);
    assert.match(text, /Rewordings written blind \(fresh set, December 14\), by the lesson\s*3 of 20\s*10 of 20/);
    assert.match(text, /22 of 30\s*1 of 30/);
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
});
