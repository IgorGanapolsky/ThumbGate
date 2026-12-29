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
  const floor = 'ThumbGate could not run its full check in time, and this command looks catastrophic, so it was blocked. Ask again in a few seconds for the full check.';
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

// 14 Dec 2026: a fresh Grok Build setup waited ~14 s for npm on the first checks, and `npx thumbgate doctor` did not help.
test('the plugin hook runs ThumbGate from the repository it was installed from, with no npm and no shim', () => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-grok-fresh-'));
  const work = path.join(home, 'w');
  fs.mkdirSync(work);
  try {
    const hook = path.join(ROOT, 'plugins', 'cursor-marketplace', 'scripts', 'gate-check.sh');
    const env = { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: home, GROK_PLUGIN_ROOT: path.join(ROOT, 'plugins', 'cursor-marketplace'), npm_config_offline: 'true' };
    const res = spawnSync('bash', [hook], { input: JSON.stringify({ command: 'git push --force --dry-run', cwd: work }), env, encoding: 'utf8', timeout: 20000 });
    assert.equal(res.status, 2);
    assert.match(res.stdout, /\[GATE:force-push\] Force push blocked\./, 'the full check ran, not the backstop');
    assert.equal(fs.existsSync(path.join(home, '.npm')), false, 'nothing was fetched from npm');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.doesNotMatch(page, /npx thumbgate doctor/, 'the page no longer sends people to doctor for a slow first check');
  // grok clones the whole repository and sets GROK_PLUGIN_ROOT to <clone>/plugins/cursor-marketplace
  // (xai-org/grok-build crates/codegen/xai-grok-agent/src/plugins/git_install.rs), so the hook finds bin/cli.js two levels up.
  assert.match(page, /grok copies the whole ThumbGate repository/);
  assert.doesNotMatch(read('plugins/cursor-marketplace/scripts/gate-check.sh'), /npx thumbgate doctor/);
});

test('/how-it-works and product facts separate Grok Build from Cursor without transferring proof across hosts', () => {
  const howItWorks = read('public/how-it-works.html');
  assert.doesNotMatch(howItWorks, /<td>Grok Build<\/td>\s*<td><code>thumbgate init --agent cursor<\/code>/);
  assert.doesNotMatch(howItWorks, /Grok Build[\s\S]{0,200}denied or warned, tested end to end/);
  assert.match(howItWorks, /<tr><td>Grok Build \(terminal plugin\)<\/td>[^\n]*Decision verified[^\n]*not run inside the <code>grok<\/code> binary/);
  assert.match(howItWorks, /<tr><td>Grok Build \(via Claude Code hooks\)<\/td>\s*<td><code>thumbgate init --agent claude-code<\/code>[^\n]*Grok Build 1\.0\.116[^\n]*learned-rule repeat after thumbs-down still ran/);
  assert.match(howItWorks, /<tr><td>Cursor<\/td>[^\n]*Decision verified[^\n]*Cursor itself was never run[^\n]*failClosed: true/);
  assert.match(howItWorks, /<tr><td>Pydantic AI Pax<\/td>[^\n]*Decision verified[^\n]*Pax itself was not run/);

  const facts = JSON.parse(read('config/product-facts.json'));
  const grok = facts.runtimes.find((r) => r.name.startsWith('Grok Build (Claude'));
  const cursor = facts.runtimes.find((r) => r.name === 'Cursor');
  assert.ok(grok && /thumbgate init --agent claude-code/.test(grok.how) && /learned repeat still ran even with THUMBGATE_THUMBS_DOWN_BLOCKS=1/.test(grok.level));
  assert.ok(cursor && /Decision verified only/.test(cursor.level) && /never run/.test(cursor.level) && /failClosed: true/.test(cursor.level));
});
