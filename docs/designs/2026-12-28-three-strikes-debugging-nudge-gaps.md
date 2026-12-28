# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity (Elephant)
* **Status:** Proposed (Revision 1)
* **Date:** 2026-12-28
* **Brief:** [concepts_brief.md](reviews/2026-12-28-three-strikes-debugging-nudge-gaps/concepts_brief.md)

## Overview

PR #7013 added the TG-18 debugging nudge to `scripts/three-strikes-gate.js`, holding edits after two failed fix attempts on the same normalized command until post-hold assistant text states a root cause or the held command passes. Two edge cases allow the hold (and failure streaks) to be cleared prematurely without an actual diagnosis or verified pass. This design closes both gaps deterministically and locally with zero new dependencies.

## Problem

1. **Non-diagnosis disclaimers release `fixHold`:** `hasRootCauseStatement(text)` currently matches `ROOT_CAUSE_RE` and checks only that the trailing clause has at least 15 non-whitespace characters and 3 words. Statements that explicitly disclaim knowing the cause — such as `Root cause: the root cause is still unknown to me`, `Root cause: unclear why the parser failed`, or `Root cause: not yet found after reading the logs` — pass the length/word check and lift `fixHold`.
2. **Piped zero exits masquerade as passing commands:** `normalizeCommand(command)` strips trailing `| tail` and `| head` (for example, `npm test 2>&1 | tail -20` -> `npm test`). Without shell `pipefail`, if `npm test` exits non-zero while `tail` exits `0`, the Bash hook reports exit code `0` (`!failed(payload)`). `recordResult` then maps the run to `npm test`, clears `sessionState.fixHold`, deletes `sessionState.commands['npm test']`, and clears `pendingEdit` even though `npm test` may have failed. Conversely, when a user explicitly enables `pipefail` (`set -o pipefail && npm test | tail -20`), `normalizeCommand` currently leaves `set -o pipefail && ` attached, preventing the verified pass from matching `npm test`.

## Goals

- Reject non-diagnosis root-cause disclaimers (statements saying the cause is unknown, unclear, or not yet found) in `hasRootCauseStatement(text)` while continuing to accept legitimate technical diagnoses (including ones mentioning `unknown flag`, `unknown route`, or `file not found`).
- Keep matching piped runs (`npm test | tail -20`, `npm test | head -n 50`) to the same normalized command key when they **fail** (`failed(payload) === true`).
- Refuse to treat a zero exit (`!failed(payload)`) from a piped command as a passing run unless `pipefail` is enabled before the pipe (and not disabled prior to the pipe).
- Normalize leading `set ... pipefail` / `setopt pipefail` prefixes in `normalizeCommand` so verified piped passes (and failures) with `pipefail` map to the underlying command key.

## Non-Goals

- Semantic LLM evaluation of whether a root-cause claim is technically true (remains deterministic, regex-based, local-only, `<5ms`).
- Parsing arbitrary shell ASTs or detecting `pipefail` set inside external shell init files (`.bashrc`, `BASH_ENV`, or `process.env.SHELLOPTS`, which reflects the hook process rather than the invoked command subshell).
- Modifying any other gate, hook configuration, `.claude/settings.json`, or `config/design-review-policy.json`.

## Technical Plan

### 1. Reject non-diagnosis disclaimers in `hasRootCauseStatement`

Add a deterministic helper `isUncertainRootCause(tail)` backed by `UNCERTAIN_CAUSE_PATTERNS` and invoke it for each `ROOT_CAUSE_RE` match in `hasRootCauseStatement(text)`:

