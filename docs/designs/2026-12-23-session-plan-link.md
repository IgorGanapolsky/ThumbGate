# A signed-in account opens a paid plan through its key

## Overview

ThumbGate's hosted dashboard is opened by a Google or Apple sign-in or by pasting a key. This change defines what connects the two. A **key** (`tg_` plus 32 hex characters) is the credential of a paid plan: it belongs to one billing customer, whose feedback lives in that customer's own store on the server. A signed-in person also has a store of their own, named after a hash of their verified email. After this change a sign-in opens a plan's store only when the account is **linked** to the plan's key, and a link is made only by a signed-in person who shows the key on the dashboard. The Claude connector (`/mcp`) and machines approved with `thumbgate sync login` or `thumbgate team login` follow the same link. One exception stays as it is today: an unlinked connector borrows the plan level and credits of a key whose receipt names the person's email, while it saves to the person's own store.

Terms: the **owner** is ThumbGate's operator, whose sign-in opens an administrator session. A **paid tier** is any key tier except Free. A **credit pack** is a one-time purchase of a number of calls. A **machine token** is what an approved machine sends instead of a key.

## Problem

Two different facts carry an email. Sign-in proves that a person controls an address. A receipt records whatever address was typed at the payment page, which nobody checks. Until now a sign-in opened an active plan whose receipt named the same email. Which store opens should follow from proof, and the proof a buyer already holds is the key. The rule has to be the same everywhere a plan is looked up: the dashboard session, a session restored after a deploy, the connector, linked machines, and one-time purchases that have no Stripe customer record. Replacing a key must also really end the old key's reach, because it is the remedy when a key went to the wrong person.

### Goals

- One link per account, made and removed by the person, followed everywhere.
- A buyer reaches the plan's data after pasting the key once, whatever email the receipt names.
- Replacing a key ends every link to it, every browser session it opened, every machine token approved with it, and, with two exceptions named below, what the page after payment shows. (Connector tokens made by pasting a key already end with it.)

### Not goals

- Mailing or re-sending keys. A buyer who lost both the page after payment and the mail writes to support, as before.
- Changing which calls a key may make, prices, checkout, or Stripe settings.
- Attributing accounts on the owner's admin board, and activation marks other than the one call named below. Both still match receipts by email; they show or set marks and open no store.

## Plan

### The link

A key record in the key store gains an optional field `linkedAccounts`, an object from an account hash to the time of linking. The account hash is the one that already names the account's own store (`hashDataIdentity('sso_free', <lowercased email>)` in `src/api/server.js`), so no email is added to the record. Several accounts can link one key, as several people can hold one key today. An account has at most one linked key.

`linkKeyAccount(key, accountHash)` in `scripts/billing.js` runs under the key-store lock. It removes that account's hash from every record, adds it to `key` when a key is given, saves only if something changed, and returns whether the account is now linked. Called with `null` it unlinks. Saving only on a change matters: `loadKeyStore` answers with an empty store when the file cannot be read, and that must not be written back. `rotateApiKey` builds the replacement record field by field and does not copy the field, so replacing a key ends its links. It also leaves the order ids on the old record. Before, it moved them to the new one, so the page after payment (`GET /v1/billing/session`, which needs only the checkout session id) returned the replacement to anyone who knew the id. Now that page shows no key once a key it had shown was replaced. When the lookup answers without a key, the page says that the payment is confirmed, that the key of this order was replaced or is no longer active (or, for a service order, that it comes without a key), and to use the new key or write to the address on the receipt, instead of its old advice to refresh. The person who replaces a key gets the new one in that answer. Two cases keep the earlier behaviour: a key replaced before this change, and an order seen for the first time after its key was replaced (a key minted by the missed-webhook repair, below, carries no order id).

`findLinkedKey(email)` in `src/api/server.js` returns the account's linked key if it is active and usable (`validateApiKey`, which also refuses an exhausted credit pack), and otherwise nothing. It never falls back to a key the account linked earlier, because linking removed that one. A cancelled or used-up key keeps its link in the file but has no effect: the person is an ordinary free account, and the plan opens again if that same key becomes usable again. The search reads through `loadKeyStoreChecked`, the existing cache keyed by the file's time, size and inode; only a match goes on to `validateApiKey`, which reads the file afresh.

### Linking and unlinking

`POST /v1/auth/session` already accepts a key and starts a session. Two optional body fields are added:

- `linkTo: <email>` with a key: links the account when the caller's cookie is a sign-in session (not the owner's), its email is the one named, and the key is on a paid tier. The new session keeps the sign-in name and email, and the answer carries `linked: true`. If any of these fails the answer is 409 (an unknown, replaced or used-up key keeps its 401) with a reason, no cookie is set and the current session stays as it was. Naming the email stops a page left open in one tab from linking an account that signed in in another. The dashboard's key box sends it for a signed-in person. The key box on the home page does not, so a key pasted there opens one session, as before.
- `unlinkFrom: <email>`: takes the plan off the signed-in account when its email is the one named, and answers `linked: false`; otherwise 409.

