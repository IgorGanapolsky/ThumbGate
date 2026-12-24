'use strict';
// 24 Dec 2026: the homepage's first screen, problems section and four steps use everyday words.
// Technical words belong on /how-it-works (For engineers).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function between(start, end) {
  const a = html.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = html.indexOf(end, a);
  assert.ok(b > a, `missing ${end}`);
  return html.slice(a, b).replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ');
}

const JARGON = /\bagents?\b|PreToolUse|force-push|force push|\bhooks?\b|\brepo\b|\bCLI\b|\bMIT\b|\bgates?\b|\.thumbgate|\bMCP\b|\bJSON\b/i;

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
