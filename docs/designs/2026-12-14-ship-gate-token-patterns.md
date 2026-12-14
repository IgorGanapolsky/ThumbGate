# Ship gate: block AI, chat, npm and JWT secrets in added lines

Status: proposed, 2026-12-14. Ready to build after review.

## Problem

`.github/workflows/ship-gate.yml` runs `scripts/ship-policy.js`, which scans the added lines of every changed file in a pull request against `riskyPatterns` in `config/ship-policy.json`. A pattern with `severity: "block"` makes the verdict `human`: the pull request does not auto-merge and the reason is shown in the sticky review comment. Owner approval of the head commit does not override a secret finding (covered by the existing test "secrets and --no-verify in added lines block").

Today the block patterns cover AWS access keys, live Stripe keys, private key headers and GitHub tokens. They do not cover the credentials an AI coding agent is most likely to paste into code or a test: Anthropic and OpenAI keys, Slack tokens, npm tokens, Google API keys and signed JWTs. A merged pull request that carries one of these cannot be fixed by reverting it, because the key is already in history and has to be rotated.

## Goals and non-goals

- Goal: a pull request that adds a line containing one of those credential formats is held for a person, the same as an AWS key.
- Goal: no new holds on the code already in the repository (measured, below).
- Non-goal: changing how patterns are applied (`scanFiles`), the runtime `secret-exfiltration` gate or `scripts/secret-scanner.js`.
- Non-goal: a warning for interpolated shell calls (see Alternatives).

## Plan

Add two entries to `riskyPatterns`, placed before the `no-verify` entry, both `severity: "block"`. Regexes are JavaScript `RegExp` source strings, tested against each added line.

1. `ai-chat-token`: `\b(sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj-)?[A-Za-z0-9_-]{32,}|xox[abprs]-[A-Za-z0-9-]{20,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35})`. Message: "Looks like an Anthropic, OpenAI, Slack, npm or Google API key." The leading `\b` stops matches inside words such as `task-` or `disk-`, and the length floors stop short placeholders such as `sk-test`.
2. `jwt`: `\beyJ[A-Za-z0-9_-]{10,2048}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,2048}`. Message: "Looks like a signed JWT." Three base64url segments with a header and payload that both start with the encoding of `{"`.

Add one test to `tests/ship-policy.test.js` asserting that each of five sample strings (built by string concatenation so this repository's own scans do not see a literal token) yields verdict `human`, and that a prose line mentioning `task-sk-learning and sk-short` stays `auto`. Add `.changeset/ship-gate-token-patterns.md` (patch).

Measured before this design: the patterns were run over the added lines of non-merge commits since 2026-10-01 touching `scripts`, `bin`, `adapters`, `src`, `workers`, `config` and `.github` (391,328 lines). `ai-chat-token` matched once, a fixture string inside a hook test; `jwt` matched zero times.

## Alternatives

- **Warn instead of block.** Rejected: a warning does not stop an auto-merge, and a pasted key cannot be reverted away.
- **Reuse `scripts/secret-scanner.js` inside the ship gate.** Better coverage in one place, but it changes `scanFiles` and the gate's runtime cost and error surface. A separate change if wanted; this change is data only.
- **A warn pattern for interpolated `exec(`/`execSync(` (injection).** Measured 18 matches over the same lines, nearly all controlled CLI values. Rejected as noise.
- **Entropy-based detection.** Rejected: more false positives on hashes and ids, and harder to explain in a sticky comment.

## Risks

- A legitimate fixture that contains a real-looking token will hold its pull request, and approval does not override it. Mitigation: write fixtures by concatenation (as `tests/ship-policy.test.js` already does for AWS keys) or put the file under `scanExcludePaths`, which a person edits.
- Patterns can drift from provider formats. The patterns are data in one file, so a miss is a one-line addition.
- `sk-` followed by 32+ URL-safe characters could match a non-secret identifier. None was found in 391,328 lines; the cost of a false hold is one human look.

## Accepted trade-offs

- Coverage is by prefix, so a provider that changes its prefix is missed until the pattern is updated.
- Only added lines in non-excluded paths are scanned; secrets in markdown are not caught here (existing behaviour, `**/*.md` is in `scanExcludePaths`).

## Files

- `config/ship-policy.json`: two entries added to `riskyPatterns` (12 lines).
- `tests/ship-policy.test.js`: one new test.
- `.changeset/ship-gate-token-patterns.md`: release note.

## Detailed Implementation Plan

1. In `config/ship-policy.json`, insert the two objects (`id`, `severity`, `regex`, `message`) immediately before the object with `"id": "no-verify"`. Backslashes in the regex strings are doubled for JSON.
2. In `tests/ship-policy.test.js`, add the test before "drafts and do-not-merge are held", building each token from concatenated pieces and asserting `evaluatePr(routinePr, [file with the line, file('tests/x.test.js')], policy).verdict === 'human'`; assert the prose line yields `auto`.
3. Add the changeset.
4. Verify: `node --test tests/ship-policy.test.js` passes (30 tests, the new one included); ship-gate on the pull request shows `policy` green and the design-review check green.
5. Rollback: remove the two objects; no data, schema or runtime state depends on them.
