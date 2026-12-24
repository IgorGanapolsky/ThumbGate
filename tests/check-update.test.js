'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isNewer, getLocalVersion, checkUpdate, refreshHookRuntime, buildSkewNotice } = require('../scripts/check-update');

test('version comparison helper isNewer', () => {
  // Newer patch
  assert.equal(isNewer('1.27.6', '1.27.7'), true);
  // Newer minor
  assert.equal(isNewer('1.27.6', '1.28.0'), true);
  // Newer major
  assert.equal(isNewer('1.27.6', '2.0.0'), true);

  // Equal versions
  assert.equal(isNewer('1.27.6', '1.27.6'), false);
  // Equal versions with v prefix
  assert.equal(isNewer('v1.27.6', '1.27.6'), false);

  // Older patch
  assert.equal(isNewer('1.27.6', '1.27.5'), false);
  // Older minor
  assert.equal(isNewer('1.27.6', '1.26.9'), false);
  // Older major
  assert.equal(isNewer('1.27.6', '0.99.9'), false);

  // Prerelease versions (ignored suffix comparison for simplicity)
  assert.equal(isNewer('1.27.6-beta.1', '1.27.7'), true);
});

test('getLocalVersion returns current semver', () => {
  const version = getLocalVersion();
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
});

test('an explicit offline check reports unavailable without inventing an update', async (t) => {
  const channel = require('../scripts/channel-update');
  const latest = t.mock.method(channel, 'channelLatest', async () => null);
  const result = await checkUpdate({ force: true, verbose: false });
  assert.equal(latest.mock.callCount(), 1);
  assert.equal(result.updateAvailable, false);
  assert.equal(result.current, getLocalVersion());
  assert.match(result.error, /offline/i);
});

test('old hooks require explicit reinstallation, with no implicit updater', () => {
  const calls = [];
  const result = refreshHookRuntime({ install: () => calls.push('install'), spawnFn: () => calls.push('spawn') });
  assert.deepEqual(result, { refreshed: false, reason: 'explicit-reinstall' });
  assert.deepEqual(calls, []);
  assert.doesNotMatch(buildSkewNotice('1.0.0', '2.0.0'), /being updated in the background/);
});