The route answers 403 when the request carries an `Origin` header that is not this site (`isSameOriginCheckoutRequest`). A browser always sends that header on a cross-site POST, so another site cannot start a key session, link or unlink. Command-line callers send none.

### Following the link

`getPaidAuthSessionEntry` is what every route in `src/api/server.js` uses to authorize a browser session. (The owner's admin pages read the session file themselves, to recognise the owner and to list accounts. The owner's sign-in is not affected by links, and the signup count in `scripts/billing.js` only counts the entries.) For a sign-in session it now looks up the link on each read: linked gives a paid session for that key, not linked gives the person's own free session. So linking, unlinking, replacing, cancelling and running out of credits show at once in every open browser, and after a restart. `completeSsoSessionAndRedirect` therefore stores only who signed in. For an account with no usable link it still calls `resolvePaidEntitlementForEmail`, for two things only: to mint a missing key for a live Stripe subscription after a missed webhook, and to skip the new-signup mail for a known buyer. Owner sessions are unchanged.

A session started by a key alone ends when its key stops being active, and is not restored after a restart if its credits are used up. The session file stores a hash of the key (`keyHash`) and a restart restores exactly that key. A key-only session saved before this change has no `keyHash` and asks for the key once more. The live-updates stream (`GET /v1/events`), which was authorized only when opened, now checks its key or session before each message and closes when it no longer holds.

A machine approved from a paid session records the hash of the key that session used (`keyHash`, in the identity `syncIdentityFromSession` returns). `linkedDevice` then accepts its token on `/v1/sync/ingest`, `status`, `purge` and `/v1/team/*` only while that key is usable and, if a signed-in account approved it, while that account is linked to that same key. Otherwise the answer is the existing 401 that says to run the login command again. Tokens approved before this change have no `keyHash` and are refused once. Tokens of the owner and of teammates who joined with an invite code from a free sign-in name no customer and are not checked.

`resolveConnectorCaller` uses the linked key's identity, so what Claude saves appears on the paid dashboard. Without a link it keeps today's behaviour: the person's own store, with the plan level and credits of an active key whose receipt names their email. That spends the credits of that key, as today, and never opens its store. The connector looks the link up on each call, so when a link stops working, later saves go to the person's own store.

### What the person sees

`GET /v1/auth/session` gains `linkedPlan` and `unlinkedPlan`. `unlinkedPlan` is true for a free sign-in when an active paid key's receipt names this email. The dashboard then asks "Did you buy this plan?", says first that whoever bought it could read what is saved with its key, so to ignore it if it was someone else, and then where the buyer finds the key (the page after payment, or the mail sent then). The key box is open below it. When no receipt names the email, the text beside the key box says that anyone with the same key can read what is saved with it. With `linkedPlan` it says that the plan opens at every sign-in and that saves go to the plan's store, which anyone with its key can read, with a "Remove it from my sign-in" button. `/sync/link` tells an account with no linked plan to paste its key on the dashboard first.

### Purchases without a Stripe customer

`resolveStripeCustomerLedgerId` names a buyer who has no Stripe customer. It now derives the name from the checkout session id, and from the email only when there is no id, so each guest purchase has its own key. The page after payment and the webhook see the same session id and agree. Orders already fulfilled are found by their order id before any name is used, so earlier guest purchases keep their key. Credit packs bought through our own checkout always create a Stripe customer, so this concerns two fixed payment links.

### Activation marks

The command line reports the first command it ever blocks, so the dashboard can tick off setup. That call, `POST /v1/activation/first-block`, wrote the mark and the machine's install id to every key whose receipt named the same email. Called with a key, it now writes to that key and its customer only. Other places that copy the mark by email are left alone: they carry a date, not content.

## Alternatives

- **Link when a payment is started from a signed-in browser:** rejected in review. Whoever starts a payment can pass the payment page to someone else, so it does not show who pays or who receives the key.
- **Link when the page after payment opens in a signed-in browser:** the same weakness, since an address can be sent to someone.
- **Mail a confirmation link to the receipt address:** proves the address without a key, but it is a new customer email, which needs the owner's decision first. It could later call `linkKeyAccount` unchanged.
- **Keep the newest of several links per account:** rejected, because an account would fall back to an earlier plan's store when the newest key ran out.
- **Keep guest purchases merged by email:** a second purchase would return the first purchase's key.

## Files

