'use strict';

/**
 * xss-checkout-escape.test.js
 *
 * Regression for CodeQL js/reflected-xss #252: the `?email=` search param was
 * reflected into the checkout page's value="..." attribute via
 * escapeHtmlAttribute(), which escaped & " < > but NOT single quotes or
 * backticks — leaving it context-fragile and unrecognized as a sanitizer.
 * escapeHtmlAttribute is now a complete HTML-entity encoder.
 */

const { test } = require('node:test');
const assert = require('node:assert');

const { escapeHtmlAttribute, renderCheckoutIntentPage } = require('../src/api/server.js').__test__;

test('escapeHtmlAttribute escapes all attribute-breaking characters (& " \' ` < >)', () => {
  const raw = `a&b"c'd\`e<f>g`;
  const out = escapeHtmlAttribute(raw);
  assert.ok(!out.includes('"'), 'double quote must be escaped');
  assert.ok(!out.includes("'"), 'single quote must be escaped');
  assert.ok(!out.includes('`'), 'backtick must be escaped');
  assert.ok(!out.includes('<'), '< must be escaped');
  assert.ok(!out.includes('>'), '> must be escaped');
  assert.equal(out, 'a&amp;b&quot;c&#39;d&#96;e&lt;f&gt;g');
});

test('escapeHtmlAttribute escapes ALL occurrences (global), not just the first', () => {
  assert.equal(escapeHtmlAttribute('"a"b"'), '&quot;a&quot;b&quot;');
  assert.equal(escapeHtmlAttribute("'x'y'"), '&#39;x&#39;y&#39;');
});

test('checkout page does not reflect a malicious email as executable markup', () => {
  const attack = `"><script>alert(document.cookie)</script><input value='`;
  const html = renderCheckoutIntentPage(attack);
  // The raw attack sequence must never appear verbatim in the output.
  assert.ok(!html.includes('<script>alert(document.cookie)</script>'), 'script tag must not survive');
  assert.ok(!html.includes(`"><script`), 'attribute breakout sequence must not survive');
  // The escaped form must be present in the buyer-email value attribute.
  // Only a valid email is pre-filled, and always entity-encoded: an attack string becomes an empty value.
  assert.match(html, /name="customer_email" value="[^"<>]*"/, 'the buyer-email value attribute must stay closed');
  // A single-quote payload must also be neutralized.
  const html2 = renderCheckoutIntentPage(`x' onmouseover='alert(1)`);
  assert.ok(!html2.includes(`' onmouseover='`), 'single-quote breakout must not survive');
});

test('checkout page Pro copy stays truthful about personal vs Enterprise features', () => {
  const html = renderCheckoutIntentPage('buyer@example.com');
  assert.match(html, /Free keeps 3 learned checks active\. Pro keeps all of them active in Claude Code, plus recall and search of every lesson\./);
  assert.match(html, /name="customer_email" value="buyer@example\.com"/, 'a valid email is passed on to Stripe');
  assert.doesNotMatch(html, /team-shared rules|org dashboard is included/i);
  assert.doesNotMatch(html, /Lessons synced across all your machines/i);
  assert.doesNotMatch(html, /Hosted dashboard: gate stats, DPO export, org-wide rule library/i);
});
