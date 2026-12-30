# Ship gate: block AI, chat, npm and JWT secrets in added lines

Status: implemented on the branch with this doc, 2026-12-14; merges only with a GO stamp.

## Problem

`.github/workflows/ship-gate.yml` runs `scripts/ship-policy.js`, which scans the added lines of every changed file in a pull request against `riskyPatterns` in `config/ship-policy.json`. A pattern with `severity: "block"` makes the verdict `human`: the ship gate will not auto-merge the pull request and the reason is shown in the sticky review comment (the single comment the gate edits in place on each run). `human` is not a hard hold: a person or the owning agent must act, but `ownerApprovedHead` is ignored when a block finding exists (`hardBlock` in `scripts/ship-policy.js`). Owner approval of the head commit does not override a secret finding (covered by the existing test "secrets and --no-verify in added lines block").

Today the block patterns cover AWS access keys, live Stripe keys, private key headers and GitHub tokens. They do not cover the credentials an AI coding agent is most likely to paste into code or a test: Anthropic and OpenAI keys, Slack tokens, npm tokens, Google API keys and signed JWTs. A merged pull request that carries one of these cannot be fixed by reverting it, because the key is already in history and has to be rotated.

## Goals and non-goals

- Goal: a pull request that adds a scanned line containing one of those credential formats is held for a person, the same as an AWS key.
- Goal: low noise: only pull requests that add a token-shaped string are affected (measured, below).
- Non-goal: changing how patterns are applied (`scanFiles`), the runtime `secret-exfiltration` gate or `scripts/secret-scanner.js`.
- Non-goal: a warning for interpolated shell calls (see Alternatives).

## Plan

Add two entries to `riskyPatterns`, placed before the `no-verify` entry, both `severity: "block"`. Regexes are JavaScript `RegExp` source strings, tested against each added line; in `config/ship-policy.json` every backslash is doubled.

1. `ai-chat-token` (covers Anthropic, OpenAI, Slack, npm and Google keys; the id is kept short): `\b(sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj-)?[A-Za-z0-9_-]{32,}|xox[abprs]-[A-Za-z0-9-]{20,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35})`. Message: "Looks like an Anthropic, OpenAI, Slack, npm or Google API key." The leading `\b` stops matches where `sk-` is glued to a word character, as in `disk-image` or `risk-register`. A hyphen is a word boundary, so `task-sk-x` is not stopped by `\b`; the 32-character floor is what keeps short slugs and placeholders such as `sk-test` from matching.
2. `jwt`: `\beyJ[A-Za-z0-9_-]{10,2048}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,2048}`. Message: "Looks like a signed JWT." Three base64url segments, each capped at 2048 characters so a hostile line cannot cause quadratic backtracking; header and payload both start with the encoding of `{"`. An unsigned token with an empty third segment is not matched.

Add one test to `tests/ship-policy.test.js` asserting that each of seven sample strings (Anthropic, OpenAI project key, Slack, npm, JWT, Google, legacy 48-character OpenAI) yields verdict `human` with a reason naming an API key or JWT, and that a prose line mentioning `task-sk-learning`, `sk-short` and `disk-image` stays `auto`. Samples are built by string concatenation so GitHub secret scanning does not flag the test file; the gate itself skips that file via `scanExcludePaths`. Add `.changeset/ship-gate-token-patterns.md` with package `thumbgate`, bump `patch`, and one sentence saying the ship gate now blocks these key types and JWTs in added lines. The test is named "AI, chat, npm and JWT secrets in added lines block like an AWS key".

Measured before this design: the two patterns were run over every added line of non-merge commits since 2026-10-01 in every path the gate scans (all files except `**/*.md`, `package-lock.json` and the paths in `scanExcludePaths`), 743,654 lines, via `git log -p` piped to a regex test. `ai-chat-token` matched 14 added lines: one in `scripts/autonomous-reliability-explorer.js` and the rest in test files and one test fixture JSON (secret-handling tests that use token-shaped fixtures); `jwt` matched one line in `tests/silent-failure-cluster.test.js`. So a pull request that adds a token-shaped fixture will be held: about 15 lines across three months, and each hold costs one human look. Existing lines are never rescanned; only added lines count.

## Alternatives

- **Warn instead of block.** Rejected: a warning does not stop an auto-merge, and a pasted key cannot be reverted away.
- **Reuse `scripts/secret-scanner.js` inside the ship gate.** Better coverage in one place, but it changes `scanFiles` and the gate's runtime cost and error surface. A separate change if wanted; this change is data only.
- **A warn pattern for interpolated `exec(`/`execSync(` (injection).** Measured 18 matches over the same lines, nearly all controlled CLI values. Rejected as noise.
- **Entropy-based detection.** Rejected: more false positives on hashes and ids, and harder to explain in a sticky comment.

## Risks

- A legitimate fixture that contains a real-looking token will hold its pull request, and approval does not override it. Mitigation: write fixtures by concatenation (as `tests/ship-policy.test.js` already does for AWS keys) or put the file under `scanExcludePaths`, which a person edits.
- Patterns can drift from provider formats. The patterns are data in one file, so a miss is a one-line addition.
- `sk-` followed by 32+ URL-safe characters could match a non-secret identifier. The 743,654-line measurement above found only fixtures, no production identifier; the cost of a false hold is one human look.

## Accepted trade-offs

- **Detective, not preventive.** By the time a pull request exists the key is already on the remote branch. The gate stops the merge, not the push, so a finding means the key must be rotated, not just removed from the diff. The block message says "looks like" and does not echo the matched text. The runtime `secret-exfiltration` gate remains the preventive layer.
- **Agents.** `human` is also the verdict `needs-igor` pull requests get, which the agent may merge once green. For a pull request whose reasons include one of these two findings, the agent does not merge until the string is confirmed a fixture or the key is rotated. This is a working rule, not new code.
- **This pull request is itself `human`** because `config/ship-policy.json` is in the policy's human-review paths; the agent merges it once the design-review check and CI are green.
- **Existing scan gaps remain.** `scanFiles` reads `file.patch`, which GitHub omits for very large or binary diffs, and `addedLines` drops an added line that itself starts with `++`. Neither is changed here (non-goal); a follow-up should make a text file with no patch return `human`.
- **Coverage is by prefix.** Not covered: Slack `xapp-`/`xoxe-`, GitHub `github_pat_`, Hugging Face `hf_`, Stripe `rk_`/`whsec_`, tokens glued to a word character, unsigned JWTs. Adding one is a one-line change to the same entry.
- Secrets in markdown are not caught (existing behaviour: `**/*.md` is in `scanExcludePaths`).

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

<!-- design-review
verdict: GO
doc_sha256: 58486d42d96b82af8914afa990f45a6bddd74ec05b8eb394748a7ed937367746
author_run: session_01XTbxEXGpMETUTwJBB9xxkE
stamped_at: 2026-12-14T20:40:06Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-ship-gate-token-patterns/comprehension.md
report_sha256 comprehension: f4f5fec594d590432b3d61c6d11e30777aaf74336964457e7b6fe44375d55686
review adversarial: docs/designs/reviews/2026-12-14-ship-gate-token-patterns/adversarial.md
report_sha256 adversarial: a5c4e8d1f10a183120a8f8e363093f69444815d68daca699ef9575bdcac8b9d2
review readiness: docs/designs/reviews/2026-12-14-ship-gate-token-patterns/readiness.md
report_sha256 readiness: bf624ab4df3a53a6c93943813d7c694390f2cd5cf94e0ace7a3cccf516ed0bc8
-->
