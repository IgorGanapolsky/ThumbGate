import Stripe from 'stripe';
import type { Env } from './types';

/**
 * GET /billing/success
 *
 * The Stripe success URL is a plain GET, so any browser, bot or probe can request it
 * with any query string. This page therefore never claims a payment on its own: the
 * session is resolved with Stripe first, and every outcome is logged once.
 *
 * A $0-due session (the Team checkout starts a 14-day trial by default, and a 100%-off
 * coupon does the same) is a real, verified session but not a paid order: it gets the
 * trial page and is logged as verified_unpaid, never as paid.
 */

export const PAYMENT_CONFIRMED_MESSAGE = 'Payment received.';
export const PAYMENT_UNCONFIRMED_MESSAGE = 'We could not confirm a payment.';
export const TRIAL_STARTED_HEADLINE = 'Your trial has started.';
export const TRIAL_STARTED_DETAIL =
  'No payment was due today. Your card is charged when the trial ends.';

export type CheckoutSuccessOutcome =
  | 'paid'
  | 'verified_unpaid'
  | 'missing_session_id'
  | 'malformed_session_id'
  | 'stripe_not_configured'
  | 'unknown_session'
  | 'not_paid'
  | 'verification_error';

export interface StripeSessionClient {
  checkout: {
    sessions: {
      retrieve(sessionId: string): Promise<Stripe.Checkout.Session>;
    };
  };
}

/** Stripe Checkout session ids: cs_live_… or cs_test_… followed by an opaque token. */
const SESSION_ID_PATTERN = /^cs_(?:live|test)_[A-Za-z0-9]{8,}$/;

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function getStripe(env: Env): Stripe {
  return new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
  });
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPage(headline: string, detail: string): Response {
  return new Response(
    '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow">'
      + `<title>${escapeHtml(headline)}</title></head><body>`
      + `<h1>${escapeHtml(headline)}</h1><p>${escapeHtml(detail)}</p>`
      + '</body></html>',
    { headers: PAGE_HEADERS },
  );
}

/** One log line per outcome: paid and verified_unpaid are receipts, everything else is a refusal. */
function logOutcome(outcome: CheckoutSuccessOutcome, sessionId: string): void {
  const line = JSON.stringify({
    event: 'billing_success',
    outcome,
    sessionId: sessionId || null,
    at: new Date().toISOString(),
  });
  if (outcome === 'paid' || outcome === 'verified_unpaid') {
    console.log(line);
  } else {
    console.warn(line);
  }
}

function unconfirmed(outcome: CheckoutSuccessOutcome, sessionId: string): Response {
  logOutcome(outcome, sessionId);
  return renderPage(
    PAYMENT_UNCONFIRMED_MESSAGE,
    'This page only confirms a payment Stripe reports as received. If you completed a purchase, check your email for the receipt.',
  );
}

function trialStarted(sessionId: string): Response {
  logOutcome('verified_unpaid', sessionId);
  return renderPage(TRIAL_STARTED_HEADLINE, TRIAL_STARTED_DETAIL);
}

function paymentReceived(sessionId: string): Response {
  logOutcome('paid', sessionId);
  return renderPage(
    PAYMENT_CONFIRMED_MESSAGE,
    'Your API key has been provisioned. Check your email or retrieve it via the API.',
  );
}

/**
 * Resolve the checkout session with Stripe before claiming anything.
 * Any session that cannot be proved paid renders "We could not confirm a payment."
 */
export async function handleCheckoutSuccess(
  request: Request,
  env: Env,
  stripeFactory: (workerEnv: Env) => StripeSessionClient = getStripe,
): Promise<Response> {
  const url = new URL(request.url);
  const sessionId = (url.searchParams.get('session_id') || '').trim();

  if (!sessionId) return unconfirmed('missing_session_id', '');
  if (!SESSION_ID_PATTERN.test(sessionId)) return unconfirmed('malformed_session_id', sessionId);
  if (!env.STRIPE_SECRET_KEY) return unconfirmed('stripe_not_configured', sessionId);

  let session: Stripe.Checkout.Session;
  try {
    session = await stripeFactory(env).checkout.sessions.retrieve(sessionId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return unconfirmed(/no such/i.test(message) ? 'unknown_session' : 'verification_error', sessionId);
  }

  if (!session || typeof session !== 'object') return unconfirmed('unknown_session', sessionId);

  const paymentStatus = typeof session.payment_status === 'string' ? session.payment_status : '';
  const paidStatus = paymentStatus === 'paid' || paymentStatus === 'no_payment_required';
  if (!paidStatus) return unconfirmed('not_paid', sessionId);

  const amountTotal = Number(session.amount_total);
  if (!Number.isFinite(amountTotal) || amountTotal <= 0) return trialStarted(sessionId);

  return paymentReceived(sessionId);
}
