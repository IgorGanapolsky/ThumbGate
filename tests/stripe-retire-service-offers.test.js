'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyPaymentLink, planAndApply } = require('../scripts/stripe-retire-service-offers');

function item(unitAmount, name, { recurring = false, productId = 'prod_x', description = '' } = {}) {
  return {
    price: {
      id: `price_${productId}`,
      unit_amount: unitAmount,
      recurring: recurring ? { interval: 'month' } : null,
      product: { id: productId, name, description, active: true },
    },
  };
}

test('never retires a subscription link (Pro)', () => {
  const verdict = classifyPaymentLink({ url: 'https://buy.stripe.com/8x2dR91M84r4cSd9uj3sI3f' }, [item(1900, 'ThumbGate Pro', { recurring: true })]);
  assert.equal(verdict.retire, false);
});

test('retires the link that promised a configured workflow gate', () => {
  const verdict = classifyPaymentLink({ url: 'https://buy.stripe.com/dRmeVd9eA4r4aK5gWL3sJ0Y' }, [item(9900, 'Agent Reliability Review')]);
  assert.equal(verdict.retire, true);
});

test('retires one-time $499 and $1,500 service prices and diagnostic products', () => {
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/a' }, [item(49900, 'Anything')]).retire, true);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/b' }, [item(150000, 'Anything')]).retire, true);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/c' }, [item(9900, 'Workflow Diagnostic')]).retire, true);
});

test('keeps an unrelated one-time digital kit', () => {
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/d' }, [item(9700, 'OpenClaw Agent Governance Kit')]).retire, false);
});

test('dry-run writes nothing; apply deactivates links and archives their products', async () => {
  const writes = [];
  const links = [
    { id: 'plink_pro', url: 'https://buy.stripe.com/pro' },
    { id: 'plink_diag', url: 'https://buy.stripe.com/diag' },
  ];
  const lineItems = {
    plink_pro: [item(1900, 'ThumbGate Pro', { recurring: true, productId: 'prod_pro' })],
    plink_diag: [item(49900, 'Sprint Diagnostic', { productId: 'prod_diag' })],
  };
  const stripe = {
    paymentLinks: {
      list: async () => ({ data: links, has_more: false }),
      listLineItems: async (id) => ({ data: lineItems[id], has_more: false }),
      update: async (id, params) => writes.push(['link', id, params]),
    },
    products: { update: async (id, params) => writes.push(['product', id, params]) },
  };

  const dry = await planAndApply(stripe, { apply: false });
  assert.deepEqual(dry.retiredLinks.map((l) => l.id), ['plink_diag']);
  assert.deepEqual(dry.archivedProducts.map((p) => p.id), ['prod_diag']);
  assert.equal(writes.length, 0);

  await planAndApply(stripe, { apply: true });
  assert.deepEqual(writes, [
    ['link', 'plink_diag', { active: false }],
    ['product', 'prod_diag', { active: false }],
  ]);
});
