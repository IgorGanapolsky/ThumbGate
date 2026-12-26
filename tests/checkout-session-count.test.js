'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifySession, countSessions, listSessions, parseArgs } = require('../scripts/checkout-session-count');

const OWNERS = ['owner@example.test'];
const session = (overrides = {}) => ({ id: 'cs_fake', status: 'expired', payment_status: 'unpaid', success_url: 'https://thumbgate.ai/success', metadata: {}, ...overrides });

test('only a browser user agent counts as a real start', () => {
  assert.equal(classifySession(session({ metadata: { uaClass: 'browser', ipClass: 'unknown' } }), { ownerEmails: OWNERS }), 'human');
  assert.equal(classifySession(session({ metadata: { uaClass: 'bot' } }), { ownerEmails: OWNERS }), 'bot');
  assert.equal(classifySession(session({ metadata: { uaClass: 'unknown' } }), { ownerEmails: OWNERS }), 'unknownUa');
  assert.equal(classifySession(session({ metadata: {} }), { ownerEmails: OWNERS }), 'unclassified');
  assert.equal(classifySession(session({ metadata: undefined }), { ownerEmails: OWNERS }), 'unclassified');
});

test('owner and internal-audit sessions are excluded even from a browser', () => {
  assert.equal(classifySession(session({ customer_email: 'Owner@Example.test', metadata: { uaClass: 'browser' } }), { ownerEmails: OWNERS }), 'internal');
  assert.equal(classifySession(session({ customer_details: { email: 'owner@example.test' }, metadata: { uaClass: 'browser' } }), { ownerEmails: OWNERS }), 'internal');
  assert.equal(classifySession(session({ metadata: { uaClass: 'browser', source: 'internal_audit' } }), { ownerEmails: OWNERS }), 'internal');
});

test('agent QA walks tagged in the session metadata are internal, ordinary site traffic is not', () => {
  for (const metadata of [{ source: 'qa_walk' }, { utmSource: 'qa_check' }, { source: 'claude_verify' }, { source: 'eden_verify', utmMedium: 'synthetic' }, { source: 'cli', utmMedium: 'qa_test' }, { source: 'website', utmMedium: 'claude_qa' }]) {
    assert.equal(classifySession(session({ metadata: { uaClass: 'browser', ...metadata } }), { ownerEmails: OWNERS }), 'internal', JSON.stringify(metadata));
  }
  for (const metadata of [{ source: 'website', utmMedium: 'checkout_interstitial' }, { source: 'connect_panel', utmMedium: 'owned_page' }, { source: 'quora' }, { source: 'verifyhub' }]) {
    assert.equal(classifySession(session({ metadata: { uaClass: 'browser', ipClass: 'unknown', ...metadata } }), { ownerEmails: OWNERS }), 'human', JSON.stringify(metadata));
  }
});

test('the count separates real browsers from crawler-era sessions and reports both', () => {
  const sessions = [
    ...Array.from({ length: 5 }, () => session({ metadata: {} })),
    session({ metadata: { uaClass: 'bot' } }),
    session({ metadata: { uaClass: 'unknown' } }),
    session({ customer_email: 'owner@example.test', metadata: { uaClass: 'browser', ipClass: 'unknown' } }),
    session({ metadata: { uaClass: 'browser', ipClass: 'unknown' } }),
    session({ metadata: { uaClass: 'browser', ipClass: 'unknown' }, status: 'complete', payment_status: 'paid' }),
    session({ metadata: { uaClass: 'browser', ipClass: 'unknown' }, status: 'complete', payment_status: 'no_payment_required' }),
    // A $0 trial checkout is marked "paid" by Stripe and is not a paid order.
    session({ metadata: { uaClass: 'browser', ipClass: 'unknown' }, status: 'complete', payment_status: 'paid', amount_total: 0 }),
  ];
  assert.deepEqual(countSessions(sessions, { ownerEmails: OWNERS }), {
    started: 12,
    nonCrawlerStarted: 4,
    nonCrawlerCompleted: 3,
    nonCrawlerPaid: 1,
    completedAll: 3,
    excluded: { bot: 1, unknownUa: 1, unclassified: 5, internal: 1 },
  });
});

