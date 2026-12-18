'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const billing = require('../scripts/billing.js');

describe('AGENT-3899 — scripts/billing.js fail-closed checkout amount guard', () => {
  for (const [label, invalidAmount] of [
    ['zero (0)', 0],
    ['NaN', Number.NaN],
    ['negative (-1900)', -1900],
    ['non-finite (Infinity)', Number.POSITIVE_INFINITY],
  ]) {
    it(`rejects ${label} with INVALID_CHECKOUT_AMOUNT before Stripe is called`, () => {
      let stripeCalled = false;
      assert.throws(
        () => {
          const priceData = billing._buildSubscriptionPriceData(
            { planId: 'pro', billingCycle: 'monthly', unitAmountCents: invalidAmount },
            'https://thumbgate.ai',
          );
          if (priceData) stripeCalled = true;
        },
        (err) => {
          assert.equal(err.code, 'INVALID_CHECKOUT_AMOUNT');
          assert.equal(err.statusCode, 400);
          assert.deepEqual(err.payload, {
            error: {
              code: 'INVALID_CHECKOUT_AMOUNT',
              message: 'Checkout amount must be a finite positive amount.',
            },
          });
          return true;
        },
      );
      assert.equal(stripeCalled, false);
    });
  }

  it('allows valid positive amount 1900', () => {
    const priceData = billing._buildSubscriptionPriceData(
      { planId: 'pro', billingCycle: 'monthly', unitAmountCents: 1900 },
      'https://thumbgate.ai',
    );
    assert.equal(priceData.unit_amount, 1900);
    assert.equal(priceData.currency, 'usd');
    assert.equal(priceData.recurring.interval, 'month');
  });
});
