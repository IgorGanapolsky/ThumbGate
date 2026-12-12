'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeActivationFunnel } = require('../scripts/activation-tracker');

const at = '2026-12-12T12:00:00Z';
const ping = (installId, eventType, extra = {}) => ({ installId, eventType, clientType: 'cli', visitorType: 'real_user', pkgVersion: '1.100.1', receivedAt: at, ...extra });

test('the activation funnel counts installs whose due line was skipped, by reason, apart from shown ones', () => {
  const f = summarizeActivationFunnel([
    ping('a', 'first_block'), ping('a', 'first_block_upsell_skipped', { reasonCode: 'state-unwritable' }),
    ping('b', 'first_block'), ping('b', 'first_block_upsell_skipped', { reasonCode: 'state-unwritable' }),
    ping('c', 'first_block'), ping('c', 'first_block_upsell_shown'),
    ping('d', 'first_block'), ping('d', 'first_block_upsell_skipped', { reasonCode: 'locked' }), ping('d', 'first_block_upsell_shown'),
    ping('e', 'first_block_upsell_skipped', { reasonCode: '<script>' }),
    ping('f', 'first_block_upsell_skipped', { reasonCode: 'state-unwritable', visitorType: 'owner' }),
  ]);
  assert.equal(f.activatedInstalls, 4);
  assert.equal(f.upsellShownInstalls, 2);
  // d was shown later, so it is not a skipped install; e and f: odd reason is "other", owner is excluded.
  assert.equal(f.upsellSkippedInstalls, 3);
  assert.deepEqual(f.upsellSkippedByReason, { 'state-unwritable': 2, locked: 1, other: 1 });
});

test('no skip pings: zero and an empty reason map', () => {
  const f = summarizeActivationFunnel([ping('a', 'first_block')]);
  assert.equal(f.upsellSkippedInstalls, 0);
  assert.deepEqual(f.upsellSkippedByReason, {});
});
