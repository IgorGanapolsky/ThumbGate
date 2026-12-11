# Alibaba Cloud ESA newsletter vs ThumbGate: gap list (11 Dec 2026)

What the source is: `ali.pdf` is a printed Gmail copy of a vendor marketing newsletter from Alibaba Cloud (sent 11 Dec 2026), announcing prepaid "Resource Plans" for its Edge Security Acceleration (ESA) service and that its edge nodes use the hybrid post-quantum key exchange X25519MLKEM768 by default. It is a product advertisement, not a person's writing. Its claims about the NSA, CISA and tech companies are the vendor's own and are not verified here. Ideas and patterns only; nothing copied.

| Idea | In the newsletter | ThumbGate today | Borrow cost | Expected effect |
|---|---|---|---|---|
| 1. Say what is never billed | "Blocked attack traffic is never billed" removes the fear that protection costs more the more it works | pricing is per developer or seat with no per-block charge, but the pricing page never says so | one sentence. **Shipped in this PR** | lowers the "will this meter me" objection at checkout |
| 2. Ride a news hook with a concrete claim | opens on this week's quantum-deadline news, then "already done, zero configuration" | `/learn/post-quantum-signed-agent-receipts` exists; no timely post | small: one post, no code | traffic to an existing page. Caveat below |
| 3. Prepaid bundles that beat pay-as-you-go | prepaid packages at up to 40-50 percent off | yearly $149 vs $12/month saves $79, already stated on pricing | none | already covered |
| 4. Two-button choice ("Choose a plan" / "Resource package") | pick by how you buy | Free, Pro, Team shown side by side | none | skip |
| 5. "On by default, zero configuration" | headline of the security claim | plugin install runs the full gate set from the first call; stated in release notes | none | already covered |

## Honest caveat on idea 2

The quantum worry in the newsletter is about recorded encrypted traffic being decrypted later. ThumbGate's post-quantum feature is signed receipts, which are signatures (integrity), not encryption. A post must say that plainly and must not claim ThumbGate protects against "harvest now, decrypt later". Opt-in status of the signing must also be stated.

## Ranked

1. Shipped: the "a block is never billed" line on `/pricing`.
2. Next, content only: a short post on signed receipts with the honest caveat above.
