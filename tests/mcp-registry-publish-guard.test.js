'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSemver,
  compareSemver,
  normalizeManifest,
  manifestsMatch,
  parseJsonOrSse,
  evaluateReady,
  verifyReadback,
} = require('../scripts/mcp-registry-publish-guard');

const BASE_SERVER = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name: 'io.github.IgorGanapolsky/thumbgate',
  description: 'Hosted ThumbGate MCP connector for feedback capture and lesson recall. Advisory; no local hooks.',
  title: 'ThumbGate',
  websiteUrl: 'https://thumbgate.ai',
  repository: { source: 'github', url: 'https://github.com/IgorGanapolsky/ThumbGate' },
  version: '1.107.2',
  remotes: [{ type: 'streamable-http', url: 'https://thumbgate.ai/mcp' }],
};

test('SemVer 2.0.0 comparator orders prereleases and multi-digit versions accurately and rejects malformed strings', () => {
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('1.10.0', '1.10.0-rc.1'), 1);
  assert.equal(compareSemver('1.107.2', '1.107.2-beta.1'), 1);
  assert.equal(compareSemver('1.107.2-alpha.2', '1.107.2-alpha.10'), -1);
  assert.equal(compareSemver('1.107.2+build.1', '1.107.2'), 0);
  assert.equal(parseSemver('v1.93.0'), null);
  assert.equal(parseSemver('1.010.0'), null);
  assert.throws(() => compareSemver('1.108.0', 'v1.93.0'));
});

test('normalizeManifest and manifestsMatch compare all publisher-controlled fields while ignoring _meta and $schema', () => {
  const listed = {
    ...BASE_SERVER,
    remotes: [{ url: 'https://thumbgate.ai/mcp', type: 'streamable-http', headers: [] }],
    _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
  };
  assert.equal(manifestsMatch(listed, BASE_SERVER), true);
  assert.equal(manifestsMatch({ ...listed, websiteUrl: 'https://other.example' }, BASE_SERVER), false);
  assert.equal(manifestsMatch({ ...listed, title: 'Other' }, BASE_SERVER), false);
  assert.equal(manifestsMatch({ ...listed, remotes: [{ type: 'streamable-http', url: 'https://thumbgate.ai/mcp', headers: [{ name: 'X-Key' }] }] }, BASE_SERVER), false);
  assert.equal(normalizeManifest(listed).packages.length, 0);
  assert.deepEqual(normalizeManifest({ ...BASE_SERVER, remotes: [null] }).remotes, [null]);
});

test('parseJsonOrSse handles plain JSON and multi-event text/event-stream responses cleanly', () => {
  assert.deepEqual(parseJsonOrSse('{"ok":true,"note":"data: literal"}', 'application/json'), { ok: true, note: 'data: literal' });
  assert.deepEqual(parseJsonOrSse(': keepalive\n\ndata: {"result":{"serverInfo":{"name":"thumbgate"}}}\n\n', 'text/event-stream; charset=utf-8'), { result: { serverInfo: { name: 'thumbgate' } } });
  const multiSse = ': ping\n\ndata: not-json\n\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"data":"hi"}}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"thumbgate","version":"1.107.2"}}}\n\n';
  assert.equal(parseJsonOrSse(multiSse, 'text/event-stream').result.serverInfo.version, '1.107.2');
});

