'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const oauth = require('../scripts/mcp-oauth');

const newStore = () => oauth.createStore({ persistPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-renew-')), 'oauth.json') });
const issue = (store) => oauth.issueTokenPair(store, { accountEmail: 'renew@example.test', scope: 'mcp', clientId: 'c1', aud: '' });

test('a renewal whose reply was lost can be retried once more inside the grace window', () => {
  const store = newStore();
  const first = issue(store);
  const a = oauth.refreshAccessToken(store, { refreshToken: first.refresh_token, clientId: 'c1' });
  assert.ok(a.access_token, 'first renewal works');
  const retry = oauth.refreshAccessToken(store, { refreshToken: first.refresh_token, clientId: 'c1' });
  assert.ok(retry.access_token, 'the retry after a lost reply works');
  assert.equal(oauth.resolveAccessToken(store, retry.access_token).accountEmail, 'renew@example.test');
});

test('an old refresh token is refused once the grace window has passed', (t) => {
  const store = newStore();
  const first = issue(store);
  oauth.refreshAccessToken(store, { refreshToken: first.refresh_token, clientId: 'c1' });
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + oauth.REFRESH_REUSE_GRACE_MS + 1000;
  const late = oauth.refreshAccessToken(store, { refreshToken: first.refresh_token, clientId: 'c1' });
  assert.equal(late.error, 'invalid_grant');
  assert.equal(oauth.storeStatus(store).refusedRenewals, 1);
});

test('a start that cannot keep saved sign-ins reports how many it lost', () => {
  const store = newStore();
  issue(store);
  issue(store);
  const rows = JSON.parse(fs.readFileSync(store.persistPath, 'utf8'));
  rows.refreshTokens = rows.refreshTokens.map((row) => ({ ...row, accountEmail: '', boundKeyRef: 'gone' }));
  fs.writeFileSync(store.persistPath, JSON.stringify(rows));
  const warn = console.warn;
  const lines = [];
  console.warn = (line) => lines.push(line);
  try {
    const restarted = oauth.createStore({ persistPath: store.persistPath, knownKeys: [] });
    assert.equal(oauth.storeStatus(restarted).droppedOnLoad, 2);
  } finally { console.warn = warn; }
  assert.match(lines.join('\n'), /lost 2 of 2 saved sign-ins/);
});
