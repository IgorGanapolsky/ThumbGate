'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');

const {
  classifyRequester,
  isProbablyBot,
  classifyVisitor,
  shouldExcludeFromAnalytics,
  getOwnerEmails,
  BOT_PATTERNS,
  labelCheckouts,
} = require('../scripts/bot-detection');

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';

describe('bot-detection', () => {
  describe('browsers should not be flagged', () => {
    const cases = [
      { name: 'desktop safari', ua: BROWSER_UA },
      {
        name: 'chrome',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      },
      {
        name: 'firefox',
        ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
      },
      {
        name: 'iphone safari',
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      },
    ];
    for (const c of cases) {
      it(`classifies ${c.name} as human`, () => {
        const result = classifyRequester({
          'user-agent': c.ua,
          accept: BROWSER_ACCEPT,
        });
        assert.equal(result.isBot, false, `expected human, got bot (${result.reason})`);
      });
    }
  });

  describe('known bots are flagged', () => {
    const bots = [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'LinkedInBot/1.0 (compatible; Mozilla/5.0; Jakarta Commons-HttpClient/3.1 +http://www.linkedin.com)',
      'Twitterbot/1.0',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
      'WhatsApp/2.23.0',
      'curl/8.4.0',
      'Wget/1.21.4',
      'python-requests/2.31.0',
      'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
      'axios/1.6.2',
      'PostmanRuntime/7.36.0',
      'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
      'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
      'HeadlessChrome/119.0.0.0',
    ];
    for (const ua of bots) {
      it(`flags ${ua.split(/[/\s]/)[0]}`, () => {
        const result = classifyRequester({
          'user-agent': ua,
          accept: BROWSER_ACCEPT,
        });
        assert.equal(result.isBot, true, `expected bot for ${ua}`);
        assert.ok(result.reason, 'reason should be populated');
      });
    }
  });

  it('missing user-agent is treated as bot', () => {
    const result = classifyRequester({ accept: BROWSER_ACCEPT });
    assert.equal(result.isBot, true);
    assert.equal(result.reason, 'missing_user_agent');
  });

  it('prefetch Sec-Purpose is treated as bot', () => {
    const result = classifyRequester({
      'user-agent': BROWSER_UA,
      accept: BROWSER_ACCEPT,
      'sec-purpose': 'prefetch;prerender',
    });
    assert.equal(result.isBot, true);
    assert.equal(result.reason, 'prefetch_purpose');
  });

  it('Accept header without text/html flagged', () => {
    const result = classifyRequester({
      'user-agent': BROWSER_UA,
      accept: 'application/json',
    });
    assert.equal(result.isBot, true);
    assert.equal(result.reason, 'accept_no_html');
  });

  it('isProbablyBot convenience matches classifyRequester', () => {
    assert.equal(isProbablyBot({ 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT }), false);
    assert.equal(isProbablyBot({ 'user-agent': 'curl/8.0' }), true);
  });
});

