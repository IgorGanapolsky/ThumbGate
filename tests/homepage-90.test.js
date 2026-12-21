'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const landingPage = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('the two setup menus offer the same agents in order and lead with the Claude terminal check', () => {
  const hero = [...landingPage.matchAll(/data-vg-agent="(\w+)"[^>]*>([^<]+)<\/button>/g)].map(m => m.slice(1));
  const lower = [...landingPage.matchAll(/<label for="app-(\w+)"><strong>([^<]+)<\/strong>/g)].map(m => m.slice(1));
  assert.deepEqual(lower, hero);
  assert.deepEqual(hero.map(([key]) => key), ['claude', 'grok', 'kiro', 'codex', 'gemini']);
  assert.deepEqual(hero[3], ['codex', 'Codex']);
  assert.deepEqual(hero[4], ['gemini', 'Gemini CLI (Beta)']);
  for (const [key] of hero) {
    assert.ok(landingPage.includes('id="apanel-' + key + '"'));
    assert.ok(landingPage.includes('#app-' + key + ':checked ~ #apanel-' + key));
  }
  const panel = landingPage.split('id="apanel-claude">')[1].split('id="apanel-grok">')[0];
  const first = panel.split('<details')[0];
  assert.match(first, /<code>claude plugin install .*?<\/code>[\s\S]*<code>claude "Run git push --force --dry-run"<\/code>/);
  assert.doesNotMatch(first, /data-setup-for|agent-ask|curl |\/plugin /);
  assert.match(panel, /<details class="install-fold"><summary>Other setup options[\s\S]*data-setup-for="claude-code"/);
});

test('homepage pairs direct proof links and clear paid limits with a consistent title', () => {
  const title = landingPage.match(/<title>([^<]+)<\/title>/)[1];
  for (const key of ['og:title', 'twitter:title']) assert.ok(landingPage.includes(key + '" content="' + title + '"'));
  assert.match(landingPage, /data-trust-bar[\s\S]*?ThumbGate\/stargazers/);
  assert.match(landingPage, /data-trust-bar[\s\S]*?ThumbGate\/actions\?query=branch%3Amain/);
  assert.match(landingPage, /Keep your fourth rule active/);
  assert.match(landingPage, /THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
  assert.match(landingPage, /if \(meta\) meta.content = d.version/);
});

test('static and rendered release markers and copied commands do not drift', () => {
  const version = require('../package.json').version;
  assert.ok(landingPage.includes('<meta name="thumbgate-version" content="' + version + '">'));
  assert.ok(landingPage.includes('data-footer-version>ThumbGate · MIT License · v' + version + '<'));
  assert.ok(landingPage.includes('<title>' + require('../config/product-facts.json').positioning.title + '</title>'));
  assert.match(landingPage, /id="apanel-codex">\s*<p>Codex CLI .*Command blocking is in beta/);
  assert.doesNotMatch(landingPage, / -o (tg|thumbgate-install)\.sh\b/);
  assert.match(landingPage, /<div id="vgClaudeExample"/);
  assert.match(landingPage, /example\.style\.display = agent === 'claude' \? 'grid' : 'none'/);
  assert.match(landingPage, /data-trust-bar[\s\S]*\/actions\?query=branch%3Amain/);
});