- **Length and word floor preserved:** A match still requires `tail.replace(/\s+/g, '').length >= 15` and `tail.split(/\s+/).filter(Boolean).length >= 3`.
- **Rejection patterns (`UNCERTAIN_CAUSE_PATTERNS`):**
  1. **Leading uncertainty** at the start of `tail` (optionally preceded by `still`, `currently`, or `as yet`): `unknown`, `unclear`, `uncertain`, `unsure`, `undetermined`, `unidentified`, `unverified`, `inconclusive`, `tbd`, or `not (yet )?(known|clear|certain|sure|found|determined|identified|diagnosed|established|understood)`.
  2. **Predicative uncertainty** anywhere in `tail`: copula/state (`is`, `was`, `are`, `were`, `am`, `remain(s)`, `still`, `currently`, `it's`, `that's`, `i'm`, `we're`) + optional adverb (`still`, `currently`, `as yet`) + `unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive|tbd`.
  3. **Negated knowledge or unfound cause**: `not (yet )?(known|clear|certain|sure|determined|identified|diagnosed|established|understood)`, `not (yet (been )?|been )found`, or `(cause|reason|bug|issue|problem) (is |was |remains )?not (yet )?found`.
  4. **Epistemic inability / ongoing investigation**: `(don't|do not|didn't|did not|can't|cannot|couldn't|could not|haven't|have not|hasn't|has not) (yet )?(know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood)`, `unable to (determine|find|identify|pinpoint|diagnose|tell)`, `to be (determined|found|identified|investigated)`, `still (investigating|debugging|looking into|searching)`, or `no idea (why|what)`.
- **False-positive protection:**
  - `Root cause: parser rejected unknown flag --foo in cli` is accepted because `unknown` is neither leading nor predicative.
  - `Root cause: config file not found when cwd is relative` is accepted because `not found` is neither leading, nor `not yet found` / `not been found`, nor predicated on `cause|reason|bug|issue|problem`.
- **Multi-statement tolerance:** Because `hasRootCauseStatement` iterates over `cleaned.matchAll(ROOT_CAUSE_RE)` and `continue`s when `isUncertainRootCause(tail)` is true, a later line containing a concrete diagnosis still releases the hold.

### 2. Guard piped zero exits unless `pipefail` is set

Add three focused shell-inspection helpers in `scripts/three-strikes-gate.js`:

1. **`stripShellQuotes(command)`**: Replaces single-quoted (`'[^']*'`), double-quoted (`"(?:\\.|[^"\\])*"`), and backslash-escaped (`\\.`) segments with spaces so `|` inside test name patterns (such as `node --test --test-name-pattern "a|b"`) and quoted `"set -o pipefail"` strings are ignored.
2. **`hasPipefailBeforePipe(unquoted, pipeIndex)`**: Takes `unquoted.slice(0, pipeIndex)`, strips completed subshell groups (`/\([^()]*\)/g`, repeated to handle nested groups cleanly) so `(set -o pipefail; echo ok) && npm test | tail -20` does not leak subshell options into the outer command while `(set -o pipefail && npm test | tail -20)` retains its unclosed `(` prefix. Scans left-to-right for `set ... -o pipefail` / `set ... +o pipefail` (supporting combined flags like `set -euo pipefail`, separate flags like `set -e -o pipefail`, and `-o errexit -o pipefail`) as well as zsh `setopt pipefail` / `unsetopt pipefail`, returning the final boolean state before the pipe.
3. **`isPipedWithoutPipefail(command)`**:
   - Computes `unquoted = stripShellQuotes(command)`.
   - Finds the first unquoted single pipe `/(?:^|[^|])\|(?!\|)/` (matching `|` and `|&`, never `||`). If none exists, returns `false`.
   - Returns `!hasPipefailBeforePipe(unquoted, pipeMatch.index)`.
   - Note: if a command contains multiple unquoted pipes (for example `cmd1 | cmd2; set -o pipefail; npm test | tail -20`), checking `pipefail` at the first pipe (or every pipe) ensures no unverified pipe is treated as safe; checking every unquoted pipe before returning `false` guarantees that all pipes in the command run with `pipefail` active.

