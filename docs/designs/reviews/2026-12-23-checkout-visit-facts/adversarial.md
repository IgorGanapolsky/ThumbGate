---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-checkout-visit-facts.md
doc_sha256: 58c02c5f0193fd14e98498a1c07f24c52061cb9d97a6ddc84be631cd27bed2fd
reviewer_run: a4be00f8ce8a7708f
verdict: GO
blockers: 0
---

Three rounds, each a new subagent running the vendored `design_critic.md` persona. The front matter is round 3's. Rounds 1 and 2 were NO-GO; their findings are kept below with how each was handled.

## Round 1 (run a8943db2484a9a4c9, text 294004f8d745382ea868b3929d2b6469e6779ef066f2664cb2cb5b48b50c19ba): NO-GO, 1 Blocker

- **Blocker B1. The facts leave for OpenAI inside the click token.** The token is signed, not encrypted, and `tgOaiCheckoutStarted(data.token)` passes it whole to the OpenAI pixel as `event_id` for visitors who tapped Allow. *Resolved:* the facts are encrypted inside the token (Plan step 2).
- **Major M1. Label order demotes known AI agents** (`ipClass` agent would become `automated` and vanish from the owner's list). *Resolved:* the full order is stated and tested.
- **Major M2. Automated checkouts vanish from the owner's table without the page saying so.** *Resolved:* the note in `public/admin.html` changes, and it is an accepted trade-off.
- **Major M3. Paid agent checkouts drop out of the "real" paid count.** *Resolved:* completed sessions skip the new bucket rule.
- **Major M4. "Reads of Stripe metadata after payment go through fixed field lists" is not true of every read** (`billing.js:2427` and `:2733` copy it in memory). *Resolved:* the sentence names both and a webhook test is planned.
- **Major M5. Goals, Non-goals, Risks and a success measure are missing.** *Resolved:* added, with a date and a number for the Turnstile decision.
- **Nit N1.** Return `navigator.webdriver` only when it is a boolean. *Resolved.* **Nit N2.** Privacy page date and the data flow map. *Resolved.*

## Round 2 (run a8920277737d405b1, text 591e93ea34c2268c9aa2ea8af56fd06c1d3573f9e500e4ac6a46f3a499f1a503): NO-GO, 1 Blocker

- **Blocker B1. The longer token is cut off by `site-funnel.js` at 512 characters**, which would fail one-click checkout for opted-out visitors on six pages (longest measured token 544; today 323). *Resolved:* the facts are packed into seven characters and `click_token` is exempt from the cut; a length test is planned.
- **Major M1. The readable token is also written into pages where Clarity and Orion session replay run.** Whether either stores hidden inputs was not verified. *Resolved:* same encryption.
- **Nit N1.** A completed free trial or free order is treated as unpaid. *Resolved:* the rule uses `status` `complete`. **Nit N2.** The success measure does not match the fact it uses and has no minimum sample. *Resolved.* **Nit N3.** Add the length test to `tests/site-funnel.test.js`. *Resolved.*

## Round 3 (run a4be00f8ce8a7708f): GO, 0 Blockers

The reviewer found both earlier Blockers resolved: a random 12-byte nonce plus four zero bytes is a sound CTR iv, the outer HMAC is checked before any claim is read, the ciphertext length does not reveal an opt-out, and the longest token becomes 343 characters, or about 626 at the accepted maximum, which no remaining path cuts.

- **Major M1. A completed no-charge order is still labelled a bot on the owner page, and the spec contradicts itself about it.** Only `classifySession` had the completed-session exemption. *Resolved:* the two new `automated` label rules skip completed sessions; tests are listed.
- **Nit N1.** `readVisitFacts` with no `visit` would lose the header facts. *Resolved:* a missing `visit` is treated as empty. **Nit N2.** The measure drops the fast-click rows. *Resolved:* they are included. **Nit N3.** "Closes all of these at once" is slightly too strong, since the request body is plain text. *Resolved:* wording limited to the token, and the rest is an accepted trade-off.