test('an empty or missing list counts as zero, not an error', () => {
  const zero = { started: 0, nonCrawlerStarted: 0, nonCrawlerCompleted: 0, nonCrawlerPaid: 0, completedAll: 0, excluded: { bot: 0, unknownUa: 0, unclassified: 0, internal: 0 } };
  assert.deepEqual(countSessions([], { ownerEmails: [] }), zero);
  assert.deepEqual(countSessions(undefined, { ownerEmails: [] }), zero);
});

test('listSessions asks Stripe for the window and keeps only this product, with no live call', async () => {
  const calls = [];
  const fakeStripe = {
    checkout: {
      sessions: {
        list(params) {
          calls.push(params);
          return (async function* rows() {
            yield session({ success_url: 'https://thumbgate.ai/success?session_id={CHECKOUT_SESSION_ID}' });
            yield session({ success_url: 'https://other.example/success' });
          }());
        },
      },
    },
  };
  const nowMs = Date.parse('2026-11-19T12:00:00Z');
  const rows = await listSessions({ days: 7, stripe: fakeStripe, nowMs });
  assert.equal(rows.length, 1);
  assert.equal(calls[0].created.gte, Math.floor(nowMs / 1000) - 7 * 86400);
});

test('parseArgs reads --days and --json', () => {
  assert.deepEqual(parseArgs([]), { days: 7, json: false });
  assert.deepEqual(parseArgs(['--days', '14', '--json']), { days: 14, json: true });
});

test('network class maps onto the existing buckets and only an unmatched IPv4 stays human', () => {
  const kind = (metadata) => classifySession(session({ metadata: { uaClass: 'browser', ...metadata } }), { ownerEmails: OWNERS });
  assert.equal(kind({ ipClass: 'unknown' }), 'human');
  assert.equal(kind({ ipClass: 'agent' }), 'bot');
  assert.equal(kind({ ipClass: 'datacenter' }), 'bot');
  assert.equal(kind({ ipClass: 'internal' }), 'internal');
  assert.equal(kind({ ipClass: 'unparsed' }), 'unclassified');
  const seen = { ipClass: 'unknown' };
  for (const fact of [{ visitAutomated: 'yes' }, { visitHeadless: 'yes' }, { visitAgent: 'openai' }, { visitAgent: 'google' }, { visitAgent: 'other' }]) {
    assert.equal(kind({ ...seen, ...fact }), 'bot', JSON.stringify(fact));
    for (const payment_status of ['paid', 'no_payment_required']) {
      assert.equal(classifySession(session({ status: 'complete', payment_status, metadata: { uaClass: 'browser', ...seen, ...fact } }), { ownerEmails: OWNERS }), 'human', 'a completed checkout is a customer');
    }
    assert.equal(kind({ ...seen, ...fact, source: 'qa_walk' }), 'internal');
  }
  for (const word of ['no', 'none', 'unknown', 'not_recorded']) assert.equal(kind({ ...seen, visitAutomated: word, visitHeadless: word, visitAgent: word }), 'human', word);
  assert.equal(kind({ ...seen, visitFromSite: 'no', visitSecondsToClick: 'under_2' }), 'human', 'a fast click alone changes no count');
  assert.equal(kind({}), 'unclassified', 'created before ipClass existed: unverified, never human');
  const counts = countSessions([
    session({ metadata: { uaClass: 'browser', ipClass: 'unknown' } }),
    session({ metadata: { uaClass: 'browser', ipClass: 'agent' } }),
    session({ metadata: { uaClass: 'browser', ipClass: 'datacenter' } }),
    session({ metadata: { uaClass: 'browser' } }),
  ], { ownerEmails: OWNERS });
  assert.equal(counts.nonCrawlerStarted, 1);
  assert.equal(counts.excluded.bot, 2);
  assert.equal(counts.excluded.unclassified, 1);
  assert.equal(counts.started, 4);
});