Update **`normalizeCommand(command)`**:
- Collapse horizontal spaces (`[ \t]+` -> `' '`) first while preserving `\n` long enough to strip leading `cd <dir> &&` (or `cd <dir>\n`) and leading `set ... -o pipefail` / `setopt pipefail` followed by `&&`, `;`, or `\n` (in any order, repeated via `+`).
- Collapse remaining whitespace (`\s+` -> `' '`).
- Strip trailing `| tail` / `| head` (also accepting `|&` and optional `-n` / `[+-]?\d+`), fd redirections (`2>&1`), and `/dev/null` redirections as before.

Update **`recordResult(payload, options)`**:
- Capture `const rawCommand = commandOf(payload);` and `const key = normalizeCommand(rawCommand);`.
- On **failure** (`failed(payload) === true`): unchanged — `npm test | tail -20`, `npm test | head -n 20`, and `set -o pipefail && npm test | tail -20` all normalize to `npm test`, incrementing strikes and fix attempts on `npm test`.
- On **success** (`!failed(payload)`): if `isPipedWithoutPipefail(rawCommand)` is `true`, return `null` immediately without clearing `sessionState.fixHold`, without deleting `sessionState.commands[key]`, and without clearing `sessionState.pendingEdit`. When `pipefail` IS set (or there is no pipe), proceed with existing pass-clearing logic.

## Alternatives Considered

### Alternative A: Stop stripping `| tail` / `| head` in `normalizeCommand`
- **Pros:** A piped zero exit (`npm test | tail -20`) would no longer match `npm test` and could not clear `fixHold`.
- **Cons:** Violates the requirement to keep matching piped runs when they **fail** (an agent could evade the 3-strike limit or 2-fix hold simply by alternating `npm test`, `npm test | tail -20`, `npm test | tail -30`, `npm test | head -50`), and breaks existing `normalizeCommand` and `three-strikes` tests.
- **Reason for Rejection:** Directly breaks failure deduplication for piped runs.

### Alternative B: Require `pipefail` only when `normalizeCommand` stripped `| tail` / `| head`
- **Pros:** Narrower check.
- **Cons:** Leaves other piped commands (such as `npm test | tee out.log` or `npm test | cat`) able to clear their own strikes or holds on a masked zero exit without `pipefail`.
- **Reason for Rejection:** Any unquoted pipe without `pipefail` masks upstream exit codes in POSIX sh/bash; checking all unquoted pipes is simpler, more accurate, and matches the specification.

### Alternative C: Reject any root-cause tail containing the words `unknown`, `unclear`, or `not found` anywhere
- **Pros:** Single short regex.
- **Cons:** False-positives on legitimate technical diagnoses such as `Root cause: parser rejected unknown flag --foo in cli` or `Root cause: config file not found when cwd is relative`.
- **Reason for Rejection:** Structured context matching (leading/predicative uncertainty, negated knowledge, unfound cause) avoids blocking genuine diagnoses while catching disclaimers.

## Risks & Mitigations