- `scripts/billing.js`: `linkKeyAccount`, `rotateApiKey` (order ids stay), the guest name, two exports.
- `src/api/server.js`: `findLinkedKey`, `getPaidAuthSessionEntry` (the old body becomes `readAuthSessionEntry`), `persistPaidAuthSession`, `completeSsoSessionAndRedirect`, `resolveConnectorCaller`, `findPaidKeyForEmail` (cached read), `findKeyByHash`, `syncIdentityFromSession`, `linkedDevice` and its two callers, `handlePaidAuthSessionRoute` (now also given the site's origin), the texts of the page after payment and the connector's Approve page, `handleFirstBlockActivationRoute`, the `/v1/events` stream, the `/sync/link` text.
- `public/dashboard.html`: the two messages, the button, `linkTo` in the key box's request and its error.
- `tests/session-plan-link.test.js` (new, appended to `test:mcp-oauth-reviewer` in `package.json`); one case in `tests/mcp-oauth-sso.test.js`; `tests/public-landing.test.js` and `tests/team-rules.test.js` link their buyers; `tests/billing.test.js` expects an old order to reveal nothing after a key was replaced (it expected the replacement before).
- The reviews of this document under `docs/designs/reviews/2026-12-23-session-plan-link/`.
- `.changeset/session-plan-link.md` (patch). `tests/package-boundary.test.js` only if the npm package outgrows the size limit that test sets.
- File covered by the design-review policy (`config/design-review-policy.json`): `scripts/billing.js`.

## Detailed Implementation Plan

1. Tests first in `tests/session-plan-link.test.js`, with a fake identity provider and made-up people: an unlinked plan does not open and is named in `unlinkedPlan`, also after a restart; showing the key once links it and later sign-ins open it; the receipt can name any email; an open session follows linking, replacing and unlinking; an account whose linked pack ran out never opens an earlier plan; a key pasted without `linkTo` links nothing; a stale tab or a Free key gets 409 and keeps the sign-in; another site gets 403; replacing a key ends an open live-updates stream, links, key-only sessions, and machine tokens approved either way; an old order does not reveal a replacement; a session saved before this change comes back as the person's own; unlinking never rewrites an unreadable store; a first-block call leaves other records alone; two guest purchases do not share a key.
2. `scripts/billing.js`, then `src/api/server.js`, then `public/dashboard.html`.
3. Update the buyers in the two existing suites; add the linked-store case for the connector.
4. Run `node --test` on the billing, billing-webhook-email, api-server, public-landing, dashboard-html, team-rules, hosted-feedback-sync, hosted-sync-push, owner-admin, admin-board, hosted-tenant-isolation and license suites, then link, reload and unlink in a phone-width browser.

## Rollout and undo

It ships with the normal deploy. Stripe shows no active outside subscriber or trial on 2026-12-23, so nobody needs a notice. Any buyer signed in at that moment would see the key box once, key-only sessions paste the key once more, and approved machines run the login command once more. Undo is a revert: the previous version ignores the extra fields and opens plans by receipt email again at the next sign-in. It also restores saved paid sessions by customer, so a session of a replaced key would open the replacement; clear `auth-sessions.json`, and the customer entries under `devices` in `sync-devices.json`, when reverting.

## Risks and limits

- A key works for whoever holds it, as before, and so does the page after payment for whoever has its address, until the key is replaced (`/portal?session_id=` keeps opening Stripe's billing page for that address, as before). The dashboard says so to a signed-in person before it asks for a key.
- Replacing a key needs only the key, as before. If the wrong person replaces it first, the buyer no longer finds the new one on the page after payment and writes to support, who finds the customer's active key, replaces it and hands it over. The mail that delivers a key does not; adding a line there is suggested to the owner.
- When a link stops working, the connector keeps saving, to the person's own store, without saying so.
- A link follows the verified email. An address reassigned to another person takes the link with it, as it takes the account.
- A key minted by the missed-webhook repair is not shown or mailed by it. The buyer gets it from the page after payment or from support.
- After linking, what the connector saved earlier in the person's own store stays there and does not appear on the paid dashboard.
- A teammate, or a pilot team owner granted by email, who later links a plan of their own is then known to the team feature as that plan's customer and has to join again.

## Accepted trade-offs

- A link to a cancelled or used-up key has no button to remove it; linking another key replaces it.
- A guest who buys credits twice through a fixed payment link holds two keys, and an account can link one of them.
- After a key is replaced, its owner links the new key once and approves machines again. Someone who replaces a key and loses the new one writes to support.

<!-- design-review
verdict: GO
doc_sha256: 0568a9b4efe37545e1aaf894b4d150917e1142053dd15221abef756f2c579b5c
author_run: cd153222-0b88-4ec6-88e8-65b24a7b51ce
stamped_at: 2026-12-23T17:18:17Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-session-plan-link/comprehension.md
report_sha256 comprehension: e7c450c9f4b38a1be9fdc8313dd606bdf56e01536972978b9a1b293d73e1d9ca
review adversarial: docs/designs/reviews/2026-12-23-session-plan-link/adversarial.md
report_sha256 adversarial: c50138f6ddabf0b703132819cdf55d270f91bacc13b2140ab3791c201487e613
review readiness: docs/designs/reviews/2026-12-23-session-plan-link/readiness.md
report_sha256 readiness: f640160ea432cfe73a13e4af464be2050891c8bc6f5d16e6eb683ff77574663d
-->
