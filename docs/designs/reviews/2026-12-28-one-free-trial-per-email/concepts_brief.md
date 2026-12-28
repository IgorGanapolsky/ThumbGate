# Concepts brief: one free trial per email address

Written in an autonomous run; assumptions are answered from the repository.

- Problem: PR #7010 lets a Pro trial start with no card. Team already did. Nothing limits repeats, so one address can keep collecting trial keys.
- Goal: one free trial per email address, with obvious variants of an address counted as the same.
- Constraints: no new personal data; no Stripe settings, price or secret changes; small change.
- Assumption: "one trial per email" means one across Pro and Team, taken literally.
- Assumption: a refused buyer must still be able to pay, or the limit loses sales.
- Out of scope: stopping someone who uses a second address. There is no email verification.