- **Subshell or post-pipe `set -o pipefail` bypass:** An agent running `npm test | tail -20; set -o pipefail` or `(set -o pipefail; echo ok) && npm test | tail -20` does not actually run the pipe under `pipefail`. **Mitigation:** `hasPipefailBeforePipe` inspects only text before the pipe and strips completed `(...)` subshell groups before checking `set -o pipefail`, and checks every unquoted pipe in the command.
- **Multi-line `set -o pipefail\nnpm test | tail -20`:** Collapsing all whitespace before prefix stripping would merge `pipefail` and `npm`. **Mitigation:** Normalize horizontal whitespace first, strip leading `cd`/`set ... pipefail` across `&&`, `;`, and `\n`, then collapse remaining whitespace.
- **Quoted pipes or quoted `set -o pipefail`:** `node --test --test-name-pattern "a|b"` has a literal `|` inside quotes, while `echo "set -o pipefail" && npm test | tail -20` puts `set -o pipefail` inside quotes. **Mitigation:** `stripShellQuotes` runs before both pipe detection and `pipefail` detection.
- **Regex performance (ReDoS):** Patterns use anchored or non-overlapping character classes on single-line clauses / shell commands, keeping hook execution well under the `<5ms` latency budget.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `UNCERTAIN_CAUSE_PATTERNS` / `isUncertainRootCause`, apply in `hasRootCauseStatement`; add `stripShellQuotes`, `hasPipefailBeforePipe`, `isPipedWithoutPipefail`; strip leading `set ... pipefail` / `setopt pipefail` in `normalizeCommand`; guard pass-clearing in `recordResult` when `isPipedWithoutPipefail(rawCommand)` is true; export new helpers)
- `tests/three-strikes-gate.test.js` (Modify: add TDD regression tests for uncertain root-cause rejection, genuine diagnosis preservation with technical terms like `unknown`/`not found`, piped failure matching, piped zero-exit non-clearing without `pipefail`, piped zero-exit clearing with `pipefail`, quoted pipes, and `set +o pipefail` / post-pipe `set -o pipefail` edge cases)
- `.changeset/three-strikes-debugging-nudge-gaps.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. **TDD Red phase:** Add regression tests in `tests/three-strikes-gate.test.js` covering:
   - `hasRootCauseStatement` rejecting `'Root cause: the root cause is still unknown to me'` and other unknown/unclear/not-yet-found statements (both directly and end-to-end via `evaluatePre` while `fixHold` is active), while accepting legitimate diagnoses mentioning `unknown flag` or `file not found`.
   - `recordResult` / `evaluatePre` keeping piped failures (`npm test | tail -20`, `npm test | head -n 50`) matched to `npm test`, refusing to clear `fixHold` or strikes on zero-exit piped runs without `pipefail`, and clearing `fixHold` and strikes when `pipefail` is set (`set -o pipefail && npm test | tail -20`, `set -euo pipefail; npm test | head -20`, multiline `set -o pipefail\nnpm test | tail -20`) or when `|` is inside quotes (`node --test -t "a|b"`), while rejecting `set +o pipefail`, post-pipe `set -o pipefail`, and subshell-only `(set -o pipefail; true) && npm test | tail -20`.
   - Run `node --test tests/three-strikes-gate.test.js` and confirm the new tests fail against unmodified `scripts/three-strikes-gate.js`.
2. **TDD Green phase:** Implement the helpers and updates in `scripts/three-strikes-gate.js`:
   - `UNCERTAIN_CAUSE_PATTERNS` + `isUncertainRootCause(tail)` used inside `hasRootCauseStatement(text)`.
   - `stripShellQuotes(command)`, `hasPipefailBeforePipe(unquoted, pipeIndex)`, and `isPipedWithoutPipefail(command)`.
   - Update `normalizeCommand(command)` to strip leading `set ... -o pipefail` / `setopt pipefail` (with `&&`, `;`, or `\n`) alongside `cd`, and trailing `|&? tail/head`.
   - Guard the `!failed(payload)` branch in `recordResult` with `if (isPipedWithoutPipefail(rawCommand)) return null;`.
   - Export `isUncertainRootCause` and `isPipedWithoutPipefail`.
3. **Verification & Changeset:**
   - Run `node --test tests/three-strikes-gate.test.js` and related gate tests (`tests/reply-discipline-gates.test.js`, `tests/pr-discipline-gates.test.js`), plus `npm test`.
   - Create `.changeset/three-strikes-debugging-nudge-gaps.md`.
   - Run `node scripts/changeset-check.js --base=origin/main` and `node scripts/design-review-gate.js check --base origin/main`.
4. **PR:** Push the branch once and open one draft PR titled `fix: two gaps in the debugging nudge (follow-up to #7013)` with `Design-Doc: docs/designs/2026-12-28-three-strikes-debugging-nudge-gaps.md` in the body.