test('evaluateReady enforces release, hosted buildSha binding, exact-version active/manifest checks, and strict SemVer', () => {
  const baseInput = {
    server: BASE_SERVER,
    pkg: { version: '1.107.2' },
    release: { tagName: 'v1.107.2', isDraft: false, isPrerelease: false },
    health: { version: '1.107.2', buildSha: 'abc1234567890' },
    init: { result: { serverInfo: { name: 'thumbgate', version: '1.107.2' } } },
    headSha: 'abc1234567890abcdef',
    exactRes: { status: 404, body: null },
    latestRes: { status: 200, body: { server: { ...BASE_SERVER, version: '1.93.0' } } },
  };
  const ready = evaluateReady(baseInput);
  assert.equal(ready.ok, true);
  assert.equal(ready.skip, false);

  // Prerelease at latest must NOT block stable 1.107.2
  const vsPre = evaluateReady({ ...baseInput, latestRes: { status: 200, body: { server: { ...BASE_SERVER, version: '1.107.2-rc.1' } } } });
  assert.equal(vsPre.ok, true);
  assert.equal(vsPre.skip, false);

  // Exact version already listed, active, matching -> skip
  const skipSame = evaluateReady({ ...baseInput, exactRes: { status: 200, body: { server: BASE_SERVER, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } } } });
  assert.equal(skipSame.ok, true); assert.equal(skipSame.skip, true);

  // Exact version exists but missing _meta/status, deprecated, or different manifest -> fail closed
  assert.equal(evaluateReady({ ...baseInput, exactRes: { status: 200, body: { server: BASE_SERVER } } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, exactRes: { status: 200, body: { server: BASE_SERVER, _meta: { 'io.modelcontextprotocol.registry/official': {} } } } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, exactRes: { status: 200, body: { server: BASE_SERVER, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } } } } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, exactRes: { status: 200, body: { server: { ...BASE_SERVER, title: 'Drifted' }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } } } }).ok, false);

  // Leading-zero version and wrong server name -> fail closed cleanly without throwing
  assert.equal(evaluateReady({ ...baseInput, server: { ...BASE_SERVER, version: '1.010.0' }, pkg: { version: '1.010.0' } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, server: { ...BASE_SERVER, version: '01.2.3' }, pkg: { version: '01.2.3' } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, server: { ...BASE_SERVER, name: 'io.github.other/thumbgate' } }).ok, false);

  // Non-hex buildSha (symbolic refs / git flags) must fail closed before calling git callbacks
  for (const badSha of ['HEAD', 'main', '--all', 'short']) {
    let gitCalled = false;
    const bad = evaluateReady({ ...baseInput, health: { version: '1.107.2', buildSha: badSha }, isAncestorOfHead: () => { gitCalled = true; return true; }, serverJsonMatchesCommit: () => { gitCalled = true; return true; } });
    assert.equal(bad.ok, false, `must reject buildSha=${badSha}`); assert.equal(gitCalled, false, `must not invoke git for buildSha=${badSha}`);
  }

  // Valid ancestor hex SHA: allowed only when server.json unchanged since deployed commit
  const ancestorOk = evaluateReady({ ...baseInput, health: { version: '1.107.2', buildSha: 'deadbeef1234' }, isAncestorOfHead: () => true, serverJsonMatchesCommit: () => true });
  assert.equal(ancestorOk.ok, true); assert.equal(ancestorOk.skip, false);
  assert.equal(evaluateReady({ ...baseInput, health: { version: '1.107.2', buildSha: 'deadbeef1234' }, isAncestorOfHead: () => true, serverJsonMatchesCommit: () => false }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, health: { version: '1.107.2', buildSha: 'deadbeef1234' } }).ok, false);

  // Release, initialize identity, non-200/404 exact status, and latest SemVer edge cases
  assert.equal(evaluateReady({ ...baseInput, release: { tagName: 'v1.107.2', isDraft: true, isPrerelease: false } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, init: { result: { serverInfo: { name: 'other', version: '1.107.2' } } } }).ok, false);
  assert.equal(evaluateReady({ ...baseInput, exactRes: { status: 503, body: null } }).ok, false);
  const olderThanLatest = evaluateReady({ ...baseInput, latestRes: { status: 200, body: { server: { ...BASE_SERVER, version: '1.108.0' } } } });
  assert.equal(olderThanLatest.ok, true); assert.equal(olderThanLatest.skip, true);
  assert.equal(evaluateReady({ ...baseInput, latestRes: { status: 200, body: { server: { ...BASE_SERVER, version: '1.107.2' } } } }).ok, false);
});

test('verifyReadback requires matching manifest, active status, and isLatest=true on both exact and latest endpoints', () => {
  const rec = {
    server: BASE_SERVER,
    _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
  };
  assert.equal(verifyReadback({ server: BASE_SERVER, exactBody: rec, latestBody: rec }).ok, true);
  assert.equal(verifyReadback({ server: BASE_SERVER, exactBody: { ...rec, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: false } } }, latestBody: rec }).ok, false);
  assert.equal(verifyReadback({ server: BASE_SERVER, exactBody: rec, latestBody: { ...rec, server: { ...BASE_SERVER, websiteUrl: 'https://wrong.example' } } }).ok, false);
});
