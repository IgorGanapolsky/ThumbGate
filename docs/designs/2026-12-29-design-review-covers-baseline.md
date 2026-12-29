# Design review covers the security baseline

## Problem

`config/design-review-policy.json` lists the files that count as gate logic. `scripts/security-baseline.js` holds
blocking and approval rules that run on every tool call, but it is not on the list, so a large change to it can
merge with no design review.

## Plan

Add the exact path `scripts/security-baseline.js` to `areas.gate-logic`. A change of `minChangedLines` (20) or
more to it then needs a reviewed design document, like a change to `scripts/gates-engine.js`. Add one assertion to
`tests/design-review-gate.test.js`. Nothing else in the policy changes.

## Detailed Implementation Plan

- One line in `config/design-review-policy.json`, after `scripts/self-protection.js`.
- One `areasFor` assertion in `tests/design-review-gate.test.js`.
- The `design-review` workflow reads the policy from the base branch, so the new rule applies to pull requests
  checked after this one merges, including ones already open that change the file.
- Rollback: revert the merge commit (itself a policy change that needs a design).

## Alternatives

- A wildcard such as `scripts/security*.js`: would also pull in files that do not decide what is blocked. Rejected.
- Add the path to `zeroThreshold`: every one-line fix would need three reviews. Rejected.
- Leave it: relies on an automated reviewer noticing.

## Accepted trade-offs

- Larger fixes to this file take longer to land.
- Other rule files outside the list are not audited here.

## Files

- `config/design-review-policy.json`
- `tests/design-review-gate.test.js`
