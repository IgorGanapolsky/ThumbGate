const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const proPagePath = path.join(__dirname, '..', 'public', 'pro.html');
const buyerIntentScriptPath = path.join(__dirname, '..', 'public', 'js', 'buyer-intent.js');

function readProPage() {
  return fs.readFileSync(proPagePath, 'utf8');
}

function readBuyerIntentScript() {
  return fs.readFileSync(buyerIntentScriptPath, 'utf8');
}

test('pro landing page positions ThumbGate Pro as the paid operator lane', () => {
  const proPage = readProPage();

  assert.match(proPage, /ThumbGate Pro/i);
  assert.match(proPage, /paid lane for individual operators/i);
  assert.match(proPage, /Every learned rule/i);
  assert.match(proPage, /Recall and lesson search/i);
  assert.match(proPage, /DPO export/i);
  assert.match(proPage, /stay on Free/i);
  // Honesty pass (24 Nov 2026): nothing on the page that the code or a process does not back.
  assert.doesNotMatch(proPage, /Founder support|Model Hardening Advisor|auto-connect|review-ready|No cloud account required|Email me the demo/i);
  assert.match(proPage, /The local dashboard and the default gates are free on both plans/);
});

test('pro landing page uses checkout routes for monthly and annual conversions', () => {
  const proPage = readProPage();

  assert.match(proPage, /Start Pro Now/i);
  assert.match(proPage, /\/checkout\/pro\?/);
  assert.match(proPage, /pro_page_primary/);
  assert.match(proPage, /pro_page_nav/);
  assert.match(proPage, /pricing_pro/);
  assert.match(proPage, /billing_cycle=annual/);
  assert.match(proPage, /\$19\/mo/);
  assert.match(proPage, /\$149\/yr/);
  assert.doesNotMatch(proPage, /Pay \$19 quick read/i);
  assert.doesNotMatch(proPage, /pro_page_hero_quick_read_checkout/);
  assert.doesNotMatch(proPage, /pro_page_nav_quick_read_checkout/);
});

test('pro landing page keeps the pricing section focused on the $19 Pro checkout', () => {
  const proPage = readProPage();
  const pricingSection = proPage.slice(proPage.indexOf('<section class="section" id="pricing">'), proPage.indexOf('<section class="section" id="faq">'));

  assert.match(pricingSection, /<h3>ThumbGate Pro<\/h3>/);
  assert.match(pricingSection, /Start Pro Now/);
  assert.match(pricingSection, /billed today/i);
  assert.match(pricingSection, /Restart|Start|Choose annual/);
  assert.match(pricingSection, /Request a team pilot/);
  assert.doesNotMatch(pricingSection, /<h3>ThumbGate Team/);
});

test('pro landing page does not leak trial copy into the buyer path', () => {
  const proPage = readProPage();

  assert.match(proPage, /Start Pro Now/);
  assert.doesNotMatch(proPage, /Free Trial|free trial|7-day trial|7-Day Free Trial|no charge today/i);
});

test('pro landing page links to proof assets and live demo surfaces', () => {
  const proPage = readProPage();

  assert.match(proPage, /__VERIFICATION_URL__/);
  assert.match(proPage, /__COMPATIBILITY_REPORT_URL__/);
  assert.match(proPage, /__AUTOMATION_REPORT_URL__/);
  assert.match(proPage, /\/dashboard/);
  assert.match(proPage, /Hosted dashboard/i);
  // the hosted /dashboard redirects signed-out visitors to /signin, so it is not sold as a demo
  assert.doesNotMatch(proPage, /dashboard demo/i);
});

test('pro landing page keeps JSON-LD and FAQ structure for SEO and GEO', () => {
  const proPage = readProPage();

  assert.match(proPage, /"@type": "SoftwareApplication"/);
  assert.match(proPage, /"@type": "FAQPage"/);
  assert.match(proPage, /How is Pro different from the free install\?/);
  assert.match(proPage, /Does Pro require a cloud account\?/);
  assert.match(proPage, /What happens after checkout\?/);
  assert.match(proPage, /When should I choose Enterprise instead of Pro\?/);
});

