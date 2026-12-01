# Gates engine: remove polynomial regexes flagged by CodeQL

Status: proposed, 2026-12-01. Part of the code-scanning cleanup (open alerts went from 55 to 28 after #5525). This change covers the `js/polynomial-redos` alerts in `scripts/gates-engine.js` (alerts 617 and 626-638) except the one on `PR_THREAD_CHECKPOINT_RE`, which stays open (see Accepted trade-offs), and the two in `scripts/delete-equivalence.js` (600, 601), plus the small non-gate fixes listed under Files.

## Problem

CodeQL's `js/polynomial-redos` rule flags regexes whose run time can grow with the square (or worse) of the input length when the regex runs on text the caller controls. `scripts/gates-engine.js` runs on every PreToolUse hook call (the hook Claude Code, Cursor and the other supported agents call before each tool call; see `scripts/hook-pre-tool-use.js`). The text it scans is the agent's own Bash command, which can be megabytes long (a heredoc, a pasted file). A slow regex there stalls every tool call. The hook has a timeout in each agent's settings, and an agent that hits it runs the tool call without the gate's answer, so a stall is also a way past the gates.

Measured: 20,000 `;` characters take 321 ms in `PR_THREAD_CHECKPOINT_RE` alone, and the time grows with the square of the length (about 80 s at 1 MB). This change leaves that regex as it is (Plan item 1) and fixes the others.

The patterns CodeQL lists in `scripts/gates-engine.js`, with what each function decides:

1. `PR_THREAD_CHECKPOINT_RE` (used by `isPrThreadCheckpointCommand`: is this command a push or a PR step, so the "resolve open review threads first" gate should check it) and the push regex in `isProtectedBranchPush` (is this a `git push` to `main`, `master` or `develop`, which the push-to-main gate denies). Both skip env-var prefixes such as `FOO=1 git push` with `(?:\S+=\S*\s+)*`. `\S+` and `\S*` can both take the `=` and the text around it, so a long run of `a=a=a=...` splits many ways before the match fails, and in the unanchored `PR_THREAD_CHECKPOINT_RE` every `;` is a new start whose `\S+` runs to the end.
2. The command splits in `shouldQuietMissingTaskScope` (decides whether a missing-task-scope warning can stay quiet for a read-only command) and `isProtectedBranchPush`. The old code was `command.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean)` and `split(/\s*(?:&&|\|\||;|\n)\s*/)`. A long run of spaces with no operator is retried from every start position.
3. `isNotesOnlyWrite` (a heredoc write to a notes file, which several gates let through): `heredoc[4].replace(/\n+$/, '')`. A long run of newlines that is not at the end is retried from every position.
4. `SHELL_ASSIGN_RE` (used by `expandShellVariables`, which substitutes `NAME=value` assignments into later words so a gate sees the real command): `[;&|\n(]\s*` can consume newlines that the `\n` alternative also starts on.
5. `isPlainHttpRead` (a `curl` that only reads a health or status URL, which the outbound-request gate lets through): the old test was `/(?:^|\s)(?:-[a-zA-Z]*I[a-zA-Z]*|--head|--spider)(?:\s|$)|%\{(?:http_code|response_code)\}/.test(first)`, where `first` is the command's first segment as the function already splits it.
6. `bashSettingsEditKeepsGuard` (lets a `jq` edit of `.claude/settings.json` through the `self-protect-hooks-disable` gate only when it cannot drop the hook settings). Three regexes:
   - quoted filter: `text.match(/(?:^|[\s;&|(])jq\s+(?:-[A-Za-z]+\s+)*(['"])([\s\S]*?)\1/)[2]`
   - plain-assignment check: `/^\s*\.[A-Za-z_][\w.]*\s*\|?=\s*[^{}|;]*(?:\|\s*\.[A-Za-z_][\w.]*\s*\|?=\s*[^{}|;]*)*$/`
   - settings paths: `text.match(/\S*\.claude\/settings(?:\.local)?\.json/g)`

In `scripts/delete-equivalence.js` (which finds the targets of Python `os.remove`/`shutil.rmtree`/`subprocess.run(['rm', ...])` calls so a learned "don't delete X" rule still fires when reworded): `PY_RM_LIST`'s optional first argument `\(\s*(?:[^,()]*,\s*)?` overlaps `\s*` with `[^,()]*`, and the quoted-argument regex `/(['"])((?:(?!\1)[^\\\n]|\\.)*)\1/g` restarts at every quote of an unclosed string.

## Goals and non-goals

- Goal: each pattern listed above is either linear or left unchanged and stated under Accepted trade-offs.
- Goal: no change in what any gate allows, warns on or blocks, except the narrowings stated in Plan item 1 (`isProtectedBranchPush` only) and Plan item 7, which only affect text bash or Python would not run as an assignment or a valid call.
- In scope in the same PR (not gate logic): the non-gate CodeQL fixes listed under Files.
- Non-goal: the remaining open alerts (CSP checks in `tests/orion.test.js` and `tests/security-headers.test.js`, and a `Math.random` finding in `scripts/transcript-incident.js` whose value only names records). They are dismissed with reasons through `.github/workflows/security-alerts-report.yml` (the workflow that lists and dismisses code-scanning alerts for agents, since the API returns 403 to them).

## Plan

1. **Env-var prefixes (`isProtectedBranchPush` only).** `(?:\S+=\S*\s+)*` becomes `(?:[^=\s]+=\S*\s+)*`. That regex is `^`-anchored on each part, so the only problem was the two-way split inside one word; a name without `=` splits one way.
   - Behaviour change: a prefix word that starts with `=` (`==x git push origin main`) no longer counts. This regex has no `env`/`sudo` slot, so the word is the command bash runs, and `git push` is only its argument.
   - `PR_THREAD_CHECKPOINT_RE` is **not changed** (narrowed after three adversarial rounds). Its prefix list also follows `env` and `sudo`, and `env` accepts any word with `=` as an assignment, including `==x`, `a.b=1` and `'a)b'=1` (checked with GNU env: `env ==x echo RAN` prints `RAN`). Every narrower name class tried so far let such a push past the review-threads gate. It keeps `(?:\S+=\S*\s+)*` and its quadratic cases are listed under Accepted trade-offs.
2. **Command splits.** Split on the bare operators (`/&&|\|\||;/` in `shouldQuietMissingTaskScope`; `/&&|\|\||;|\n/` in `isProtectedBranchPush`, where `\n` was already a split point) and trim each part. `shouldQuietMissingTaskScope` then drops empty parts as before; `isProtectedBranchPush` already trims each part before matching. Same parts as before.
3. **Trailing newlines.** Replace `.replace(/\n+$/, '')` with `trimTrailingNewlines()`, a loop that walks back from the end. Same result.
4. **`SHELL_ASSIGN_RE`.** `[;&|\n(]\s*` becomes `[;&|\n(][^\S\n]*`. A newline after a separator is now matched by the `\n` alternative itself, so `;\n FOO=1` still finds `FOO`. `expandShellVariables` uses only the captured name and value, not the match position, so it does not matter that the new match can start later than the old one; captures and end are the same.
5. **curl HEAD flags.** `first.split(/\s+/)` and test each word: a short-flag cluster containing `I` (`/^-[a-zA-Z]+$/` and includes `I`), `--head` or `--spider`. The `%{http_code}` test stays a regex (no repetition). Same words as the old regex.
6. **jq settings edit.** A new module `scripts/shell-text-scan.js` with three functions; `bashSettingsEditKeepsGuard` calls them in place of the three regexes.
   - `jqFilterOf(text) -> string | undefined`: finds each `jq` + whitespace with `/(?<=^|[\s;&|(])jq\s+/g`. The lead is a lookbehind, so a failed attempt never consumes the separator in front of the next `jq`. It skips `-flags ` with a sticky regex. If the next character is `'` or `"`, it returns the text up to the next same quote (`indexOf`, no escape handling, exactly like the old lazy `[\s\S]*?` up to `\1`). Otherwise it tries the next `jq`. `undefined` when none is found, as the old `(match || [])[2]` was.
   - `isPlainAssignmentFilter(filter) -> boolean`: matches one `.<key> = <value>` piece at a time with the sticky regex `/\s*\.[A-Za-z_][\w.]*\s*\|?=[^{}|;]*/y`, requires `|` between pieces and the end of the string after the last one.
   - `settingsPathsIn(text) -> string[]`: for each whitespace-separated word, the text up to the end of its last `.claude/settings.json` or `.claude/settings.local.json`; words with neither give nothing. That is what the greedy `\S*` with `/g` returned. Empty array when there are none.
7. **delete-equivalence.** `PY_RM_LIST`'s optional first argument becomes `(?:[^,()\s][^,()]*,\s*)?` (it can no longer start with the whitespace `\s*` already took), and the quoted-argument regex becomes `quotedStrings()`, one left-to-right pass that stops at an unclosed quote. `list[2]` was already matched by `PY_RM_LIST`'s own quoted-list grammar, so every quote in it is closed and the result is the same. Narrowing: `subprocess.run( , ['rm', ...])` (an empty first argument, a Python syntax error) no longer matches.

The helpers live outside `gates-engine.js` so they can be tested on their own against the old regexes.

## Alternatives

- **Cap the input length** (scan only the first N KB). Rejected: the gates must see the whole command. A cap is the fail-open bug found in review of #5525 (a delete hidden after a 70,000-character prefix).
- **Dismiss the alerts as "won't fix".** Rejected: the input is agent-controlled and the hook runs on every tool call, so the slowdown is real.
- **Use the `re2` package** (linear-time regex engine). Rejected: a native dependency in the hook hot path and every install, for a handful of patterns that are simple to rewrite.
- **Rewrite `PR_THREAD_CHECKPOINT_RE` as a split-then-anchored scan.** Deferred: it removes the remaining quadratic cases below, but the `gh api ... /pulls/N/merge` branch crosses `(`, so an exact split is fiddly. See Accepted trade-offs.

## Risks

- A rewrite could change a gate decision. Mitigation: `tests/shell-text-scan.test.js` compares the three helpers with the old regexes on real commands, on two regression cases from the adversarial review (`jq jq '.a=1'` and a multi-line `command -v jq` command whose first filter rebuilds the settings object), and on 40,000 inputs from a fixed-seed generator biased toward `jq` followed by whitespace and another `jq`. The same file checks that env-prefixed pushes (`env a.b=1`, `env 1X=2`, `env 'a)b'=1 ==x`) and `gh pr`/`gh api` merge steps are still caught by the unchanged `PR_THREAD_CHECKPOINT_RE`, compares the old and new `SHELL_ASSIGN_RE` captures on 40,000 generated commands, checks `isNotesOnlyWrite` with trailing newlines, and times `isProtectedBranchPush`, `isPlainHttpRead`, `isNotesOnlyWrite` and `expandShellVariables` on 50,000-character adversarial inputs (`isNotesOnlyWrite` and `expandShellVariables` are now exported for that). A separate local run of 300,000 random inputs (not committed; the committed fixed-seed test is the reproducible one) found no difference. The existing gate suites (`gates-engine`, `gate-mask-pending-pr-thread`, `self-protect-*`, `hook-self-protection`, `pr-discipline-gates`, `sandbox-escape-gates`, `gate-golden-set`, `gate-evasion-matrix`, `learned-delete-reworded`) pass unchanged.
- `quotedStrings()` was compared with the old regex on 200,000 generated argument lists that match `PY_RM_LIST`'s grammar (local run), with no difference.
- CodeQL may still flag a rewritten pattern. The follow-up rescan shows it.

## Accepted trade-offs

- `PR_THREAD_CHECKPOINT_RE` is unchanged and still quadratic: 20,000 `;` take about 320 ms, `NAME=` words glued by `;&|(` and repeated `(gh api ` are similar. They need the agent to write that text on purpose, and the time is the same as before this change. Its CodeQL alert stays open until the split-then-anchored rewrite (see Alternatives), which must keep every `env`/`sudo` assignment word the current regex accepts; the hourly zero-backlog routine tracks it.
- `PY_RM_LIST` in `scripts/delete-equivalence.js` keeps its `(?:\/\S*\/)?rm` path prefix, which is quadratic on a long space-free token that repeats `subprocess.run(['/` (found in the round-4 adversarial review; CodeQL does not flag it). Unchanged by this change; narrowing it to `(?:\/[^\s'"]*\/)?` plus a `pythonDeleteTargets` timing test is the follow-up.
- `isProtectedBranchPush` has no `env`/`sudo`/`command` prefix handling, before or after this change (`env X=1 git push origin main` is not matched). Pre-existing, out of scope, tracked as a follow-up.

## Files

- `scripts/gates-engine.js`: Plan items 1-6 (adds one `require`; exports `isNotesOnlyWrite` and `expandShellVariables` for the tests).
- `scripts/shell-text-scan.js`: new module with `jqFilterOf`, `isPlainAssignmentFilter`, `settingsPathsIn`.
- `scripts/delete-equivalence.js`: Plan item 7.
- `tests/shell-text-scan.test.js`: equivalence, regression and timing tests.
- `package.json`: ship `scripts/shell-text-scan.js`. `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`: file-count ceiling 770 -> 771 and unpacked-size ceiling 11.60 -> 11.61 MB, with notes. `.changeset/gates-engine-redos.md`: patch note.
- Not gate logic, same PR: `workers/clairic-extract/index.js` (alert 639: the 502 response no longer includes the error message), `scripts/docs-drift-check.js` (alerts 644, 646-648: full regex escaping, script/style stripping that matches `</script >`, `&amp;` decoded last), `tests/install-listing-versions.test.js` (649) and `tests/advisory-hosts-honesty.test.js` (645).

## Detailed Implementation Plan

1. Add `scripts/shell-text-scan.js` as described in Plan item 6 and export the three functions. List it in `package.json` `files` and raise the three bundle ceilings by one file and 10 KB with notes.
2. In `scripts/gates-engine.js`: add `const { jqFilterOf, isPlainAssignmentFilter, settingsPathsIn } = require('./shell-text-scan');` after the `project-identity` require; apply Plan items 1-5 at `shouldQuietMissingTaskScope`, `isNotesOnlyWrite` (with `trimTrailingNewlines` defined just above it), `SHELL_ASSIGN_RE`, `isPlainHttpRead` and `isProtectedBranchPush`; replace the three regex lines in `bashSettingsEditKeepsGuard` with the helper calls.
3. In `scripts/delete-equivalence.js`: apply Plan item 7.
4. Add `tests/shell-text-scan.test.js`: fixed and regression cases, 40,000 fixed-seed generated inputs, a 1-second budget for the helpers on 50,000-character adversarial inputs, a 2-second budget for `isProtectedBranchPush`, `isPlainHttpRead`, `isNotesOnlyWrite` and `expandShellVariables` on 50,000-character adversarial runs, push/`gh pr`/`gh api` detection behind env prefixes by the unchanged `PR_THREAD_CHECKPOINT_RE`, an old-vs-new comparison of `SHELL_ASSIGN_RE` captures on 40,000 generated commands, and a trailing-newline heredoc case.
5. Verify: the new test, the gate suites under Risks and the three bundle tests pass.
6. After merge, dispatch `codeql.yml`, then `security-alerts-report.yml`, and confirm the listed alerts are closed.
7. Rollback: `git revert` the merge commit; nothing else to undo.

<!-- design-review
verdict: GO
doc_sha256: 0e721fa998c1019a8979f5cd71861ad375e2cfc4269b22f9a8104367a02da2c8
author_run: session_01XTbxEWJGNspSBuRW6aYGmd
stamped_at: 2026-12-01T21:06:20Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-01-gates-engine-redos/comprehension.md
report_sha256 comprehension: 47758616051423e1cf0771ed7930d14308e0daff2bc30376a1f0c4a255598675
review adversarial: docs/designs/reviews/2026-12-01-gates-engine-redos/adversarial.md
report_sha256 adversarial: a777c476f97c7684d557c1129eff8565fcafdde02ef09bdbebae70da395490d9
review readiness: docs/designs/reviews/2026-12-01-gates-engine-redos/readiness.md
report_sha256 readiness: 3553df1f0e1cccba5dfe75526145a3798347e7f2a95242094f99cc96b2e52c4e
-->
