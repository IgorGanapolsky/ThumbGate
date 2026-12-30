'use strict';
// 24 Dec 2026: the homepage's first screen, problems section and four steps use everyday words.
// Technical words belong on /how-it-works (For engineers).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function stripHtmlBlock(input, tagName) {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let out = '';
  let lower = input.toLowerCase();
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const nextChar = lower[start + openToken.length] || '';
    if (nextChar && !/[\s>/]/.test(nextChar)) {
      out += input.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += `${input.slice(pos, start)} `;
    const closeIdx = lower.indexOf(closeToken, start + openToken.length);
    if (closeIdx === -1) break;
    const closeEnd = input.indexOf('>', closeIdx + closeToken.length);
    pos = closeEnd === -1 ? input.length : closeEnd + 1;
  }
  return out;
}

function stripHtmlToText(input) {
  const withoutBlocks = stripHtmlBlock(stripHtmlBlock(String(input || ''), 'style'), 'script');
  let out = '';
  let inTag = false;
  for (let i = 0; i < withoutBlocks.length; i += 1) {
    const ch = withoutBlocks[i];
    if (ch === '<') {
      inTag = true;
      out += ' ';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

function between(start, end) {
  const a = html.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = html.indexOf(end, a);
  assert.ok(b > a, `missing ${end}`);
  return stripHtmlToText(html.slice(a, b));
}

const JARGON = /\bagents?\b|\bcoding\b|Claude Code|Grok Build|\bCodex\b|\bKiro\b|\bGemini\b|\bCursor\b|PreToolUse|force-push|force push|\bhooks?\b|\brepo\b|\bCLI\b|\bMIT\b|\bgates?\b|\.thumbgate|\bMCP\b|\bJSON\b/i;

test('first screen is in plain words', () => {
  const hero = between('<!-- HERO -->', '</section>');
  assert.doesNotMatch(hero, JARGON);
});

test('problems section and four steps are in plain words', () => {
  assert.doesNotMatch(between('<section id="answers"', '</section>'), JARGON);
  assert.doesNotMatch(between('<section id="problems"', '</section>'), JARGON);
  assert.doesNotMatch(between('<section id="how-it-works">', '<section id="install">'), JARGON);
});

test('technical detail is kept on For engineers, not deleted', () => {
  const eng = fs.readFileSync(path.join(__dirname, '..', 'public', 'how-it-works.html'), 'utf8');
  assert.match(eng, /PreToolUse/);
  assert.match(eng, /id="engineer-steps"/);
});

test('For Engineers links to one voluntary form with separate research and quote permissions', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'how-it-works.html'), 'utf8');
  const start = html.indexOf('id="deep-dive"');
  const end = html.indexOf('id="choose-assistant"', start);
  assert.ok(start >= 0 && end > start);
  assert.match(html.slice(start, end), /href="\/how-it-works#engineer-questions"/);
  assert.match(page, /href="#engineer-questions"/);
  const section = page.match(/<section id="engineer-questions"[^>]*>[\s\S]*?<\/section>/)?.[0];
  assert.ok(section);
  assert.match(section, /action="\/api\/engineer-answers" method="POST"/);
  assert.deepEqual([...section.matchAll(/name="(q[1-5])"/g)].map(m => m[1]), ['q1','q2','q3','q4','q5']);
  assert.match(section, /<input [^>]*name="consent"[^>]*required/);
  assert.match(section, /<input [^>]*name="quote"/);
  assert.doesNotMatch(section, /<input [^>]*name="(?:contact|quote)"[^>]*(?:checked|required)/);
  assert.match(section, /mailto:privacy@thumbgate\.ai/);
  assert.doesNotMatch(section, /github\.com|external_surveys|\/api\/feedback/);
});
