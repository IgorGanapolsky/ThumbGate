import test from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';

import type { Env } from './types';
import {
  handleCheckoutSuccess,
  PAYMENT_CONFIRMED_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  TRIAL_STARTED_HEADLINE,
  type StripeSessionClient,
} from './checkout-success';

const UNCONFIRMED_DETAIL_FRAGMENT = 'only confirms a payment Stripe reports as received';

type Retrieve = (sessionId: string) => Promise<Stripe.Checkout.Session>;

function workerEnv(stripeSecret = 'sk_test_worker_success'): Env {
  return { STRIPE_SECRET_KEY: stripeSecret } as unknown as Env;
}

function factoryFor(retrieve: Retrieve): (env: Env) => StripeSessionClient {
  return () => ({ checkout: { sessions: { retrieve } } });
}

function sessionStub(fields: Record<string, unknown>): Stripe.Checkout.Session {
  return { id: 'cs_test_stub', object: 'checkout.session', ...fields } as unknown as Stripe.Checkout.Session;
}

function successUrl(sessionId?: string): string {
  const base = 'https://mcp.thumbgate.ai/billing/success';
  return sessionId ? `${base}?session_id=${encodeURIComponent(sessionId)}` : base;
}

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  return {
    lines,
    restore: () => {
      console.log = originalLog;
      console.warn = originalWarn;
    },
  };
}

function outcomes(lines: string[]): string[] {
  return lines.map((line) => {
    const parsed = JSON.parse(line) as { event?: string; outcome?: string };
    assert.equal(parsed.event, 'billing_success');
    return String(parsed.outcome);
  });
}

async function callSuccess(
  url: string,
  env: Env,
  retrieve: Retrieve,
): Promise<{ body: string; status: number }> {
  const response = await handleCheckoutSuccess(new Request(url), env, factoryFor(retrieve));
  return { body: await response.text(), status: response.status };
}

test('a missing session id renders the unconfirmed page and is logged as missing_session_id', async () => {
  const logs = captureConsole();
  let retrieved = 0;
  try {
    const { body, status } = await callSuccess(successUrl(), workerEnv(), async () => {
      retrieved += 1;
      return sessionStub({ payment_status: 'paid', amount_total: 1900 });
    });
    assert.equal(status, 200);
    assert.match(body, new RegExp(PAYMENT_UNCONFIRMED_MESSAGE.replace(/\./g, '\\.')));
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.doesNotMatch(body, new RegExp(PAYMENT_CONFIRMED_MESSAGE.replace(/\./g, '\\.')));
    assert.equal(retrieved, 0, 'no Stripe call without a session id');
    assert.deepEqual(outcomes(logs.lines), ['missing_session_id']);
  } finally {
    logs.restore();
  }
});

test('a malformed session id renders the unconfirmed page and is logged as malformed_session_id', async () => {
  const logs = captureConsole();
  let retrieved = 0;
  try {
    const { body } = await callSuccess(successUrl('not-a-session'), workerEnv(), async () => {
      retrieved += 1;
      return sessionStub({ payment_status: 'paid', amount_total: 1900 });
    });
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.equal(retrieved, 0, 'no Stripe call for a malformed id');
    assert.deepEqual(outcomes(logs.lines), ['malformed_session_id']);
  } finally {
    logs.restore();
  }
});

test('an unknown session renders the unconfirmed page and is logged as unknown_session', async () => {
  const logs = captureConsole();
  try {
    const { body } = await callSuccess(successUrl('cs_test_unknown1234'), workerEnv(), async () => {
      throw new Error('No such checkout.session: cs_test_unknown1234');
    });
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.deepEqual(outcomes(logs.lines), ['unknown_session']);
  } finally {
    logs.restore();
  }
});

test('an unpaid session renders the unconfirmed page and is logged as not_paid', async () => {
  const logs = captureConsole();
  try {
    const { body } = await callSuccess(successUrl('cs_test_unpaid1234'), workerEnv(), async () =>
      sessionStub({ payment_status: 'unpaid', mode: 'subscription', amount_total: 1900 }));
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.doesNotMatch(body, new RegExp(PAYMENT_CONFIRMED_MESSAGE.replace(/\./g, '\\.')));
    assert.deepEqual(outcomes(logs.lines), ['not_paid']);
  } finally {
    logs.restore();
  }
});

test('a Stripe error renders the unconfirmed page and is logged as verification_error', async () => {
  const logs = captureConsole();
  try {
    const { body } = await callSuccess(successUrl('cs_test_stripeerr12'), workerEnv(), async () => {
      throw new Error('Stripe API timeout after 5000ms');
    });
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.deepEqual(outcomes(logs.lines), ['verification_error']);
  } finally {
    logs.restore();
  }
});

test('a missing Stripe key renders the unconfirmed page and is logged as stripe_not_configured', async () => {
  const logs = captureConsole();
  let retrieved = 0;
  try {
    const { body } = await callSuccess(successUrl('cs_test_nokey12345'), workerEnv(''), async () => {
      retrieved += 1;
      return sessionStub({ payment_status: 'paid', amount_total: 1900 });
    });
    assert.match(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.equal(retrieved, 0, 'no Stripe call without a key');
    assert.deepEqual(outcomes(logs.lines), ['stripe_not_configured']);
  } finally {
    logs.restore();
  }
});

test('a paid session with a positive amount renders Payment received. and is logged as paid', async () => {
  const logs = captureConsole();
  try {
    const { body, status } = await callSuccess(successUrl('cs_test_paid123456'), workerEnv(), async () =>
      sessionStub({ payment_status: 'paid', mode: 'subscription', amount_total: 1900, currency: 'usd' }));
    assert.equal(status, 200);
    assert.match(body, new RegExp(PAYMENT_CONFIRMED_MESSAGE.replace(/\./g, '\\.')));
    assert.doesNotMatch(body, new RegExp(UNCONFIRMED_DETAIL_FRAGMENT));
    assert.deepEqual(outcomes(logs.lines), ['paid']);
  } finally {
    logs.restore();
  }
});

test('a $0-due trial session renders the trial page and is logged as verified_unpaid, never paid', async () => {
  const logs = captureConsole();
  try {
    const { body, status } = await callSuccess(successUrl('cs_test_trial123456'), workerEnv(), async () =>
      sessionStub({ payment_status: 'no_payment_required', mode: 'subscription', amount_total: 0 }));
    assert.equal(status, 200);
    assert.match(body, new RegExp(TRIAL_STARTED_HEADLINE.replace(/\./g, '\\.')));
    assert.doesNotMatch(body, new RegExp(PAYMENT_CONFIRMED_MESSAGE.replace(/\./g, '\\.')));
    assert.deepEqual(outcomes(logs.lines), ['verified_unpaid']);
    assert.equal(outcomes(logs.lines).includes('paid'), false);
  } finally {
    logs.restore();
  }
});

test('a paid status with an unknown amount is treated as $0 due, not as a paid order', async () => {
  const logs = captureConsole();
  try {
    await callSuccess(successUrl('cs_test_noamount12'), workerEnv(), async () =>
      sessionStub({ payment_status: 'paid', mode: 'payment', amount_total: null }));
    assert.deepEqual(outcomes(logs.lines), ['verified_unpaid']);
  } finally {
    logs.restore();
  }
});
