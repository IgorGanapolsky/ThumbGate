# Gates engine: remove polynomial regexes flagged by CodeQL

Status: proposed, 2026-12-01. Part of the code-scanning cleanup (open alerts went from 55 to 28 after #5525; this change covers the `js/polynomial-redos` alerts in `scripts/gates-engine.js`).

## Problem

CodeQL's `js/polynomial-redos` rule flags regexes whose run time can grow with the square (or worse) of the input length when the regex is run on text an attacker or a runaway agent controls. `scripts/gates-engine.js` runs on every PreToolUse hook call, and the text it scans is the agent's own Bash command, which can be megabytes long (a heredoc, a pasted file). A slow regex there stalls every tool call, and a hook that times out fails open for some hosts.

The fresh CodeQL scan on `main` (after #5525) lists these patterns in `scripts/gates-engine.js`:

1. `PR_THREAD_CHECKPOINT_RE` and the push check in `isProtectedBranchPush`: `(?:\S+=\S*\s+)*` (env-var prefixes such as `FOO=1 git push`). `\S+` and `\S*` can both take the `=` and the text around it, so a long run of `a=a=a=...` is split many ways before the match fails.
2. The command splits in `shouldQuietMissingTaskScope` and `isProtectedBranchPush`: `split(/\s*(?:&&|\|\||;)\s*/)`. A long run of spaces with no operator is tried from every start position.
3. `isNotesOnlyWrite`: `heredoc[4].replace(/\n+$/, '')`. A long run of newlines that is not at the end is retried from every position.
4. `SHELL_ASSIGN_RE`: `[;&|\n(]\s*` can consume newlines that the `\n` alternative also starts on.
5. `isPlainHttpRead`: `(?:^|\s)(?:-[a-zA-Z]*I[a-zA-Z]*|...)(?:\s|$)` for curl's HEAD flags.
6. `bashSettingsEditKeepsGuard`: three regexes (the quoted jq filter after optional `-flags`, the "plain assignments only" filter check with a repeated group, and `\S*\.claude\/settings(?:\.local)?\.json` with `/g`).

## Goals and non-goals

- Goal: every scan above runs in linear time on any input.
- Goal: no change in what any gate allows, warns on or blocks. Each replacement returns the same result as the regex it replaces, except where noted under Plan item 1.
- Non-goal: the other open alerts (CSP checks in tests, a Math.random finding). They are dismissed separately with reasons.

## Plan

1. **Env-var prefixes.** Change `(?:\S+=\S*\s+)*` to `(?:[^=\s]+=\S*\s+)*` in both places. The name part can no longer contain `=`, so each prefix word splits exactly one way. Every real assignment (`NAME=value`, `NAME=a=b`) still matches. The one difference: a word that starts with `=` (`==x git push`) no longer counts as a prefix. Bash runs such a word as a command, not an assignment, so `git push` would not run either; matching less there is more accurate.
2. **Command splits.** Split on the bare operators (`/&&|\|\||;/`, plus `\n` in `isProtectedBranchPush`) and trim each part. `isProtectedBranchPush` already trims each part before matching, and `shouldQuietMissingTaskScope` trims and drops empty parts, so the parts are the same.
3. **Trailing newlines.** Replace `.replace(/\n+$/, '')` with a small `trimTrailingNewlines()` loop that walks back from the end.
4. **`SHELL_ASSIGN_RE`.** Change `[;&|\n(]\s*` to `[;&|\n(][^\S\n]*`. Whitespace after a separator can no longer include a newline; a newline is matched by the `\n` alternative itself, so `;\n FOO=1` still finds `FOO`.
5. **curl HEAD flags.** Split the first command on whitespace and test each word: a short-flag cluster containing `I` (`/^-[a-zA-Z]+$/` and includes `I`), `--head` or `--spider`. Same words as the old regex.
6. **jq settings edit.** Move the three scans to a new module `scripts/shell-text-scan.js` with three functions:
   - `jqFilterOf(text)`: finds each `jq` + whitespace (same anchor as before), skips `-flags ` with a sticky regex, then takes the text up to the matching closing quote with `indexOf`. Returns the first filter found, as the old `match(...)[2]` did.
   - `isPlainAssignmentFilter(filter)`: matches one `.<key> = <value>` piece at a time with a sticky regex (`/\s*\.[A-Za-z_][\w.]*\s*\|?=[^{}|;]*/y`), requiring a `|` between pieces and the end of the string after the last one.
   - `settingsPathsIn(text)`: for each whitespace-separated word, the text up to the end of its last `.claude/settings.json` or `.claude/settings.local.json`. That is what the greedy `\S*` with `/g` returned.

   `bashSettingsEditKeepsGuard` calls the three functions instead of the regexes; the rest of the function is unchanged.

The module lives outside `gates-engine.js` so it can be tested on its own against the old regexes.

## Alternatives

- **Cap the input length** (scan only the first N KB). Rejected: the gates must see the whole command. A cap is exactly the fail-open bug Codex flagged in #5525 (a delete hidden after a long prefix).
- **Dismiss the alerts as "won't fix".** Rejected: the input is agent-controlled and the hook runs on every tool call, so the slowdown is real, not theoretical.
- **Use the `re2` package** (linear-time regex engine). Rejected: a native dependency in the hook hot path and in every install, for a handful of patterns that are simple to rewrite.

## Risks

- A rewrite could change a gate decision. Mitigation: `tests/shell-text-scan.test.js` compares the three new functions with the old regexes on real commands and on 20,000 generated inputs (a fixed-seed generator built from the tokens that matter: `jq`, quotes, flags, `=`, `|=`, `|`, `;`, braces, newlines, settings paths); a local run of 300,000 random inputs found no difference. The existing gate suites (`gates-engine`, `gate-mask-pending-pr-thread`, `self-protect-*`, `hook-self-protection`, `pr-discipline-gates`, `sandbox-escape-gates`, `gate-golden-set`, `gate-evasion-matrix`, `learned-delete-reworded`) pass unchanged.
- Plan item 1 changes behaviour for words that begin with `=`. That is not a shell assignment, so no real push is missed.
- CodeQL may still flag a rewritten pattern. The follow-up rescan will show it; it is then fixed or dismissed with a reason in the next hourly run.

## Files

- `scripts/gates-engine.js`: the six changes above (adds one `require`).
- `scripts/shell-text-scan.js`: new module with `jqFilterOf`, `isPlainAssignmentFilter`, `settingsPathsIn`.
- `tests/shell-text-scan.test.js`: equivalence tests against the old regexes and a timing test on adversarial input.
- Same PR, not gate logic: `scripts/delete-equivalence.js` (PY_RM_LIST's optional first argument can no longer start with whitespace, and the quoted-argument regex becomes a one-pass `quotedStrings()` scanner), `workers/clairic-extract/index.js` (no error detail in the 502 response), `scripts/docs-drift-check.js` (full regex escaping, script/style stripping, `&amp;` decoded last), `tests/install-listing-versions.test.js` and `tests/advisory-hosts-honesty.test.js` (CodeQL fixes in test helpers).

## Detailed Implementation Plan

1. Add `scripts/shell-text-scan.js` as described in Plan item 6 and export the three functions.
2. In `scripts/gates-engine.js`: add `const { jqFilterOf, isPlainAssignmentFilter, settingsPathsIn } = require('./shell-text-scan');` after the `project-identity` require; apply Plan items 1-5 at `PR_THREAD_CHECKPOINT_RE`, `shouldQuietMissingTaskScope`, `isNotesOnlyWrite` (with `trimTrailingNewlines` defined just above it), `SHELL_ASSIGN_RE`, `isPlainHttpRead` and `isProtectedBranchPush`; replace the three regex lines in `bashSettingsEditKeepsGuard` with the helper calls.
3. Add `tests/shell-text-scan.test.js` (equivalence on fixed commands, 20,000 fixed-seed generated inputs, and a 1-second budget on 50,000-character adversarial inputs).
4. Verify: run the new test and the gate suites listed under Risks; all pass.
5. After merge, dispatch `codeql.yml`, then `security-alerts-report.yml`, and confirm the `js/polynomial-redos` alerts in `scripts/gates-engine.js` are closed.
6. Rollback: `git revert` the merge commit; the old regexes come back with no data or config to undo.
