# Checkout visit facts: tell people, AI agents and scripts apart at the click

Date: 2026-12-23. Author: Claude. Brief: `docs/designs/reviews/2026-12-23-checkout-visit-facts/concepts_brief.md`.

## Problem

ThumbGate's live Stripe account holds 88 checkouts opened since 2026-11-19 and no payment. The owner page labels each one: `own_test` (11), `automated` (10), `person_or_agent` (20, low confidence), `unsure` (47, stored with no browser details at all). None is a `buyer` (paid) or `ai_agent`. Decisions about price and the checkout page are being made against those numbers.

Past checkouts cannot be improved; the evidence is gone. For new ones, the click stores the user agent class (`uaClass`: browser, bot, unknown) and the network class (`ipClass`: internal, agent, datacenter, unknown, unparsed). An automated browser on a home connection passes both and lands in `person_or_agent`, beside real shoppers. What would separate it (the browser's own automation flag, how it reached the page, how fast it clicked) exists only in the page at the click and is thrown away.

## Goals

- Every checkout opened after the deploy carries the five facts below, or says they were not recorded.
- A checkout whose browser admits automation, or that an AI company's agent signed, leaves `person_or_agent` and is labelled for what it is.
- An ordinary shopper still gets `person_or_agent`. No fact can prove a person, so no label claims it.
- Measure: on 2027-01-31, or after 30 new checkouts if sooner, look at the facts on the new rows labelled `person_or_agent`, plus those labelled `automated` only for a fast click from outside our site. If there are at least 10 and more than half were not reached from another page of ours and clicked in under 10 seconds, propose the Turnstile fallback (see Alternatives) for its own approval.

## Non-goals

- Blocking, slowing or challenging anyone.
- Verifying agent signatures, or relabelling past checkouts.
- Changing `uaClass` and `ipClass`. They are stored as before, for every visitor.

## Plan

Vocabulary. The *gate* is `scripts/checkout-human-gate.js`. Page JavaScript asks `POST /v1/checkout/click-token` for a signed, single-use *token* after a trusted click (`issueToken`), then sends it back with the checkout request (a form post to `/go/pro-direct` or `/go/pro-annual` from the pages below; `/checkout/pro` and `/v1/billing/checkout` accept it too). There the gate checks the token (`admit`) and returns `humanClick`, which `createCheckoutSession` in `scripts/billing.js` requires before it opens a Stripe Checkout Session. *Claims* are the signed fields inside the token; they are readable by anyone who holds it. The *confirm page* is `/checkout/pro`, shown when a buyer's one-click path did not run. *Opt-out* means the visitor sends Global Privacy Control (`Sec-GPC: 1`, `navigator.globalPrivacyControl`) or Do Not Track (`DNT: 1`, `navigator.doNotTrack`).

Add five Stripe session metadata keys, each holding one word from a fixed list:

| Key | Values | Source |
| --- | --- | --- |
| `visitAutomated` | `yes`, `no` | `navigator.webdriver` in the page |
| `visitHeadless` | `yes`, `no` | `Sec-CH-UA` request header names a headless browser |
| `visitAgent` | `none`, `openai`, `google`, `other` | `Signature-Agent` request header, when sent with `Signature` and `Signature-Input` |
| `visitFromSite` | `yes`, `no` | `document.referrer` has our own origin |
| `visitSecondsToClick` | `under_2`, `2_to_10`, `10_to_60`, `60_to_600`, `over_600` | `performance.now()` at the click |

Any key can also be `unknown` (the browser did not say, or the value was malformed) or `not_recorded` (opt-out). On opt-out all five are `not_recorded`; the older click tags are not affected. The one exception to `unknown`: a signed request whose agent name cannot be read is `other`, because the signature headers alone say an agent sent it.

The owner approved exactly these five facts, kept with the checkout in Stripe, with do-not-track visitors skipped (see the brief).

1. **Page.** The three places that request a token send one more body field, `visit`: `{ automated, fromSite, seconds }`, or `{ optOut: true }` with nothing else when the page sees an opt-out signal. Collecting it sits inside its own `try/catch`; on any error the field is left out and the click continues. The places are the confirm page script in `renderCheckoutIntentPage` (`src/api/server.js`), the inline script in `public/pricing.html`, and `public/js/site-funnel.js`. `fromSite` means "the page the visitor clicked on was reached from another page of ours"; an outside site gives `no`, and so does an empty referrer (a direct open, or a browser that hides it). No URL is sent.
2. **Token.** `issueToken` turns the request headers and `visit` into the five words (`readVisitFacts`). Raw seconds and headers are dropped there. The words are packed into five digits, encrypted, and stored in the claims as `vf`. Encryption matters because the token is only signed, so anyone holding it can read its claims, and other companies' scripts can hold it: the OpenAI Ads pixel is given the token as an event id after a visitor taps Allow (`scripts/openai-ads.js`), and Clarity and Orion may see the hidden form field that carries it. Encrypting closes every one of these uses of the token at once, including pages opened before the deploy. The whole token stays signed, so `vf` cannot be altered.
   - Packing also keeps the token short. `public/js/site-funnel.js` cuts every form field at 512 characters, the token included; spelled-out words would have pushed some tokens past that and made them invalid. `vf` adds about 20 characters to a token whose longest value from today's page links is 323. The same change exempts `click_token` from the cut, because a long button id and path could already reach it.
3. **Admission.** `admit` returns the words as `humanClick.visitFacts`, separate from `humanClick.metadata`. It decrypts and unpacks `vf` (anything unexpected becomes `unknown`), and gives five `not_recorded` when the form post itself carries an opt-out header. Whether a click is admitted does not depend on any fact, and the readers cannot throw.
4. **Stripe.** `createCheckoutSession` adds `humanClick.visitFacts` only to the payload it sends to Stripe. It does not add them to `checkoutMetadata`, because that object is also written to our funnel log (`appendFunnelEvent`) and returned to the caller. That is what keeps the facts with the checkout in Stripe. The payment webhook writes only named fields (`extractAttribution`, `extractJourneyFields`), so it does not copy them. Two places in `scripts/billing.js` read a session's whole metadata back into memory: the reconciled paid-order list and `verifyPaidCheckoutSession`. Neither writes it to disk or sends it on, and both stay as they are. Stripe allows 50 metadata keys; the most this server can send becomes 41, and a test asserts at most 50.
5. **Reading.** Two readers use the facts.
   - `classifySession` in `scripts/checkout-session-count.js` puts each session in one bucket: `internal`, `human`, `bot`, `unknownUa` or `unclassified`. New rule, right after the `ipClass` `agent`/`datacenter` rule that also returns `bot`: a session that is not complete returns `bot` when `visitAutomated` or `visitHeadless` is `yes`, or `visitAgent` is `openai`, `google` or `other`. Such sessions mostly leave `human`, so that count will step down after the deploy because the definition got stricter; each session still lands in exactly one bucket. A completed session (Stripe `status` `complete`: paid, a free trial or a free order) skips the new rule, so an agent that buys for a person still counts as a customer and stays listed on the owner page.
   - `labelCheckouts` in `scripts/bot-detection.js` (the owner page's "Who" column). The full order becomes: own test; paid (`buyer`); same browser as an own test; `ipClass` `agent` (`ai_agent`, high); **`visitAgent` is `openai`, `google` or `other`** (`ai_agent`, medium, reason says the signature was not checked); **`visitAutomated` or `visitHeadless` is `yes`** (`automated`, high); the existing bot rule; same clock minute; rapid run; **`visitFromSite` `no` with `under_2`** (`automated`, medium); then the existing `unsure` and `person_or_agent` rules. The two new `automated` rules skip a completed session (`status` `complete`), so a free trial or free order is not called a bot beside its own sign-up. A completed session signed by an agent still reads `ai_agent`.
   - `scripts/owner-admin.js` is not edited. It lists `ai_agent` rows and hides `automated` rows of the `bot` bucket, counting them in the summary cards. Browsers that admit automation now join those hidden rows, so the note under the table in `public/admin.html` will say so.
   A `no` is never used as proof of a person, because automation tools can hide the flag.
6. **Privacy page.** `public/privacy.html` gains one bullet listing the five facts, that they are kept with the checkout in Stripe, that they never block a purchase, and that these five are not recorded for GPC or DNT visitors. Its date and version are bumped. `docs/legal/DATA_FLOW_MAP.md` Flow C gains the same data elements.

`visitAgent` maps the host in `Signature-Agent`: `chatgpt.com` or its subdomains to `openai`, `agent.bot.goog` to `google`, anything else to `other`. These headers are the Web Bot Auth scheme (HTTP Message Signatures, RFC 9421, plus the IETF draft `draft-meunier-http-message-signatures-directory` for `Signature-Agent`); the two hosts are the ones OpenAI and Google publish for their agents. The host itself is not stored.

## Alternatives

- Cloudflare Turnstile in invisible mode: deferred. It sends data to another processor and needs its own approval. It is the fallback under the measure in Goals.
- Refuse or challenge automated browsers: rejected. An AI agent may be buying for a person, and a wrong refusal loses a sale.
- Verify the agent signature now: deferred. It needs the vendors' key directories fetched and cached at click time. `openai` is worth recording as a claim, since a shopper gains nothing by faking it.
- One combined metadata key: rejected. Five plain keys can be filtered in the Stripe dashboard, and the key limit is not close.
- Store the facts in our own log as well: rejected. It is wider than what was approved.

## Risks

- **The facts leave Stripe.** They could travel in the token to a third party, or in our own logs. Mitigation: they are encrypted inside the token, they live in their own field that only the Stripe payload reads, and tests cover both.
- **A buyer is stopped.** A page error, an odd value, a token too long for a form field or a rejected Stripe call could end a checkout. Mitigation: the page function returns only plain booleans and numbers inside a `try/catch`; the server readers cannot throw and emit short fixed words; the token length and the key count are tested. Rollback is reverting this change; tokens and sessions made meanwhile stay valid.
- **An opted-out visitor is recorded.** Mitigation: checked in the page, at the token request and at the checkout request.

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
- `public/admin.html`
- `docs/legal/DATA_FLOW_MAP.md`
- `tests/checkout-human-gate.test.js`
- `tests/billing.test.js`
- `tests/bot-detection.test.js`
- `tests/checkout-session-count.test.js`
- `tests/pricing-direct-checkout.test.js`
- `tests/site-funnel.test.js`
- `tests/admin-checkout-log.test.js`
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
   - `readVisitFacts({ headers, visit })`: opt-out by header, or `visit.optOut === true`, gives all `not_recorded`. A `visit` that is missing or not a plain object is treated as empty, so the page facts are `unknown` and the two header facts still count. Otherwise: `visitAutomated` and `visitFromSite` map `true`/`false` to `yes`/`no`, anything else to `unknown`; `visitHeadless` is `unknown` with no `sec-ch-ua`, `yes` when it matches `/headless/i`, else `no`. Wrapped in `try/catch` returning all `unknown`.
   - `visitFactsFrom(claims, headers)` (inside `createHumanGate`): opt-out by header gives all `not_recorded`; else decrypt `vf` and read one digit per fact, in table order: the index into that fact's allowed words followed by `unknown` and `not_recorded`. A missing `vf` (a token issued before the deploy), a wrong length or an index out of range gives `unknown`. Never throws.
   - Encryption: `crypto.createCipheriv('aes-256-ctr', key, iv)`, with the key derived from the token secret by HMAC-SHA256 over a fixed label, and the token's own random 12-byte nonce `n` plus four zero bytes as the iv, so no iv repeats. The existing HMAC over the claims authenticates it (encrypt, then sign), which is why no separate tag is needed. Five digits become seven characters.
   - `createTokenService().issue` takes `visitFacts` and stores the encrypted `vf` when given; `verify` stays as it is, and the service gains `openVisitFacts(claims)`. `issueToken` takes `visit`. `admit` adds `visitFacts` to `humanClick`. Export `readVisitFacts`.
2. `src/api/server.js`: the click-token handler passes `visit: tokenBody && tokenBody.visit`. The confirm page script gets `visitFacts()` and adds `visit: visitFacts()` to the token body:
   ```js
   function visitFacts() {
     try {
       if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1') return { optOut: true };
       var from = document.referrer;
       return { automated: typeof navigator.webdriver === 'boolean' ? navigator.webdriver : null, fromSite: !!from && new URL(from).origin === location.origin, seconds: performance.now() / 1000 };
     } catch (_) {}
   }
   ```
   `seconds` is read when the token is requested, which is the click. `public/pricing.html` gets the same function through its `root` object, and `public/js/site-funnel.js` the same one using its existing `optedOut()`. In that file the form builder stops cutting `click_token` at 512 characters.
3. `scripts/billing.js`: in `createCheckoutSession`, the `checkoutMetadata` argument of `buildCheckoutSessionPayload` becomes `{ ...checkoutMetadata, ...(discountCouponId ? { offerCode: offer.code } : {}), ...humanClick.visitFacts }`. Spreading `undefined` adds nothing, so a caller without facts still works. `appendFunnelEvent` and the return value keep `checkoutMetadata`.
4. `scripts/checkout-session-count.js` and `scripts/bot-detection.js`: the rules in Plan step 5; header comment updated. `public/admin.html`: the note's "declared bots and tagged tests" becomes "declared bots, automated browsers and tagged tests".
5. `public/privacy.html`: the bullet in Plan step 6, in the "Data Collection" list; the date line; the data flow map line.
6. Tests:
   - Gate: a table for each of the five facts, including malformed `visit` (string, array, null, wrong types, `NaN`, negative seconds) and a signed request with no `visit`, which still gives its agent; opt-out by header at the token request, by header at the form post, and by page flag; a `vf` that is missing, too short or out of range becomes `unknown`; an automated, headless, signed-agent click is still admitted; `humanClick.metadata` keeps exactly its existing keys (`landingPage`, `referrer`, `uaClass`, `buttonId`, `ipClass`).
   - Billing, with a fake Stripe client: the created session's metadata has the five keys, the funnel log line and the returned metadata do not, and a session with every attribution field filled has at most 50 keys.
   - Pages: the pricing script sends `visit`, sends only `optOut` under GPC, and still submits when `navigator` is missing; the funnel script and confirm page contain the same guard.
   - Token: its decoded claims hold none of the fact words and do not differ in length between an opted-out and an ordinary visitor; the funnel script's form posts a token with the longest accepted button id and path unchanged, and that token is admitted.
   - Webhook: a completed session carrying the five keys writes none of them to the funnel or revenue ledger.
   - Reading: the new `classifySession` and `labelCheckouts` rules; own-test and completed rows keep their buckets; own-test and paid rows keep their labels; a completed `no_payment_required` row with `visitAutomated` `yes`, or with `visitFromSite` `no` and `under_2`, is not `automated`; an `ipClass` `agent` row with `visitAutomated` or `visitAgent` stays `ai_agent`, high, and stays listed on the owner page; `unknown` and `not_recorded` change nothing.
   - Privacy page names all five facts, Stripe, GPC and DNT.
7. Verification after the nightly deploy: read new sessions with Stripe's list call and check that they carry the keys. No live checkout is opened to test. If no checkout has arrived, the check stays open until one does. If a new session lacks the keys, find out why before using any count; if checkouts fail, revert.

## Accepted trade-offs

- `navigator.webdriver` and the headless header can be hidden, and an AI agent driving a person's own browser shows neither. The facts raise certainty when they say `yes` and prove nothing when they say `no`.
- `visitAgent` is a claim, so its label is medium confidence.
- A person whose browser hides the referrer, or who opened a checkout link from an email, and who clicks inside two seconds of the page opening would be labelled automated. The label is medium, is shown only to the owner, and does not change the counts, which use only `visitAutomated`, `visitHeadless` and `visitAgent`.
- Automated browsers that did not complete a checkout disappear from the owner page's table and show only in its counts, as declared bots already do.
- The page sends its three values to our own server in a plain request body. A consented recorder that captured request bodies could see them, but any script in the page can already read the same flag, referrer and timing.
- Opted-out visitors stay harder to place. That is the point of the opt-out.
- The page function exists three times because the three pages share no script; the tests check each.

<!-- design-review
verdict: GO
doc_sha256: 683f9e84f4cbb6c44b3e6b59fb4241b216430d89a322efd4bd4c6dec99f4fefa
author_run: session_01XTbxEXwBuqLu5J6ToJddrP
stamped_at: 2026-12-23T15:31:37Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-checkout-visit-facts/comprehension.md
report_sha256 comprehension: d207d3eada3319c2b6d06dbb09e9793ae504079a4a9a20e636088ae49c8f2d2d
review adversarial: docs/designs/reviews/2026-12-23-checkout-visit-facts/adversarial.md
report_sha256 adversarial: 3672eb7938013e9fcdd4d9d86ac61ab25cf147052d63e6bdfa78d7a0debc5f45
review readiness: docs/designs/reviews/2026-12-23-checkout-visit-facts/readiness.md
report_sha256 readiness: 670562dd05270a77d60789ebb71f6349d37f574e804253d1c92c45e30b153319
-->