describe('classifyVisitor (analytics filtering)', () => {
  const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  function withOwnerEmails(value, fn) {
    const prev = process.env.THUMBGATE_OWNER_EMAILS;
    if (value === undefined) delete process.env.THUMBGATE_OWNER_EMAILS;
    else process.env.THUMBGATE_OWNER_EMAILS = value;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_OWNER_EMAILS;
      else process.env.THUMBGATE_OWNER_EMAILS = prev;
    }
  }

  it('classifies Googlebot as bot', () => {
    const result = classifyVisitor({ headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' } });
    assert.equal(result.type, 'bot');
  });

  it('classifies GPTBot as bot', () => {
    const result = classifyVisitor({ headers: { 'user-agent': 'GPTBot/1.0' } });
    assert.equal(result.type, 'bot');
  });

  it('classifies real Chrome as real_user', () => {
    withOwnerEmails(undefined, () => {
      const result = classifyVisitor({ headers: { 'user-agent': CHROME_UA } });
      assert.equal(result.type, 'real_user');
    });
  });

  it('classifies a configured owner email as owner', () => {
    withOwnerEmails('Owner@Example.com, second@example.com', () => {
      const result = classifyVisitor({ headers: { 'user-agent': CHROME_UA }, email: 'owner@example.com' });
      assert.equal(result.type, 'owner');
      assert.ok(!result.reason.includes('owner@example.com'), 'reason must not echo the owner email');
    });
  });

  it('classifies nobody as owner when THUMBGATE_OWNER_EMAILS is unset', () => {
    withOwnerEmails(undefined, () => {
      assert.deepEqual(getOwnerEmails(), []);
      const result = classifyVisitor({ headers: { 'user-agent': CHROME_UA }, email: 'owner@example.com' });
      assert.equal(result.type, 'real_user');
    });
  });

  it('shouldExcludeFromAnalytics filters bots only', () => {
    assert.equal(shouldExcludeFromAnalytics({ headers: { 'user-agent': 'Googlebot/2.1' } }), true);
    assert.equal(shouldExcludeFromAnalytics({ headers: { 'user-agent': CHROME_UA } }), false);
  });

  it('bot patterns list covers key categories', () => {
    assert.ok(BOT_PATTERNS.length >= 20);
  });

  describe('checkout evidence labels', () => {
    const { classifySession } = require('../scripts/checkout-session-count');
    const AT = Date.UTC(2026, 10, 2, 9, 30) / 1000;
    const DAY = 86400;
    const row = (visitorId, created, metadata = {}, extra = {}) => ({ created, payment_status: 'unpaid', amount_total: 1900, metadata: { uaClass: 'browser', visitorId, ...metadata }, ...extra });
    const labels = (rows) => {
      const map = labelCheckouts(rows, (r) => classifySession(r, { ownerEmails: ['owner@example.test'] }));
      return rows.map((r) => map.get(r));
    };
    const short = (rows) => labels(rows).map((l) => `${l.label}/${l.confidence}`);

    it('only a payment is certain, and an unpaid browser is never called a person', () => {
      const rows = [
        row('a', AT, { ipClass: 'unknown' }, { payment_status: 'paid' }),
        row('b', AT, { ipClass: 'unknown' }),
        row('c', AT),
        row('d', AT, { ipClass: 'unknown' }, { status: 'complete', payment_status: 'no_payment_required', amount_total: 0 }),
        row('e', AT, { uaClass: undefined }),
      ];
      assert.deepEqual(short(rows), ['buyer/certain', 'person_or_agent/medium', 'person_or_agent/low', 'person_or_agent/medium', 'unsure/low']);
      assert.equal(labels(rows).filter((l) => l.confidence === 'certain').length, 1);
    });

    it("a buyer's AI agent is its own class, apart from bots and cloud servers", () => {
      assert.deepEqual(short([row('a', AT, { ipClass: 'agent' }), row('b', AT, { uaClass: 'bot' }), row('c', AT, { ipClass: 'datacenter' })]),
        ['ai_agent/high', 'automated/high', 'automated/medium']);
    });

    it('uses the visit facts, never against a customer, and never as proof of a person', () => {
      const seen = { ipClass: 'unknown' };
      const done = { status: 'complete', payment_status: 'no_payment_required', amount_total: 0 };
      const fast = { ...seen, visitFromSite: 'no', visitSecondsToClick: 'under_2' };
      const one = (metadata, extra) => short([row('a', AT, metadata, extra)])[0];
      assert.equal(one({ ...seen, visitAutomated: 'yes' }), 'automated/high');
      assert.equal(one({ ...seen, visitHeadless: 'yes' }), 'automated/high');
      for (const agent of ['openai', 'google', 'other']) assert.equal(one({ ...seen, visitAgent: agent, visitAutomated: 'yes' }), 'ai_agent/medium');
      assert.equal(one({ ipClass: 'agent', visitAgent: 'openai', visitAutomated: 'yes' }), 'ai_agent/high');
      assert.equal(one(fast), 'automated/medium');
      assert.equal(one({ ...fast, visitFromSite: 'yes' }), 'person_or_agent/medium');
      assert.equal(one({ ...seen, visitAutomated: 'yes' }, done), 'person_or_agent/medium');
      assert.equal(one(fast, done), 'person_or_agent/medium');
      assert.equal(one({ ...seen, visitAgent: 'openai' }, done), 'ai_agent/medium');
      assert.equal(one({ ...seen, visitAutomated: 'yes' }, { status: 'complete', payment_status: 'paid' }), 'buyer/certain');
      assert.equal(one({ ...seen, visitAutomated: 'yes', source: 'qa_walk' }), 'own_test/high');
      for (const word of ['unknown', 'not_recorded']) {
        assert.equal(one({ ...seen, visitAutomated: word, visitHeadless: word, visitAgent: word, visitFromSite: word, visitSecondsToClick: word }), 'person_or_agent/medium');
      }
      assert.equal(one({ ...seen, visitAutomated: 'no', visitHeadless: 'no', visitAgent: 'none', visitFromSite: 'yes', visitSecondsToClick: '10_to_60' }), 'person_or_agent/medium');
      assert.match(labels([row('a', AT, { ...seen, visitAgent: 'openai' })])[0].reason, /OpenAI's agent\. We did not check the signature/);
    });

    it('a browser once tagged as our test stays our test, and nobody else is pulled in', () => {
      assert.deepEqual(short([row('a', AT, { source: 'qa_walk' }), row('a', AT + 5 * DAY + 7000), row('b', AT + 9000), row('a', AT + 9 * DAY + 3000, {}, { payment_status: 'paid' })]),
        ['own_test/high', 'own_test/high', 'person_or_agent/low', 'buyer/certain']);
    });

    it('returning at the same clock minute on another day reads as a scheduled job, more surely each time', () => {
      assert.deepEqual(short([row('a', AT), row('a', AT + 9 * DAY + 6)]), ['automated/medium', 'automated/medium']);
      assert.deepEqual(short([row('a', AT), row('a', AT + DAY - 20), row('a', AT + 2 * DAY + 5)]), ['automated/high', 'automated/high', 'automated/high']);
      // Two quick clicks on one day and one on another are one match, not two.
      assert.deepEqual(short([row('a', AT), row('a', AT + 20), row('a', AT + DAY + 10)]), ['automated/medium', 'automated/medium', 'automated/medium']);
      // Ten minutes off, a second click the same day, or two different visitors: no pattern.
      assert.deepEqual(short([row('a', AT), row('a', AT + DAY + 600)]), ['person_or_agent/low', 'person_or_agent/low']);
      assert.deepEqual(short([row('a', AT), row('a', AT + 30)]), ['person_or_agent/low', 'person_or_agent/low']);
      assert.deepEqual(short([row('a', AT), row('b', AT + DAY)]), ['person_or_agent/low', 'person_or_agent/low']);
    });

    it('five checkouts in fifteen minutes read as a test run, four do not', () => {
      const run = (n) => Array.from({ length: n }, (_, i) => row('a', AT + i * 120));
      assert.ok(short(run(5)).every((l) => l === 'automated/medium'));
      assert.ok(short(run(4)).every((l) => l === 'person_or_agent/low'));
      assert.ok(short(Array.from({ length: 5 }, (_, i) => row('a', AT + i * 3700))).every((l) => l === 'person_or_agent/low'));
    });

    it('sessions with no visitor id are never grouped, and the id never leaves', () => {
      for (const missing of [undefined, '', 'unknown']) assert.deepEqual(short([row(missing, AT), row(missing, AT + DAY)]), ['person_or_agent/low', 'person_or_agent/low']);
      assert.ok(!JSON.stringify(labels([row('visitor_secret', AT), row('visitor_secret', AT + DAY)])).includes('visitor_secret'));
      assert.equal(labelCheckouts(null, classifySession).size, 0);
    });
  });

  it('shipped module source contains no email address literals', () => {
    const source = fs.readFileSync(require.resolve('../scripts/bot-detection'), 'utf8');
    assert.ok(
      !/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(source),
      'bot-detection.js is published to npm and must not hardcode personal emails',
    );
  });
});