test('pro landing page tracks paid CTAs without unsupported claims', () => {
  const proPage = readProPage();

  assert.match(proPage, /trackClick\('.btn-pro-checkout', 'pro_checkout_start'/);
  assert.match(proPage, /trackClick\('.btn-demo', 'pro_demo_click'/);
  assert.match(proPage, /trackClick\('.proof-links a', 'pro_proof_click'/);
  assert.doesNotMatch(proPage, /official Anthropic partner/i);
  assert.doesNotMatch(proPage, /no credit card/i);
});

test('pro landing page keeps services out of the Pro buyer path', () => {
  const proPage = readProPage();

  assert.match(proPage, /Enterprise diagnostics and custom services are handled through intake, not this buyer path/);
  assert.match(proPage, /Request a team pilot/);
  assert.doesNotMatch(proPage, /data-pro-paid-recovery/);
  assert.doesNotMatch(proPage, /data-first-rule-link/);
  assert.doesNotMatch(proPage, /data-quick-read-link/);
  assert.doesNotMatch(proPage, /data-sprint-diagnostic-link/);
  assert.doesNotMatch(proPage, /data-workflow-sprint-link/);
  assert.doesNotMatch(proPage, /href="__SPRINT_DIAGNOSTIC_CHECKOUT_URL__"/);
  assert.doesNotMatch(proPage, /href="__WORKFLOW_SPRINT_CHECKOUT_URL__"/);
  assert.doesNotMatch(proPage, /Pay \$1 first rule/);
  assert.doesNotMatch(proPage, /Pay \$19 quick read/);
  assert.doesNotMatch(proPage, /Pay \$__SPRINT_DIAGNOSTIC_PRICE_DOLLARS__ diagnostic/);
  assert.doesNotMatch(proPage, /Pay \$__WORKFLOW_SPRINT_PRICE_DOLLARS__ sprint/);
  assert.doesNotMatch(proPage, /https:\/\/buy\.stripe\.com\/fZu28rfCY6zcbO99uj3sI2G/);
  assert.doesNotMatch(proPage, /https:\/\/buy\.stripe\.com\/5kQ7sL76s1eSaK55e33sI2H/);
  assert.doesNotMatch(proPage, /first_failure_rule_checkout_started/);
  assert.doesNotMatch(proPage, /quick_read_checkout_started/);
  assert.doesNotMatch(proPage, /workflow_sprint_diagnostic_checkout_started/);
  assert.doesNotMatch(proPage, /workflow_sprint_checkout_started/);
  assert.doesNotMatch(proPage, /initializeProPaidRecovery/);
});

test('pro landing page captures buyer email and reuses it for checkout', () => {
  const proPage = readProPage();
  const buyerIntentScript = readBuyerIntentScript();

  assert.match(proPage, /Save your work email before you decide/i);
  assert.match(proPage, /action="\/api\/newsletter"/);
  assert.match(proPage, /data-newsletter-form/);
  assert.match(proPage, /data-buyer-email/);
  assert.match(proPage, /\/js\/buyer-intent\.js/);
  assert.match(buyerIntentScript, /customer_email/);
  assert.match(buyerIntentScript, /searchParams\.set\('confirm', '1'\)/);
  assert.match(buyerIntentScript, /initializeEmailCheckoutButtons/);
  assert.match(buyerIntentScript, /initializeBehaviorAnalytics/);
  assert.match(proPage, /sendFirstPartyTelemetry/);
  assert.match(proPage, /initializeBehaviorAnalytics/);
  assert.match(proPage, /pro_checkout/);
  assert.match(proPage, /pro_checkout_email_start/);
  assert.doesNotMatch(proPage, /props:\s*\{\s*email:/);
});

test('pro landing page keeps the team pilot separate from the Pro subscription', () => {
  const proPage = readProPage();
  const sidebar = proPage.slice(proPage.indexOf('<div class="pricing-sidebar">'), proPage.indexOf('<section class="section" id="faq">'));

  assert.match(sidebar, /Separate from Pro/);
  assert.match(sidebar, /not part of the Pro subscription/i);
  // The $499 Setup Sprint is retired.
  assert.doesNotMatch(proPage, /\$499|Setup Sprint/);
  // The diagnostic intake is retired (410); team rollouts go to the pilot request.
  assert.match(sidebar, /href="\/pilot"/);
  assert.doesNotMatch(proPage, /href="\/diagnostic/);
  // the old pilot link landed on the homepage Pro card, not an intake form
  assert.doesNotMatch(proPage, /href="\/#workflow-sprint-intake/);
});

test('pro landing page free path goes to /install like the other free CTAs', () => {
  const proPage = readProPage();
  assert.match(proPage, /class="btn-ghost btn-free-path" href="\/install\?[^"]*">Stay on Free/);
  assert.doesNotMatch(proPage, /href="\/guide\?[^"]*">Stay on Free/);
});
