# Checkout visit facts: tell people, AI agents and scripts apart at the click

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-checkout-visit-facts/concepts_brief.md`.

## Problem

ThumbGate's live Stripe account holds 88 checkouts opened since 2026-11-19 and no payment. With what Stripe stores today, 47 of the 88 cannot be placed as a person, an AI agent or a script. Decisions about price and the checkout page are being made against that number.

What is stored at the click is the user agent class (`uaClass`) and the network class (`ipClass`). An automated browser on a home connection passes both as an ordinary browser. The evidence that would separate it (the browser's own automation flag, how it reached the page, how fast it clicked) exists only in the page at the click and is thrown away.

## Plan

Vocabulary. The *gate* is `scripts/checkout-human-gate.js`. Page JavaScript asks `POST /v1/checkout/click-token` for a signed, single-use *token* after a trusted click (`issueToken`), then posts a form carrying it to `/go/pro-direct`, `/go/pro-annual` or `/v1/billing/checkout`. There the gate checks the token (`admit`) and returns `humanClick`, which `createCheckoutSession` in `scripts/billing.js` requires before it opens a Stripe Checkout Session. *Claims* are the signed fields inside the token. *Opt-out* means the visitor sends Global Privacy Control (`Sec-GPC: 1`, `navigator.globalPrivacyControl`) or Do Not Track (`DNT: 1`, `navigator.doNotTrack`).

Add five Stripe session metadata keys, each holding one word from a fixed list:

| Key | Values | Source |
| --- | --- | --- |
| `visitAutomated` | `yes`, `no` | `navigator.webdriver` in the page |
| `visitHeadless` | `yes`, `no` | `Sec-CH-UA` request header names a headless browser |
| `visitAgent` | `none`, `openai`, `google`, `other` | `Signature-Agent` request header, when sent with `Signature` and `Signature-Input` |
| `visitFromSite` | `yes`, `no` | `document.referrer` has our own origin |
| `visitSecondsToClick` | `under_2`, `2_to_10`, `10_to_60`, `60_to_600`, `over_600` | `performance.now()` at the click |

Any key can also be `unknown` (the browser did not say, or the value was malformed) or `not_recorded` (opt-out). On opt-out all five are `not_recorded`.

1. **Page.** The three places that request a token send one more body field, `visit`: `{ automated, fromSite, seconds }`, or `{ optOut: true }` with nothing else when the page sees an opt-out signal. Collecting it sits inside its own `try/catch`; on any error the field is left out and the click continues. The places are the confirm page script in `renderCheckoutIntentPage` (`src/api/server.js`), the inline script in `public/pricing.html`, and `public/js/site-funnel.js`. `fromSite` means "the page the visitor clicked on was reached from another page of ours"; a direct open and an outside site both give `no`. No URL is sent.
2. **Token.** `issueToken` turns the request headers and `visit` into the five words (`readVisitFacts`) and puts them in the claims as `vf`. Raw seconds and headers are dropped there. The claims are signed, so the form post cannot alter them.
3. **Admission.** `admit` returns the words as `humanClick.visitFacts`, separate from `humanClick.metadata`. It re-checks each word against the fixed list (else `unknown`), and gives five `not_recorded` when the form post itself carries an opt-out header. Whether a click is admitted does not depend on any fact, and the readers cannot throw.
4. **Stripe.** `createCheckoutSession` adds `humanClick.visitFacts` only to the payload it sends to Stripe. It does not add them to `checkoutMetadata`, because that object is also written to our funnel log (`appendFunnelEvent`) and returned to the caller. That is what keeps the facts with the checkout in Stripe. Reads of Stripe metadata after payment go through fixed field lists (`extractAttribution`, `extractJourneyFields`), so the webhook does not copy them either. Stripe allows 50 metadata keys; the most this server can now send is under 45, and a test counts them.
5. **Reading.** `classifySession` in `scripts/checkout-session-count.js` returns the existing `bot` kind when `visitAutomated` or `visitHeadless` is `yes`, or `visitAgent` is `openai`, `google` or `other`. This sits after the `internal` checks, next to the `ipClass` agent rule it mirrors, so bucket sums do not change. `labelCheckouts` in `scripts/bot-detection.js` (the owner page's "Who" column) gives, after its own-test and paid checks:
   - `visitAgent` set: `ai_agent`, medium. The reason says the signature was not checked.
   - `visitAutomated` or `visitHeadless` `yes`: `automated`, high.
   - `visitFromSite` `no` with `under_2`: `automated`, medium.
   A `no` is never used as proof of a person, because automation tools can hide the flag.
6. **Privacy page.** `public/privacy.html` gains one bullet listing the five facts, that they are kept with the checkout in Stripe, that they never block a purchase, and that GPC or DNT visitors are skipped.

`visitAgent` maps the host in `Signature-Agent`: `chatgpt.com` or its subdomains to `openai`, `agent.bot.goog` to `google`, anything else to `other`. The host itself is not stored.

## Alternatives

- Cloudflare Turnstile in invisible mode: deferred. It sends data to another processor and needs its own approval. It is the fallback if these facts still leave most checkouts unplaced.
- Refuse or challenge automated browsers: rejected. An AI agent may be buying for a person, and a wrong refusal loses a sale.
- Verify the agent signature now: deferred. It needs the vendors' key directories fetched and cached at click time. `openai` is worth recording as a claim, since a shopper gains nothing by faking it.
- One combined metadata key: rejected. Five plain keys can be filtered in the Stripe dashboard, and the key limit is not close.
- Store the facts in our own log as well: rejected. It is wider than what was approved.

## Files

Edited:
- `scripts/checkout-human-gate.js`
- `scripts/billing.js`
- `scripts/bot-detection.js`
- `scripts/checkout-session-count.js`
- `src/api/server.js`
- `public/pricing.html`
- `public/js/site-funnel.js`
- `public/privacy.html`
- `tests/checkout-human-gate.test.js`
- `tests/billing.test.js`
- `tests/bot-detection.test.js`
- `tests/checkout-session-count.test.js`
- `tests/pricing-direct-checkout.test.js`
- `tests/site-funnel.test.js`
- `tests/privacy-clarity.test.js`
- `tests/package-boundary.test.js` (size ceiling 14.45 MB to 14.46 MB; the branch starts 88 bytes under it)

Added:
- `.changeset/checkout-visit-facts.md`

No file is added to the npm package.

## Detailed Implementation Plan

1. `scripts/checkout-human-gate.js`:
   - `VISIT_FACTS`: key to allowed words, as in the table.
   - `optedOut(headers)`: true when `sec-gpc` or `dnt` trims to `1`.
   - `secondsBand(seconds)`: `unknown` unless a finite number at or above 0; then below 2, 10, 60, 600 map to the first four bands, else `over_600`.
   - `signedAgent(headers)`: `none` unless `signature-agent`, `signature` and `signature-input` are all present. The value is a quoted URL or host, or a dictionary member such as `sig1="https://chatgpt.com"`; take the first quoted string (else the whole value), add `https://` when there is no scheme, parse with `URL`, and map the lowercase hostname. Unparseable gives `other`.
   - `readVisitFacts({ headers, visit })`: opt-out by header, or `visit.optOut === true`, gives all `not_recorded`. Otherwise: `visitAutomated` and `visitFromSite` map `true`/`false` to `yes`/`no`, anything else to `unknown`; `visitHeadless` is `unknown` with no `sec-ch-ua`, `yes` when it matches `/headless/i`, else `no`. Wrapped in `try/catch` returning all `unknown`.
   - `visitFactsFrom(claims, headers)`: opt-out by header gives all `not_recorded`; else each key keeps its word when it is in the allowed list or is `not_recorded`, otherwise `unknown`. Tokens issued before the deploy have no `vf` and give `unknown`.
   - `createTokenService().issue` takes `visitFacts` and stores it as `vf` when given. `issueToken` takes `visit`. `admit` adds `visitFacts` to `humanClick`. Export `readVisitFacts`.
