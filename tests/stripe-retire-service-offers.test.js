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

test('retires ThumbGate diagnostic, sprint, turnkey and workflow gate products', () => {
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/a' }, [item(49900, 'ThumbGate — Sprint Diagnostic')]).retire, true);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/b' }, [item(150000, 'ThumbGate Workflow Hardening Sprint')]).retire, true);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/c' }, [item(49900, 'Managed AI Agent Workflow Gate')]).retire, true);
});

test('never touches other projects or paid pilots in the shared account', () => {
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/e' }, [item(49900, 'AdPulse Ad Account Diagnostic')]).retire, false);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/f' }, [item(150000, 'ApplyOps Partner Paid Pilot')]).retire, false);
  assert.equal(classifyPaymentLink({ url: 'https://buy.stripe.com/g' }, [item(150000, 'ThumbGate x Stract Joint Governance Pilot (2 weeks)')]).retire, false);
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
    plink_diag: [item(49900, 'ThumbGate — Sprint Diagnostic', { productId: 'prod_diag' })],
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
  // Products are archived before links are deactivated, so a failed run can be rerun.
  assert.deepEqual(writes, [
    ['product', 'prod_diag', { active: false }],
    ['link', 'plink_diag', { active: false }],
  ]);
});

test('does not archive a product another kept link still uses, or another project\'s product', async () => {
  const writes = [];
  const links = [
    { id: 'plink_old', url: 'https://buy.stripe.com/dRmeVd9eA4r4aK5gWL3sJ0Y' },
    { id: 'plink_gate', url: 'https://buy.stripe.com/gate' },
    { id: 'plink_bundle', url: 'https://buy.stripe.com/bundle' },
  ];
  const lineItems = {
    plink_old: [item(49900, 'Mac YOLO — Agent Reliability Diagnostic', { productId: 'prod_macyolo' })],
    plink_gate: [item(49900, 'Managed AI Agent Workflow Gate', { productId: 'prod_gate' })],
    plink_bundle: [item(1900, 'ThumbGate Pro', { recurring: true, productId: 'prod_pro' }), item(49900, 'Managed AI Agent Workflow Gate', { productId: 'prod_gate' })],
  };
  const stripe = {
    paymentLinks: {
      list: async () => ({ data: links, has_more: false }),
      listLineItems: async (id) => ({ data: lineItems[id], has_more: false }),
      update: async (id, params) => writes.push(['link', id, params]),
    },
    products: { update: async (id, params) => writes.push(['product', id, params]) },
  };
  const plan = await planAndApply(stripe, { apply: true });
  assert.deepEqual(plan.retiredLinks.map((l) => l.id), ['plink_old', 'plink_gate']);
  assert.deepEqual(plan.archivedProducts, []);
  assert.deepEqual(writes.filter((w) => w[0] === 'product'), []);
});

test('a failed product write leaves the links active so a rerun finishes the job, and the plan is reported first', async () => {
  const state = { linkActive: true, productActive: true, failProduct: true };
  const planned = [];
  const stripe = {
    paymentLinks: {
      list: async () => ({ data: state.linkActive ? [{ id: 'plink_diag', url: 'https://buy.stripe.com/diag' }] : [], has_more: false }),
      listLineItems: async () => ({ data: [{ price: { id: 'p', unit_amount: 49900, recurring: null, product: { id: 'prod_diag', name: 'ThumbGate — Sprint Diagnostic', active: state.productActive } } }], has_more: false }),
      update: async () => { state.linkActive = false; },
    },
    products: {
      update: async () => {
        if (state.failProduct) throw new Error('stripe 500');
        state.productActive = false;
      },
    },
  };
  await assert.rejects(planAndApply(stripe, { apply: true, onPlan: (p) => planned.push(p) }), /stripe 500/);
  assert.equal(planned.length, 1);
  assert.equal(planned[0].retiredLinks[0].id, 'plink_diag');
  assert.equal(state.linkActive, true);

  state.failProduct = false;
  const plan = await planAndApply(stripe, { apply: true });
  assert.deepEqual(plan.archivedProducts.map((p) => p.id), ['prod_diag']);
  assert.equal(state.productActive, false);
  assert.equal(state.linkActive, false);
});
