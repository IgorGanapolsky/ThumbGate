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
 * Scope. Only active Payment Links whose items are ONE-TIME prices and whose
 * product names a retired ThumbGate service offer (or a known retired slug) are
 * touched. Other projects in the same Stripe account are never touched. Recurring prices (Pro $19/mo, $149/yr) are never touched.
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

// The Stripe account is shared with other projects (AdPulse, ApplyOps, Mac YOLO
// and more), so amount alone is not enough: a product must name ThumbGate's
// retired service offer. Paid pilots are left alone on purpose.
const RETIRED_NAME_PATTERNS = [
  /thumbgate\b.*\b(diagnostic|setup sprint|hardening sprint|turnkey)\b/i,
  /\bworkflow gate\b/i,
  /\bagent hardening sprint\b/i,
];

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
    if (RETIRED_NAME_PATTERNS.some((re) => re.test(item.productName))) {
      return { retire: true, reason: `product "${item.productName}" is a retired ThumbGate service offer` };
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

async function buildPlan(stripe) {
  const links = await listAll((p) => stripe.paymentLinks.list(p), { active: true });
  const plan = { checkedLinks: links.length, retiredLinks: [], archivedProducts: [], kept: 0 };
  const productsToArchive = new Map();
  const keptProductIds = new Set();

  for (const link of links) {
    const items = await listAll(
      (p) => stripe.paymentLinks.listLineItems(link.id, { ...p, expand: ['data.price.product'] }),
      {},
    );
    const described = items.map(describeItem);
    const verdict = classifyPaymentLink(link, items);
    if (!verdict.retire) {
      plan.kept += 1;
      for (const item of described) if (item.productId) keptProductIds.add(item.productId);
      continue;
    }
    plan.retiredLinks.push({
      id: link.id,
      url: link.url,
      reason: verdict.reason,
      items: described.map(({ productId, productName, unitAmount }) => ({ productId, productName, unitAmount })),
    });
    for (const item of described) {
      // Archive only ThumbGate's own retired products (never another project's,
      // e.g. the Mac YOLO product behind dRmeVd9e...), and only once no kept link uses them.
      if (item.productId && item.productActive && !item.recurring
        && RETIRED_NAME_PATTERNS.some((re) => re.test(item.productName))) {
        productsToArchive.set(item.productId, item.productName);
      }
    }
  }
  for (const [productId, name] of productsToArchive) {
    if (!keptProductIds.has(productId)) plan.archivedProducts.push({ id: productId, name });
  }
  return plan;
}

/**
 * Two phases so a failed run can always be finished by running it again:
 * the whole plan is built (and reported through onPlan) before any write, then
 * products are archived BEFORE their links are deactivated. Discovery reads
 * active links only, so if a product write fails the links are still active and
 * a rerun finds them again.
 */
async function planAndApply(stripe, { apply = false, onPlan = () => {} } = {}) {
  const plan = await buildPlan(stripe);
  plan.applied = apply;
  onPlan(plan);
  if (!apply) return plan;
  for (const product of plan.archivedProducts) {
    await stripe.products.update(product.id, { active: false });
  }
  for (const link of plan.retiredLinks) {
    await stripe.paymentLinks.update(link.id, { active: false });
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
  const plan = await planAndApply(stripe, {
    apply,
    onPlan: (planned) => console.log(JSON.stringify(planned, null, 2)),
  });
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
