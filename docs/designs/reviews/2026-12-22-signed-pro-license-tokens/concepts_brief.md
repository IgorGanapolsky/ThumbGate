# Concepts brief: signed Pro license tokens

Goal: a cancelled Pro subscription or trial loses local Pro within one token lifetime, without breaking existing installs.
Assumptions (answered by the Elephant from the repo, no human available): 0 paying customers so legacy keys are owner/test only; verifier and public key already ship; Railway has no private key yet and only the owner can paste it; enforcement default stays off; PR 6779 stays open until this lands.
Decisions: 7-day tokens refreshed on demand from the hosted key store flag; token-bound expiry locally; no new webhook handlers; rotation by shipping public keys first.
Out of scope: flipping enforcement, Railway secret setup, price changes.
