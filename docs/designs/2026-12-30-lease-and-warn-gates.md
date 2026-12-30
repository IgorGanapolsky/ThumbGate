# Allow force-with-lease on feature branches, warn on two new risky actions

## Problem

Two things in the default gates, found by probing release 1.107.2 and Dec 2026 incident reports.

1. `git push --force-with-lease origin my-feature` is hard-denied by the `force-push` gate in `config/gates/default.json`. Its pattern `--force` has no word boundary, so it also matches `--force-with-lease`. The lease form refuses to overwrite commits the pusher has not seen, and is what most tools recommend instead of a plain force. A person who rebases a feature branch is blocked with no way forward but a terminal. Industry agents handle unrequested force pushes with a classifier, not a flat deny.
2. Two actions seen in Dec 2026 incident write-ups pass with no signal: an agent creating agent-instruction files under `.cursor/rules/`, `.windsurf/rules/` or `.github/copilot-instructions.md` (a worm planted `.cursor/rules` files), and `gh secret set` / `gh variable set`.

## Proposed design

| Change | Behavior | Stays the same |
| --- | --- | --- |
| `force-push` pattern: `--force` no longer matches `--force-with-lease` or `--force-if-includes` | Lease pushes are not denied by this declarative gate. | Plain `--force`, `-f`, `-fu`, any `--force` that appears together with a lease flag, and `+refspec` pushes stay denied. The security baseline (`scripts/security-baseline.js`) already asks for a person when a lease push targets main, master, trunk or has no refspec, and denies `+refspec`. `protected-branch-push` still denies pushes to protected branches. |
| New gate `agent-instruction-file-write` (warn) on Write/Edit of `.cursor/rules/*`, `.windsurf/rules/*`, `.github/copilot-instructions.md` | Warns, never blocks. | AGENTS.md, CLAUDE.md and GEMINI.md are not matched, because agents edit them every day and a warning would be noise. |
| New gate `gh-secret-variable-set` (warn) on Bash `gh secret set` and `gh variable set` | Warns, never blocks. | `gh secret delete` keeps its existing ask in the baseline. |

Order of evidence: the lease pattern uses a negative lookahead so any `--force` token not followed by `-with-lease` or `-if-includes` still matches, even when a lease flag is also present.

## Alternatives

- Keep denying all force variants. Rejected: it is a known false block and teaches people to switch ThumbGate off.
- Move the lease decision wholly into the baseline and delete the declarative match. Rejected: the declarative gate is the one thumbs-down rules and profiles build on, and its removal is a larger change.
- Make lease pushes ask everywhere. Rejected for now: asking on every feature-branch lease push recreates the friction; the baseline already asks where it matters (default branch or no refspec).
- Warn on AGENTS.md and CLAUDE.md edits. Rejected: too noisy.
- Make the two new gates ask. Rejected: first rollout stays a warning, per the rule to keep false blocks low.

## Files

1. `config/gates/default.json` (protected gate-logic path): edit the `force-push` pattern; add the two warn gates.
2. `tests/default-gates-lease-and-warns.test.js` (new): evaluates the declarative gates and the baseline together for the cases below.
3. `package.json`: list the new test file in the test script that matches the existing parity test.
4. `.changeset/lease-and-warn-gates.md`: patch changeset.

Test cases. Must still deny: plain force, `-f`, `-fu`, `--force --force-with-lease`, `--force-with-lease --force`, `+main`, force push to main. Must ask (baseline): lease to main, lease with no refspec. Must pass: lease to `my-feature`, `--force-if-includes` with lease to a feature branch. Must warn: write to `.cursor/rules/x.mdc`, `gh secret set X`. Must stay silent: edit of AGENTS.md, `gh secret list`.

Verification before ship: run `npm run test:security-baseline`, the hard-block corpus test, and probe the built release with `gate-check` JSON in a project initialised with `thumbgate init --agent claude-code`. Hold the release until a person has seen the lease push pass on a feature branch and ask on main.
