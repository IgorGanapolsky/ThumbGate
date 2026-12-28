# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity (Elephant)
* **Status:** Proposed (Revision 2 — resolved Comprehension and Design Critic round-1 Blockers, Majors, and Nits)
* **Date:** 2026-12-28
* **Brief:** [concepts_brief.md](reviews/2026-12-28-three-strikes-debugging-nudge-gaps/concepts_brief.md)

## Overview

[PR #7013](https://github.com/IgorGanapolsky/ThumbGate/pull/7013) implemented Task Board item `TG-18` (the systematic-debugging nudge, documented in `docs/designs/2026-12-19-tg-18-debugging-nudge.md`) inside `scripts/three-strikes-gate.js`. That script enforces two complementary controls via Claude Code / agent `PreToolUse` and `PostToolUse` / `PostToolUseFailure` hooks, persisted per session in `three-strikes.json`:

1. **Three-strikes shell limit (`maxStrikes: 3`)**: tracks consecutive failures of the same normalized shell command (`sessionState.commands[key].strikes`) within `strikeWindowMinutes` (`30`) and denies a 4th identical shell attempt in `evaluatePre`.
2. **Debugging-nudge edit hold (`maxFixAttempts: 2`)**: tracks successful file edits via `sessionState.pendingEdit` (`{ files, hasNonTest, at }`). When a shell command subsequently fails (`failed(payload) === true`), `recordResult` consumes `pendingEdit` and increments `fixAttempts` on `sessionState.commands[key]`. After `maxFixAttempts` (`2`) failed edit-then-test cycles on the same command, `recordResult` sets `sessionState.fixHold`, and `evaluatePre` denies subsequent `Edit` / `Write` / `MultiEdit` / `NotebookEdit` calls until post-hold assistant text passes `hasRootCauseStatement(text)`, the held command succeeds (`!failed(payload)`), or the window expires.

Two edge cases allow `fixHold` (and command failure streaks) to be cleared prematurely without an actual diagnosis or verified pass. This design closes both gaps deterministically and locally with zero new dependencies.

## Problem

1. **Non-diagnosis disclaimers release `fixHold`:** `hasRootCauseStatement(text)` currently runs `stripQuotedAndCode(text)` (which strips fenced ` ``` ` code blocks, `>` blockquote lines, and double/curly-quoted spans of 3–240 chars while unwrapping inline backticks) to produce `cleaned`, then matches `ROOT_CAUSE_RE = /\b(?:root\s+cause|(?:actual|underlying)\s+cause|why\s+(?:it|this|the\s+\w+)\s+failed)\b\s*(?:is|was|:|-|—)\s*([^\n]{15,})/gi` and checks only that capture group 1 (`tail = (m[1] || '').trim()`) has at least 15 non-whitespace characters and 3 words. Statements that explicitly disclaim knowing the cause — such as `Root cause: the root cause is still unknown to me`, `Root cause: unclear why the parser failed`, or `Root cause: not yet found after reading the logs` — satisfy the length/word check and lift `fixHold`.
2. **Piped zero exits masquerade as passing commands:** `normalizeCommand(command)` strips trailing `| tail` and `| head` (for example, `npm test 2>&1 | tail -20` -> `npm test`). In default POSIX sh/bash (without `pipefail`), when `npm test` exits non-zero while `tail` exits `0`, the shell hook fires `PostToolUse` with exit code `0` (`!failed(payload)`). `recordResult(payload, options)` extracts `commandOf(payload)` (`payload.tool_input.command`), normalizes it to `npm test`, and executes its pass-clearing branch: clearing `sessionState.fixHold`, deleting `sessionState.commands['npm test']`, clearing `sessionState.pendingEdit`, writing the ledger, and returning `{ strikes: 0 }` (instead of `null`, which signals no state update). Conversely, when an agent explicitly enables `pipefail` (for example `set -o pipefail && npm test | tail -20` or `set -euo pipefail; npm test | head -n 20`), `normalizeCommand` leaves the `set` prefix attached, so the verified pass never matches `npm test`.

## Goals

- Reject non-diagnosis root-cause disclaimers (statements saying the cause is unknown, unclear, or not yet found) in `hasRootCauseStatement(text)` while continuing to accept legitimate technical diagnoses — including ones mentioning system artifacts such as `unknown flag`, `unknown host`, `TLS certificate is unverified`, `connection was not established`, `Node cannot find ./utils.js`, or `config file not found`.
- Keep matching piped runs (`npm test | tail -20`, `npm test | head -n 50`) to the same normalized command key when they **fail** (`failed(payload) === true`), so failure streaks and failed fix attempts still aggregate under the base command.
- Refuse to treat a zero exit (`!failed(payload)`) from any piped command as a passing run unless `pipefail` is enabled in the same shell prior to every unquoted pipe in the command (and not disabled beforehand).
- Normalize leading `set` option prefixes enabling `pipefail` (and `setopt pipefail`) alongside `cd` in `normalizeCommand`, so verified piped passes (and failures) with `pipefail` map cleanly to the underlying command key.

## Non-Goals

- Semantic LLM evaluation of whether a root-cause claim is technically true (remains deterministic, regex-based, local-only, `<5ms`).
- Full POSIX shell AST parsing or reading external shell startup files (`.bashrc`, `BASH_ENV`, or `process.env.SHELLOPTS`, which reflects the hook's parent environment rather than the invoked tool subshell).
- Modifying any other gate script, hook wiring, `.claude/settings.json` (Claude Code hook/tool configuration), or `config/design-review-policy.json` (the repository's design-review path and threshold policy).

## Technical Plan

### 1. Reject non-diagnosis disclaimers in `hasRootCauseStatement`

Add a deterministic helper `isUncertainRootCause(tail)` backed by four case-insensitive (`i`) regex patterns (`UNCERTAIN_CAUSE_PATTERNS`, all using explicit `\b` word boundaries and supporting both ASCII `'` and typographic `’` apostrophes via `['’]`), and invoke it inside `hasRootCauseStatement(text)` on each `tail = (m[1] || '').trim()` captured by `ROOT_CAUSE_RE` from `cleaned = stripQuotedAndCode(text)`:

- **Length and word floor preserved:** A match still requires `tail.replace(/\s+/g, '').length >= 15` and `tail.split(/\s+/).filter(Boolean).length >= 3`. If `isUncertainRootCause(tail)` returns `true`, the loop `continue`s to the next match rather than returning `true`.
- **Four pattern groups in `UNCERTAIN_CAUSE_PATTERNS`:**
  1. **Clause-initial uncertainty (anchored at `^`)**: Matches when `tail` opens (optionally after `still`, `currently`, or `as yet`) with `unknown`, `unclear`, `uncertain`, `unsure`, `undetermined`, `unidentified`, `unverified`, `inconclusive`, `tbd`, `not (yet )?(been )?(known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)`, `(needs?|requires?|pending) (more |further )?investigation`, `to be (determined|found|identified|investigated)`, `still (investigating|debugging|looking into|searching)`, `unable to (determine|find|identify|pinpoint|diagnose|tell)`, or `no idea` (all ending on `\b`). Because `ROOT_CAUSE_RE` already consumed `Root cause is/was/:`, clause-initial predicates directly describe the root cause itself.
  2. **Subject-scoped predicative uncertainty (unanchored, anywhere in `tail`)**: Matches ONLY when an explicit cause/failure/pronoun/speaker subject precedes the predicate — preventing false positives on system-artifact subjects:
     - `(?:(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)|it|this|that)\s+(?:is|was|remains?|has\s+been)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive|tbd|not\s+(?:yet\s+)?(?:been\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated))\b`
     - `(?:it['’]s|that['’]s|i['’]m|we['’]re|i\s+am|we\s+are)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|not\s+(?:yet\s+)?(?:known|clear|certain|sure))\b`
  3. **Temporal "not yet ..." / cause-scoped unfound / ongoing investigation (unanchored, anywhere in `tail`)**:
     - `not\s+yet\s+(?:been\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|understood|investigated)\b`
     - `(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)\s+(?:is\s+|was\s+|remains\s+|has\s+)?(?:not\s+(?:yet\s+)?(?:been\s+)?(?:known|clear|found|determined|identified|diagnosed)|still\s+(?:unknown|unclear|unidentified|undetermined))\b`
     - `(?:needs?|requires?|pending)\s+(?:more\s+|further\s+)?investigation\b`
     - `to\s+be\s+(?:determined|found|identified|investigated)\b`
     - `still\s+(?:investigating|debugging|looking\s+into|searching)\b`
  4. **First-person or cause-object epistemic inability (unanchored, anywhere in `tail`)**:
     - First-person speaker (`\b(?:i|we)\s+`): `(?:still\s+)?(?:don['’]t|do\s+not|didn['’]t|did\s+not|can['’]t|cannot|couldn['’]t|could\s+not|haven['’]t|have\s+not)\s+(?:yet\s+)?(?:know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\s+out)\b` or `(?:am|are)\s+unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell)\b`.
     - Impersonal inability ONLY when its object is the cause/question (`(?:(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)|why|what)\b`): `(?:don['’]t|do\s+not|didn['’]t|did\s+not|can['’]t|cannot|couldn['’]t|could\s+not|haven['’]t|have\s+not|hasn['’]t|has\s+not)\s+(?:yet\s+)?(?:know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\s+out)\s+<cause-object>` or `unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell)\s+<cause-object>`.
     - `(?:have\s+)?no\s+idea\b`.
- **False-positive protection verified by construction:**
  - `Root cause: Node cannot find ./utils.js because tsconfig paths are not aliased` -> accepted (subject is `Node`, object is `./utils.js`, not a cause/question).
  - `Root cause: git was unable to find origin/main in a shallow clone` -> accepted.
  - `Root cause: the router was unable to determine the locale from an empty header` -> accepted.
  - `Root cause: the SQL query didn't find any rows because status is lowercase` -> accepted.
  - `Root cause: the TLS certificate is unverified in the sandbox container` -> accepted (subject is `TLS certificate`, not cause/it/this/I/we).
  - `Root cause: the host is unknown in /etc/hosts` -> accepted.
  - `Root cause: the TLS connection was not established before write()` -> accepted.
  - `Root cause: config file not found when cwd is relative` -> accepted.
  - `Root cause: session cache was not cleared on logout` -> accepted (`\bclear\b` does not match `cleared`).
- **Multi-statement tolerance:** Because `hasRootCauseStatement` iterates over `cleaned.matchAll(ROOT_CAUSE_RE)` and `continue`s on uncertain tails, a later line in the same message containing a concrete diagnosis still releases `fixHold`.

### 2. Guard piped zero exits unless `pipefail` is set

Add three focused shell-inspection helpers in `scripts/three-strikes-gate.js`:

1. **`stripShellQuotesAndComments(command)`**:
   - Normalizes `\r\n` / `\r` to `\n`.
   - Performs a **single left-to-right alternation pass** with:
     `/'[^']*'|"(?:\\.|[^"\\])*"|\`[^\`]*\`|\\.|(^|[ \t;&|(\n])#[^\n]*/g`
     replacing matched single-quoted strings, double-quoted strings, backtick command substitutions, and backslash escapes with `' '`, and replacing unquoted start-of-word `#...` comments with `${commentPrefix} ` (preserving the leading delimiter so token boundaries remain intact).
   - A single left-to-right pass ensures nested quotes like `echo "a'b" | tail; echo "c'd"` and literal backslashes inside single quotes like `echo 'foo\' | tail` never corrupt pipe detection, backtick subshells like `` echo `set -o pipefail` && npm test | tail -20 `` cannot spoof `pipefail`, and `# set -o pipefail\nnpm test | tail -20` or `npm test # a | b` are handled accurately.

2. **`hasPipefailBeforePipe(unquoted, pipeIndex)`**:
   - Slices `let before = unquoted.slice(0, pipeIndex);` (where `pipeIndex` is the exact index of the `|` character).
   - Repeatedly strips completed `(...)` subshell groups (`/\([^()]*\)/g` in a `do ... while` loop) so `(set -o pipefail; echo ok) && npm test | tail -20` does not leak subshell options into the outer shell.
   - Locates the **last** list separator in `before` (`/(?:&&|\|\||(?<![|><&])&(?!&)|[;\n])/g` — excluding redirections like `2>&1` and `|&`). If none exists, returns `false` (ensuring `set -o pipefail | npm test | tail -20` never counts as enabling `pipefail` because `set` is part of the pipeline, not terminated prior to it).
   - Splits `before.slice(0, lastSepIndex)` on `(?:&&|\|\||(?<![|><&])&(?!&)|[;\n({])`, skips empty items and any item containing `|` (pipeline subshells like `true | set -o pipefail`), and inspects the first whitespace-delimited command word (`tokens[0]`) of each remaining simple command (so `echo set -o pipefail` is ignored):
     - **`set`**: scans `tokens[1..]` left-to-right; stops immediately at `--` or `-` (preventing `set -- -o pipefail` bypasses). Matches `/^-[a-zA-Z]*o$/` followed by `pipefail` -> `enabled = true` (covering `-o pipefail`, `-eo pipefail`, `-euo pipefail`, and `-e -o pipefail`), `/^\+[a-zA-Z]*o$/` followed by `pipefail` -> `enabled = false`, and skips the argument of any other `-o <opt>` / `+o <opt>` pair (such as `-o errexit`).
     - **`setopt` / `unsetopt`** (zsh): stops at `--`; matches `/^pipe_?fail$/i` (`enabled = (cmd === 'setopt')`) and `/^no_?pipe_?fail$/i` (`enabled = (cmd === 'unsetopt')`).
   - Returns `enabled`.

3. **`isPipedWithoutPipefail(command)`**:
   - Computes `const unquoted = stripShellQuotesAndComments(command);`.
   - Iterates over **every** unquoted single pipe matching `/(^|[^|>])\|(?!\|)/g` (matching `|` and `|&`, never `||` and never POSIX noclobber redirection `>|`).
   - For each match `m`, computes the exact pipe character position `const pipeIndex = m.index + m[1].length;` and calls `hasPipefailBeforePipe(unquoted, pipeIndex)`.
   - If **any** pipe returns `false`, immediately returns `true` (catching multi-pipe bypasses like `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`).
   - If zero pipes are found or every pipe has `pipefail` active, returns `false`.

Update **`normalizeCommand(command)`**:
- Normalize `\r\n` / `\r` to `\n`, collapse horizontal whitespace `[ \t]+` to `' '`, and `.trim()`.
- Strip repeated leading prefixes (in any order) separated by `&&`, `;`, or `\n`:
  - `cd <dir>` (`cd\s+\S+\s*(?:&&|;|\n)\s*`)
  - Leading `set` enabling options without `+` or `--` (matching `set` followed by one or more `-<letters>` / `-<letters>o <opt>` flags, covering `set -o pipefail`, `set -euo pipefail`, `set -e -o pipefail`, `set -o pipefail -e`, `set -o errexit -o pipefail`, and separate `set -e; set -o pipefail`, while explicitly NOT stripping `set +o pipefail` or `set -- ...`)
  - Leading zsh `setopt pipe_?fail` (case-insensitive on `pipe_?fail`, explicitly NOT stripping `setopt nopipefail` or `unsetopt pipefail`).
- Collapse remaining whitespace (`\s+` -> `' '`).
- Strip fd redirections (`[12]?>&[12]`) and `/dev/null` redirections (`[12]?>\s*\/dev\/null`) **before** stripping trailing `|&? tail` / `|&? head` (allowing optional `-n` with or without space before `[+-]?\d+`, e.g. `tail -n20`, `tail -n 20`, `tail -20`, `head -50`, `tail`, `head`), so both `npm test 2>&1 | tail -20` and `npm test | tail -20 2>&1` normalize cleanly to `npm test`.
- Note on subshells: `normalizeCommand` intentionally does NOT unwrap outer `(...)` subshells; subshell-wrapped commands like `(set -o pipefail && npm test | tail -20)` remain distinct command keys and do not alias `npm test`.

Update **`recordResult(payload, options)`**:
- Capture `const rawCommand = commandOf(payload);` and `const key = normalizeCommand(rawCommand);`.
- Keep `if (!key || isProbe(key)) return null;`.
- Add the fast-path guard **before** `withLedgerLock(file, ...)`:
  `if (!failed(payload) && isPipedWithoutPipefail(rawCommand)) return null;`
  This avoids unnecessary lockfile acquisition and disk reads on unverified piped zero exits, while preserving `sessionState.fixHold`, `sessionState.commands[key]`, and `sessionState.pendingEdit` intact.
- When `failed(payload)` is `true`, the guard is skipped: `npm test | tail -20`, `npm test | head -n 50`, and `set -o pipefail && npm test | tail -20` all normalize to `npm test` and increment strikes and fix attempts on `npm test`.
- When `!failed(payload)` is `true` and `isPipedWithoutPipefail(rawCommand)` is `false` (either unpiped, or `pipefail` is active for every pipe), `recordResult` proceeds into `withLedgerLock` and clears `fixHold`, `commands[key]`, and `pendingEdit` as before.

## Alternatives Considered

### Alternative A: Stop stripping `| tail` / `| head` in `normalizeCommand`
- **Pros:** A piped zero exit (`npm test | tail -20`) would no longer match `npm test` and could not clear `fixHold`.
- **Cons:** Violates the requirement to keep matching piped runs when they **fail** (an agent could evade the 3-strike shell limit or 2-fix edit hold by alternating `npm test`, `npm test | tail -20`, `npm test | tail -30`, `npm test | head -50`), and breaks existing `normalizeCommand` and `three-strikes` tests.
- **Reason for Rejection:** Directly breaks failure deduplication for piped runs.

### Alternative B: Require `pipefail` only when `normalizeCommand` stripped `| tail` / `| head`
- **Pros:** Narrower check.
- **Cons:** Leaves other piped commands (such as `npm test | tee out.log` or `npm test | cat`) able to clear their own strikes or holds on a masked zero exit without `pipefail`.
- **Reason for Rejection:** Any unquoted pipe without `pipefail` masks upstream exit codes in POSIX sh/bash; checking all unquoted pipes is simpler, more accurate, and matches the specification.

### Alternative C: Reject any root-cause tail containing the words `unknown`, `unclear`, or `not found` anywhere
- **Pros:** Single short regex.
- **Cons:** False-positives on legitimate technical diagnoses such as `Root cause: parser rejected unknown flag --foo in cli`, `Root cause: Node cannot find ./utils.js`, `Root cause: the TLS certificate is unverified`, or `Root cause: config file not found when cwd is relative`.
- **Reason for Rejection:** Subject-scoped and clause-initial context matching avoids trapping agents on genuine diagnoses while catching disclaimers.

## Risks, Constraints & Mitigations

- **Subshell, comment, backtick, and multi-pipe `pipefail` bypasses:** Mitigated by single-pass `stripShellQuotesAndComments` (stripping quotes, backtick command substitutions, escapes, and `#` comments), completed `(...)` subshell stripping, command-position `set`/`setopt` token parsing stopping at `--`, list-terminator enforcement before the pipe, and checking **every** unquoted pipe in `isPipedWithoutPipefail`.
- **Intentional heuristic limits (accepted trade-offs):**
  - Lightweight lexical scanning does not build a full POSIX shell AST: ANSI-C quoting (`$'...'`), heredocs (`<<EOF`), unexecuted control-flow branches (`false && set -o pipefail; ...`, `true || set -o pipefail; ...`), uninvoked function definitions (`f() { set -o pipefail; }`), and `case` pattern alternation (`a|b)`) are out of scope.
  - Because `ROOT_CAUSE_RE` captures to end-of-line (`[^\n]{15,}`), a single-line message mixing an uncertain clause and a real diagnosis on the same line (without a second `Root cause:` line) may be rejected; stating the concrete diagnosis on its own `Root cause:` line releases the hold.
  - Subshell-wrapped commands (`(set -o pipefail && npm test | tail -20)`) are not unwrapped by `normalizeCommand` and are tracked under their own key rather than aliasing `npm test`.
- **Latency:** Local synchronous regex/token scans on single commands and short assistant lines stay well under the `<5ms` hook latency budget, and checking `isPipedWithoutPipefail` before `withLedgerLock` eliminates lockfile contention on unverified piped zero exits.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `UNCERTAIN_CAUSE_PATTERNS` / `isUncertainRootCause` and apply in `hasRootCauseStatement`; add `stripShellQuotesAndComments`, `hasPipefailBeforePipe`, `isPipedWithoutPipefail`; update `normalizeCommand` to handle CRLF, leading `cd`/`set`/`setopt pipefail` prefixes, redirections before/after `|&? tail|head`, and `tail -n20`; add pre-lock `isPipedWithoutPipefail` pass guard in `recordResult`; export `isUncertainRootCause` and `isPipedWithoutPipefail`)
- `tests/three-strikes-gate.test.js` (Modify: add TDD regression tests for uncertain root-cause rejection, genuine diagnosis preservation across system-artifact false-positive cases, piped failure matching, piped zero-exit non-clearing without `pipefail`, piped zero-exit clearing with `pipefail`, and shell-parsing edge cases)
- `.changeset/three-strikes-debugging-nudge-gaps.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. **TDD Red phase:** Add regression tests in `tests/three-strikes-gate.test.js` covering:
   - `hasRootCauseStatement` rejecting `'Root cause: the root cause is still unknown to me'`, `'Root cause: unclear why the parser failed'`, `'Root cause: not yet found after reading the logs'`, `'Root cause: I don’t know why the test failed'`, `'Root cause: needs more investigation before editing'`, `'Root cause: we haven\'t figured out why it fails'`, and end-to-end `evaluatePre` keeping `fixHold` active on those statements while releasing on a subsequent concrete diagnosis.
   - `hasRootCauseStatement` accepting genuine diagnoses that mention system artifacts (`Node cannot find ./utils.js because tsconfig paths are not aliased`, `the TLS certificate is unverified in the sandbox container`, `the TLS connection was not established before write()`, `the host is unknown in /etc/hosts`, `config file not found when cwd is relative`, `session cache was not cleared on logout`).
   - `recordResult` / `evaluatePre` / `normalizeCommand`:
     - Piped failures (`npm test | tail -20`, `npm test | head -n 50`, `npm test | tail -n20`, `npm test | tail -20 2>&1`) still normalize to `npm test` and increment strikes / fix attempts.
     - Piped zero exits without `pipefail` (`npm test | tail -20`, `npm test | head -n 50`) do NOT clear `fixHold`, `commands['npm test']`, or `pendingEdit`.
     - Piped zero exits WITH `pipefail` (`set -o pipefail && npm test | tail -20`, `set -euo pipefail; npm test | head -20`, `set -e; set -o pipefail && npm test | tail -20`, `set -o pipefail -e && npm test | tail -20`, multiline `set -o pipefail\r\nnpm test | tail -20`, `setopt PIPE_FAIL; npm test | tail -20`, chained `set -o pipefail && npm test | tail -20 | head -5`) DO normalize to `npm test` and clear `fixHold` and strikes.
     - Shell bypasses rejected as unreliable passes: `set +o pipefail && npm test | tail -20`, `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`, `set -- -o pipefail && npm test | tail -20`, `echo set -o pipefail && npm test | tail -20`, `# set -o pipefail\nnpm test | tail -20`, `` echo `set -o pipefail` && npm test | tail -20 ``, `(set -o pipefail; echo ok) && npm test | tail -20`, `set -o pipefail | npm test | tail -20`, `npm test | tail -20; set -o pipefail`.
     - Non-pipe constructs still clear holds on zero exit: quoted pipes (`node --test --test-name-pattern "a|b"`), noclobber redirection (`npm test >| out.log`), commented pipes (`npm test # a | b`), and escaped pipes (`echo a\|b`).
   - Run `node --test tests/three-strikes-gate.test.js` and verify the new tests fail before editing `scripts/three-strikes-gate.js`.
2. **TDD Green phase:** Implement the changes specified in Technical Plan §1 and §2 in `scripts/three-strikes-gate.js` and export `isUncertainRootCause` and `isPipedWithoutPipefail`.
3. **Verification & Changeset:**
   - Run `node --test tests/three-strikes-gate.test.js`, plus sibling PR-discipline gate test suites that share `config/pr-discipline.json` (`tests/reply-discipline-gates.test.js`, `tests/pr-discipline-gates.test.js`), and the repo test suite (`npm test`).
   - Create `.changeset/three-strikes-debugging-nudge-gaps.md`.
   - Run `node scripts/changeset-check.js --base=origin/main` (enforces valid changesets for release-relevant changes) and `node scripts/design-review-gate.js check --base origin/main` (enforces the stamped EGM design review on `>= 20` changed lines in gate-logic paths).
4. **Draft PR:** Push the branch once and open one draft PR titled `fix: two gaps in the debugging nudge (follow-up to #7013)` with the `Design-Doc: docs/designs/2026-12-28-three-strikes-debugging-nudge-gaps.md` trailer required by `design-review-gate.js`.
