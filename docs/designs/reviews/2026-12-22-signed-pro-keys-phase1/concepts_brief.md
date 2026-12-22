# Concepts brief: signed Pro keys, phase 1

Goal: a cancelled Pro or trial buyer loses local Pro within 7 days, with no change for existing installs and enforcement off.
Assumptions (answered from the repo, no human present): 0 paying customers; verifier and a public key already ship; Railway has no signing key and only the owner can set one; local Pro is decided in several places (isPaidPro accepts any THUMBGATE_API_KEY); coordinator approved changing isPaidPro only for marker keys and building with a throwaway key.
Decision: a key-prefix marker (tg_s_) on newly issued subscription keys, issued only when signing is configured; a marker key is Pro only with a valid signed 7-day token; pull-based refresh route; renewal from sessionStart. No client state machine, no webhook change.
Why this replaces the earlier design: four review rounds on a bound/revoked state machine plus a subscription.updated handler found lockout risks (unpaid/paused recovery, rotated keys, store loss) and a hot-path trigger with no home.
Out of scope: enforcement switch-on, Railway secret, exp ceiling in steps 1 and 3.