2. `src/api/server.js`: the click-token handler passes `visit: tokenBody && tokenBody.visit`. The confirm page script gets `visitFacts()` and adds `visit: visitFacts()` to the token body:
   ```js
   function visitFacts() {
     try {
       if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1') return { optOut: true };
       var from = document.referrer;
       return { automated: navigator.webdriver, fromSite: !!from && new URL(from).origin === location.origin, seconds: performance.now() / 1000 };
     } catch (_) {}
   }
   ```
   `seconds` is read when the token is requested, which is the click. `public/pricing.html` gets the same function through its `root` object, and `public/js/site-funnel.js` the same one using its existing `optedOut()`.
3. `scripts/billing.js`: in `createCheckoutSession`, the `checkoutMetadata` argument of `buildCheckoutSessionPayload` becomes `{ ...checkoutMetadata, ...(discountCouponId ? { offerCode: offer.code } : {}), ...humanClick.visitFacts }`. Spreading `undefined` adds nothing, so a caller without facts still works. `appendFunnelEvent` and the return value keep `checkoutMetadata`.
4. `scripts/checkout-session-count.js` and `scripts/bot-detection.js`: the rules in Plan step 5; header comment updated.
5. `public/privacy.html`: the bullet in Plan step 6, in the "Data Collection" list.
6. Tests:
   - Gate: a table for each of the five facts, including malformed `visit` (string, array, null, wrong types, `NaN`, negative seconds); opt-out by header at the token request, by header at the form post, and by page flag; a tampered or unlisted `vf` word becomes `unknown`; an automated, headless, signed-agent click is still admitted; `humanClick.metadata` keeps exactly its five existing keys.
   - Billing, with a fake Stripe client: the created session's metadata has the five keys, the funnel log line and the returned metadata do not, and a session with every attribution field filled has at most 50 keys.
   - Pages: the pricing script sends `visit`, sends only `optOut` under GPC, and still submits when `navigator` is missing; the funnel script and confirm page contain the same guard.
   - Reading: the new `classifySession` and `labelCheckouts` rules; own-test and paid rows keep their labels; `unknown` and `not_recorded` change nothing.
   - Privacy page names all five facts, Stripe, GPC and DNT.
7. Verification after the nightly deploy: read new sessions with Stripe's list call and check that they carry the keys. No live checkout is opened to test.

## Accepted trade-offs

- `navigator.webdriver` and the headless header can be hidden, and an AI agent driving a person's own browser shows neither. The facts raise certainty when they say `yes` and prove nothing when they say `no`.
- `visitAgent` is a claim, so its label is medium confidence.
- A person who opens a checkout link from an email and clicks inside two seconds of the page opening would be labelled automated. The label is medium, is shown only to the owner, and does not change the counts, which use only `visitAutomated`, `visitHeadless` and `visitAgent`.
- Opted-out visitors stay harder to place. That is the point of the opt-out.
- The page function exists three times because the three pages share no script; the tests check each.
