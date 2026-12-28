'use strict';
// scripts/docs-drift-check.js: docs and site copy must match the gate code, link thumbgate.ai and name
// current releases. Added 1 Dec 2026 after the homepage, /guide, README and llm-context kept describing
// the pre-1.59.0 posture on release day.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRules, hardBlockGates, scanText, checkRepo, toMarkdown, OLD_HOST } = require('../scripts/docs-drift-check');

const rules = buildRules('1.60.0');
const ids = (text) => scanText(text, 'fixture', rules).map((f) => f.rule);

test('reads the default hard-block list from the gate code', () => {
  const gates = hardBlockGates();
  assert.ok(gates.has('force-push'));
  assert.ok(gates.has('secret-exfiltration'));
  assert.ok(!gates.has('thumbs-down-hold'), 'thumbs-down holds warn by default since 1.59.0');
});

test('flags pre-1.59.0 thumbs-down claims', () => {
  assert.deepEqual(ids('One thumbs-down holds it; a second one makes it a hard deny.'), ['thumbs-down-blocks-claim']);
  assert.deepEqual(ids('A second 👎 from you on the same command blocks it, with or without strict mode.'), ['thumbs-down-blocks-claim']);
  assert.deepEqual(ids('it is then denied even after "go ahead".'), ['thumbs-down-blocks-claim']);
  assert.deepEqual(ids('A second thumbs-down makes it a learned rule that warns every time.'), []);
});

test('the thumbs-down rule switches off if the code makes holds block again', () => {
  const blocking = buildRules('1.60.0', new Set(['force-push', 'thumbs-down-hold']));
  assert.equal(blocking.some((r) => r.id === 'thumbs-down-blocks-claim'), false);
});

test('flags copy that says catastrophic commands only warn', () => {
  assert.deepEqual(ids('(destructive deletes, force-push, and supply-chain warn by default)'), ['catastrophic-warn-claim']);
  assert.deepEqual(ids('while downgrading everything else to a warning'), ['catastrophic-warn-claim']);
  assert.deepEqual(ids('force-push and git reset --hard are denied by default; supply-chain risks warn by default.'), []);
});

test('flags the retired host, removed features and stale release labels', () => {
  assert.deepEqual(ids(`curl https://${OLD_HOST}/health`), ['old-host']);
  assert.deepEqual(ids('Run the HALO trace optimizer nightly.'), ['removed-feature']);
  assert.deepEqual(ids('New in 1.43.1 · Claude Code'), ['stale-new-in-label']);
  assert.deepEqual(ids('New in 1.59.0'), []);
  assert.deepEqual(ids('Latest Marketplace version is `1.28.1`, behind npm.'), ['stale-latest-version']);
  assert.deepEqual(ids('Latest version is `1.60.0`.'), []);
});

test('repo docs and site copy have no drift', () => {
  const findings = checkRepo();
  assert.deepEqual(findings, [], toMarkdown({ findings, version: require('../package.json').version }));
});

test('a live crawl that cannot reach the site still produces a report', async () => {
  const { checkLive } = require('../scripts/docs-drift-check');
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('ECONNRESET'); };
  try {
    const result = await checkLive({ version: '1.60.0' });
    assert.ok(result.findings.some((f) => f.rule === 'sitemap'), 'unreachable sitemap is a finding');
    assert.ok(result.findings.some((f) => f.rule === 'listing-version'), 'unreachable listings are findings');
  } finally {
    global.fetch = realFetch;
  }
});

test('community marketplace: finds every entry that points at this repo', () => {
  const { communityEntries } = require('../scripts/docs-drift-check');
  const found = communityEntries({ plugins: [
    { name: 'other', source: { source: 'url', url: 'https://github.com/someone/else.git' } },
    { name: 'thumbgate', source: { source: 'url', url: 'https://github.com/IgorGanapolsky/ThumbGate.git', sha: 'abc' } },
    { name: 'codex-bridge', source: { source: 'url', url: 'https://x/y.git' }, homepage: 'https://github.com/IgorGanapolsky/ThumbGate/tree/main/plugins/claude-codex-bridge' },
  ] });
  assert.deepEqual(found.map((p) => p.name), ['thumbgate', 'codex-bridge']);
});

test('the frozen npm version is reported but never fails the listing comparison', async () => {
  const { checkLive } = require('../scripts/docs-drift-check');
  const realFetch = global.fetch;
  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
  global.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const { hostname, pathname } = parsed;
    if (hostname === 'registry.npmjs.org') return json({ version: '1.93.0' });
    if (pathname.endsWith('/health')) return json({ version: '1.60.0' });
    if (hostname === 'open-vsx.org') return json({ version: '1.60.0' });
    if (pathname.endsWith('/versions/latest')) return json({ server: { version: '1.93.0' } });
    if (hostname === 'marketplace.visualstudio.com') return json({ results: [{ extensions: [{ versions: [{ version: '1.59.0' }] }] }] });
    if (hostname === 'raw.githubusercontent.com' && pathname.includes('/claude-plugins-community/')) return json({ plugins: [{ name: 'thumbgate', source: { url: 'https://github.com/IgorGanapolsky/ThumbGate.git', sha: 'abcdef1' }, homepage: 'https://thumbgate.ai' }] });
    if (hostname === 'raw.githubusercontent.com' && pathname.startsWith('/IgorGanapolsky/')) return json({ version: '1.59.0' });
    throw new Error('offline');
  };
  try {
    const { findings } = await checkLive({ version: '1.60.0' });
    const stale = findings.filter((f) => f.rule === 'listing-version').map((f) => f.where).sort();
    assert.deepEqual(stale, ['claude-plugins-community:thumbgate', 'vsCodeMarketplace']);
  } finally {
    global.fetch = realFetch;
  }
});

test('a store that is ahead of the live site is not stale; one behind it is', () => {
  const { isBehind } = require('../scripts/docs-drift-check');
  assert.equal(isBehind('1.105.0', '1.104.1'), false);
  assert.equal(isBehind('1.104.1', '1.104.1'), false);
  assert.equal(isBehind('1.5.8', '1.104.1'), true);
});
