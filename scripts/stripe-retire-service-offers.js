#!/usr/bin/env node
/**
 * stripe-retire-service-offers.js — turn off the Stripe checkouts for the
 * retired one-time service offers ($499 diagnostic / Workflow Gate, $1,500
 * Setup Sprint, turnkey setup) and archive their products.
 *
 * Igor retired these offers on 2026-11-25 and the site answers 410 for their
 * routes, but the Stripe Payment Links themselves stayed live. One of them
 * (buy.stripe.com/dRmeVd9eA4r4aK5gWL3sJ0Y) still promised "One configured
 * repo-committed workflow gate + CI regression test" at submit while its
 * confirmation message said the purchase was a review only.
 *
 * Scope. Only active Payment Links whose items are ONE-TIME prices and look
 * like a retired service offer (by amount or by product name/description) are
 * touched. Recurring prices (Pro $19/mo, $149/yr) are never touched.
 *
 * Reversible. Deactivating a Payment Link and archiving a Product can both be
 * undone in Stripe (set active=true again). The script prints every id it
 * changed so the change can be undone exactly.
 *
 * Run (dry-run is the default; nothing is written without --apply):
 *   STRIPE_SECRET_KEY=sk_live_... node scripts/stripe-retire-service-offers.js
 *   STRIPE_SECRET_KEY=sk_live_... node scripts/stripe-retire-service-offers.js --apply
 */

'use strict';

// Payment Links known to sell a retired offer, retired whatever their amount.
const ALWAYS_RETIRE_URL_SLUGS = new Set([
  'dRmeVd9eA4r4aK5gWL3sJ0Y', // "configured workflow gate" submit text vs review-only confirmation
  'fZueVd9eA4r42dz7mb3sI2W', // operator diagnostic ($499)
  '9B69ATbmI4r4aK5eOD3sI3k', // sprint diagnostic ($499)
  '3cI7sLgH25v8dWh5e33sI0o', // Sprint Diagnostic ($499, 2026-05 audit)
  '8x25kDcqMaPs9G15e33sI0p', // Setup Sprint ($1,500, 2026-05 audit)
  '14A8wP62o0aOcSd35V3sJ0Q', // operator turnkey setup
]);

// One-time amounts (cents) that only ever belonged to the retired service offers.
const RETIRED_ONE_TIME_AMOUNTS = new Set([49900, 150000, 250000, 399700]);

const RETIRED_NAME_PATTERN = /\b(diagnostic|workflow gate|setup sprint|hardening sprint|sprint|turnkey|managed gate|done[- ]for[- ]you)\b/i;

function slugFromUrl(url) {
  const match = /buy\.stripe\.com\/(?:test_)?([A-Za-z0-9]+)/.exec(String(url || ''));
  return match ? match[1] : '';
}

function describeItem(item) {
  const price = item && item.price ? item.price : {};
  const product = price.product && typeof price.product === 'object' ? price.product : {};
  return {
    priceId: price.id || null,
    productId: typeof price.product === 'string' ? price.product : product.id || null,
    productName: product.name || item.description || '',
    productDescription: product.description || '',
    productActive: product.active !== false,
    unitAmount: typeof price.unit_amount === 'number' ? price.unit_amount : null,
    recurring: Boolean(price.recurring),
  };
}

/**
 * Decide whether a Payment Link sells a retired offer.
 * Returns { retire: boolean, reason: string }.
 */
function classifyPaymentLink(link, items) {
  const slug = slugFromUrl(link.url);
  const described = items.map(describeItem);
  if (described.some((item) => item.recurring)) {
    return { retire: false, reason: 'has a recurring price (subscription); never touched' };
  }
  if (ALWAYS_RETIRE_URL_SLUGS.has(slug)) {
    return { retire: true, reason: 'known retired service checkout' };
  }
  const submitText = (link.custom_text && link.custom_text.submit && link.custom_text.submit.message) || '';
  for (const item of described) {
    if (item.unitAmount !== null && RETIRED_ONE_TIME_AMOUNTS.has(item.unitAmount)) {
      return { retire: true, reason: `one-time ${item.unitAmount / 100} USD service price` };
    }
    if (RETIRED_NAME_PATTERN.test(`${item.productName} ${item.productDescription}`)) {
      return { retire: true, reason: `product "${item.productName}" names a retired service offer` };
    }
  }
  if (/configured .*workflow gate/i.test(submitText)) {
    return { retire: true, reason: 'checkout text promises a configured workflow gate' };
  }
  return { retire: false, reason: 'not a retired service offer' };
}

async function listAll(listFn, params) {
  const out = [];
  let startingAfter;
  for (;;) {
    const page = await listFn({ ...params, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    out.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
    startingAfter = page.data[page.data.length - 1].id;
  }
  return out;
}

async function planAndApply(stripe, { apply = false } = {}) {
  const links = await listAll((p) => stripe.paymentLinks.list(p), { active: true });
  const plan = { checkedLinks: links.length, retiredLinks: [], archivedProducts: [], kept: 0, applied: apply };
  const productsToArchive = new Map();

  for (const link of links) {
    const items = await listAll(
      (p) => stripe.paymentLinks.listLineItems(link.id, { ...p, expand: ['data.price.product'] }),
      {},
    );
    const verdict = classifyPaymentLink(link, items);
    if (!verdict.retire) {
      plan.kept += 1;
      continue;
    }
    const described = items.map(describeItem);
    plan.retiredLinks.push({
      id: link.id,
      url: link.url,
      reason: verdict.reason,
      items: described.map(({ productId, productName, unitAmount }) => ({ productId, productName, unitAmount })),
    });
    for (const item of described) {
      if (item.productId && item.productActive && !item.recurring) {
        productsToArchive.set(item.productId, item.productName);
      }
    }
    if (apply) await stripe.paymentLinks.update(link.id, { active: false });
  }

  for (const [productId, name] of productsToArchive) {
    plan.archivedProducts.push({ id: productId, name });
    if (apply) await stripe.products.update(productId, { active: false });
  }
  return plan;
}

async function main(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error('STRIPE_SECRET_KEY is not set.');
    process.exitCode = 2;
    return;
  }
  const stripe = require('stripe')(key);
  const plan = await planAndApply(stripe, { apply });
  console.log(JSON.stringify(plan, null, 2));
  console.log(`${apply ? 'Deactivated' : 'Would deactivate'} ${plan.retiredLinks.length} payment link(s) and ${apply ? 'archived' : 'would archive'} ${plan.archivedProducts.length} product(s); kept ${plan.kept}.`);
  if (apply) console.log('Undo: set active=true on the ids above (Stripe dashboard or API).');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { classifyPaymentLink, planAndApply, slugFromUrl, ALWAYS_RETIRE_URL_SLUGS };
