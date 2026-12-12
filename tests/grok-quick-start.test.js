'use strict';
// Grok Build quick start (12 Dec 2026): a new grok terminal user gets one page with the install command, the
// exact denial text the plugin's hook prints, the blocks.log line and an honest tested/not-tested box.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const page = read('public/grok.html');

test('/grok is routed, in the sitemap and in the post-deploy check', () => {
  const server = read('src/api/server.js');
  assert.match(server, /pathname === '\/grok' \|\| pathname === '\/grok\.html'/);
  assert.match(server, /\{ path: '\/grok'/);
  const manifest = JSON.parse(read('config/post-deploy-marketing-pages.json'));
  const entry = manifest.pages.find((p) => p.route === '/grok');
  assert.ok(entry && page.includes(entry.sentinel));
});

test('the page gives the install, list, test and removal commands the plugin really uses', () => {
  assert.match(page, /grok plugin install 'IgorGanapolsky\/ThumbGate#plugins\/cursor-marketplace' --trust/);
  assert.match(page, /grok plugin list/);
  assert.match(page, /grok plugin uninstall thumbgate/);
  assert.match(page, /git init &amp;&amp; grok/);
  const plugin = JSON.parse(read('plugins/cursor-marketplace/plugin.json'));
  assert.equal(plugin.name, 'thumbgate');
  assert.ok(page.includes(`<code>${plugin.version}</code>`), 'the manifest version shown matches plugin.json');
  assert.ok(fs.existsSync(path.join(ROOT, 'plugins/cursor-marketplace/hooks/hooks.json')));
});

test('the denial texts on the page are the ones the hook and the gate print', () => {
  const defaults = read('config/gates/default.json');
  assert.match(defaults, /Force push blocked\. It rewrites remote history and can destroy other people's commits, and it cannot be undone\./);
  assert.match(page, /\[GATE:force-push\] Force push blocked\. It rewrites remote history and can destroy other people's commits, and it cannot be undone\./);
  const hook = read('plugins/cursor-marketplace/scripts/gate-check.sh');
  const floor = 'ThumbGate could not run its full check in time, and this command looks catastrophic, so it was blocked. Retry; run: npx thumbgate doctor';
  assert.ok(hook.includes(floor), 'the backstop text is still in gate-check.sh');
  assert.ok(page.includes(floor), 'the page quotes the backstop text exactly');
  assert.match(page, /DENY force-push cursor Shell "git push --force --dry-run"/);
});

test('the page says what was tested and what was not, with the date', () => {
  assert.match(page, /What we tested, and what we did not \(12 Dec 2026\)/);
  assert.match(page, /Not yet recorded:/);
  assert.match(page, /WSL/);
  assert.match(page, /href="\/support"/);
});

test('home Grok tab, /install and /guide link the quick start, and the page keeps the no-unverified wording', () => {
  const home = read('public/index.html');
  const grokPanel = home.slice(home.indexOf('id="apanel-grok"'));
  assert.match(grokPanel, /href="\/grok"/);
  assert.match(grokPanel, /The hook's denial starts <code>\[GATE:force-push\] Force push blocked\.<\/code>/);
  assert.match(read('public/install.html'), /href="\/grok"/);
  assert.match(read('public/guide.html'), /href="\/grok"/);
  assert.doesNotMatch(page, /unverified|not tested yet|not verified/i);
});

test('the agent table names the Grok Build terminal app', () => {
  const facts = JSON.parse(read('config/product-facts.json'));
  assert.ok(facts.runtimes.some((r) => r.name === 'Grok Build terminal app'));
  assert.match(read('public/llm-context.md'), /Grok Build terminal app/);
});
