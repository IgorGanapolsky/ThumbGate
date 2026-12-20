'use strict';

// Purchased seats and cancellation on the revenue-ledger path (no key-store record for the buyer).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-seats-'));
process.env._TEST_REVENUE_LEDGER_PATH = path.join(tmp, 'revenue.jsonl');
process.env._TEST_API_KEYS_PATH = path.join(tmp, 'keys.json');
process.env._TEST_FUNNEL_LEDGER_PATH = path.join(tmp, 'funnel.jsonl');

const billing = require('../scripts/billing');
const { __test__ } = require('../src/api/server');

const buyer = { customerId: 'cus_seats_buyer', subjectType: 'customer' };
const buy = (sub, seats) => billing.appendRevenueEvent({
  provider: 'stripe', event: 'stripe_checkout_completed', customerId: buyer.customerId, orderId: `cs_${sub}`,
  metadata: { planId: 'team', subscriptionId: sub, seatCount: seats },
});

test('the ledger records the purchased seats and subscription; seats and entitlement follow it and end on cancellation', () => {
  assert.equal(__test__.teamSeatsFor(buyer), 5, 'no purchase: default');
  assert.equal(__test__.teamPlanAllows(buyer), false);
  buy('sub_a', 2);
  assert.equal(__test__.teamSeatsFor(buyer), 2, 'existing paid seats keep their original count');
  buy('sub_a', 12);
  assert.equal(__test__.teamSeatsFor(buyer), 12);
  assert.equal(__test__.teamPlanAllows(buyer), true);
  buy('sub_b', 30);
  assert.equal(__test__.teamSeatsFor(buyer), 30, 'newest purchase wins');
  fs.writeFileSync(process.env._TEST_API_KEYS_PATH, JSON.stringify({ keys: {}, canceledSubscriptions: { sub_a: { customerId: buyer.customerId }, sub_b: { customerId: buyer.customerId } }, customerRevocations: {} }));
  assert.equal(__test__.teamSeatsFor(buyer), 5, 'cancelled purchases no longer count');
  assert.equal(__test__.teamPlanAllows(buyer), false, 'a cancelled Team subscription ends entitlement');
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
