# Design review covers the security baseline

## Problem

On the base branch (`main`), `config/design-review-policy.json` lists the files that count as gate logic and
`scripts/security-baseline.js` is not one of them, although it holds blocking and approval rules that run on every
tool call. A large change to it can merge with no design review. This branch already contains the two edits below.

## Plan

Add the exact path `scripts/security-baseline.js` to `areas.gate-logic`. When the protected lines changed in one
pull request (added plus deleted, summed over all protected files) reach `minChangedLines` (20), that change then
needs a design document with three independent reviews (comprehension, adversarial, readiness) and a GO stamp,
linked by a `Design-Doc:` line. Add one assertion to `tests/design-review-gate.test.js` that the path belongs to
`gate-logic`. Nothing else in the policy changes.

## Detailed Implementation Plan

- One line in `config/design-review-policy.json`, after `scripts/self-protection.js`.
- One `areasFor` assertion in `tests/design-review-gate.test.js`.
- The `design-review` workflow reads the policy from the base branch. It applies the new rule when it next runs on
  a pull request (opened, pushed, reopened, edited or marked ready). An open pull request that already passed keeps
  its result until then; the run on `main` after its merge would flag it.
- The policy file is under `zeroThreshold`, so this change needs this design and its reviews, and so would a revert:
  a revert adds a short design of its own.

## Risks & Limits

- Changes under 20 protected lines still need no design review, and a few lines can weaken a rule. Tests, the ship
  gate's test run and pull request review remain the check on those.
- Open pull requests that already passed are only caught after merge, as above.
- Larger fixes to this file take longer to land.
- Other rule files outside the list are not audited here.

## Accepted trade-offs

- The run on `main` flags a missed pull request only when the merge starts a push workflow; a merge made with the
  workflow token does not. So after this merges, the author lists open pull requests that change the file and asks
  for a new push on each, which is the reliable way to apply the new rule.
- The added assertion checks the path's area, not that the file exists; rules moved to another file would need that
  file added.
- There is no label or urgent route around the review: a large fix for a rule that wrongly blocks waits for it.
- A revert needs its own short design with all three reviews and a GO stamp.

## Alternatives

- A wildcard such as `scripts/security*.js`: would cover any future script with that prefix whether or not it
  decides what is blocked. Rejected.
- Add the path to `zeroThreshold`: every one-line fix would need three reviews. Rejected.
- Leave it: relies on a pull request reviewer noticing the gap each time.

## Files

- `config/design-review-policy.json`
- `tests/design-review-gate.test.js`
