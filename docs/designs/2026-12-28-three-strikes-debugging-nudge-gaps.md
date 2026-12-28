# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity (Elephant author)
* **Status:** Proposed (Revision 3 — resolved Round-2 Comprehension Majors/Nits and Round-2 Adversarial Critic Blockers/Majors/Nits)
* **Date:** 2026-12-28
* **Brief:** [concepts_brief.md](reviews/2026-12-28-three-strikes-debugging-nudge-gaps/concepts_brief.md)

## Overview

[PR #7013](https://github.com/IgorGanapolsky/ThumbGate/pull/7013) implemented Task Board item `TG-18` (the systematic-debugging nudge, documented in [2026-12-19-tg-18-debugging-nudge.md](2026-12-19-tg-18-debugging-nudge.md)) inside `scripts/three-strikes-gate.js`. That script loads its opt-in settings (`enabled`, `threeStrikes.maxStrikes`, `threeStrikes.strikeWindowMinutes`, `threeStrikes.maxFixAttempts`) via `scripts/reply-discipline-gates.js#loadConfig` from `config/pr-discipline.json` (the shared PR-discipline configuration also exercised by `tests/reply-discipline-gates.test.js` and `tests/pr-discipline-gates.test.js`), and enforces two complementary controls via `PreToolUse`, `PostToolUse`, and `PostToolUseFailure` hooks persisted per session in `three-strikes.json`:

1. **Three-strikes shell limit (`maxStrikes: 3`)**: tracks consecutive failures of the same normalized shell command (`sessionState.commands[key].strikes`) within `strikeWindowMinutes` (`30`) and denies a 4th identical shell attempt in `evaluatePre`.
2. **Debugging-nudge edit hold (`maxFixAttempts: 2`)**: tracks successful file edits via `sessionState.pendingEdit` (`{ files, hasNonTest, at }`). When a shell command subsequently fails (`failed(payload) === true`), `recordResult` consumes `pendingEdit` and increments `fixAttempts` on `sessionState.commands[key]`. After `maxFixAttempts` (`2`) failed edit-then-test cycles on the same command, `recordResult` sets `sessionState.fixHold`, and `evaluatePre` denies subsequent `Edit` / `Write` / `MultiEdit` / `NotebookEdit` calls until post-hold assistant text passes `hasRootCauseStatement(text)`, the held command succeeds (`!failed(payload)`), or the window expires.

Two edge cases allow `fixHold` (and command failure streaks) to be cleared prematurely without an actual diagnosis or verified pass. This design closes both gaps deterministically and locally with zero new dependencies.

## Problem

1. **Non-diagnosis disclaimers release `fixHold`:** `hasRootCauseStatement(text)` currently runs `stripQuotedAndCode(text)` (which strips fenced ` ``` ` code blocks, `>` blockquote lines, and double/curly-quoted spans of 3–240 chars while unwrapping inline backticks) to produce `cleaned`, then matches `ROOT_CAUSE_RE = /\b(?:root\s+cause|(?:actual|underlying)\s+cause|why\s+(?:it|this|the\s+\w+)\s+failed)\b\s*(?:is|was|:|-|—)\s*([^\n]{15,})/gi` and checks only that capture group 1 (`tail = (m[1] || '').trim()`) has at least 15 non-whitespace characters and 3 words. Statements that explicitly disclaim knowing the cause — such as `Root cause: the root cause is still unknown to me`, `Root cause: unclear why the parser failed`, or `Root cause: not yet found after reading the logs` — satisfy the length/word check and lift `fixHold`.
2. **Piped zero exits masquerade as passing commands:** `normalizeCommand(command)` strips trailing `| tail` and `| head` (for example, `npm test 2>&1 | tail -20` -> `npm test`). In default POSIX sh/bash (without `pipefail`), when `npm test` exits non-zero while `tail` exits `0`, the shell hook fires `PostToolUse` with exit code `0` (`!failed(payload)`). `recordResult(payload, options)` extracts `commandOf(payload)` (`payload.tool_input.command`), normalizes it to `npm test`, and executes its pass-clearing branch: clearing `sessionState.fixHold`, deleting `sessionState.commands['npm test']`, clearing `sessionState.pendingEdit`, writing the ledger, and returning `{ strikes: 0 }` (instead of `null`, which signals no state update). Conversely, when an agent explicitly enables `pipefail` (for example `set -o pipefail && npm test | tail -20` or `set -euo pipefail; npm test | head -n 20`), `normalizeCommand` leaves the `set` prefix attached, so the verified pass never matches `npm test`.

## Goals

- Reject non-diagnosis root-cause disclaimers (statements saying the cause is unknown, unclear, or not yet found) in `hasRootCauseStatement(text)` while continuing to accept legitimate technical diagnoses — including clause-initial and mid-clause system-artifact statements such as `unknown flag --foo`, `unknown host`, `unverified TLS certificate`, `TLS connection was not established`, `Node cannot find ./utils.js`, `cache key omits tenant id so it is not found`, and `we didn't know the API returns 204 so JSON.parse threw`.
- Keep matching piped runs (`npm test | tail -20`, `npm test | head -n 50`, `npm test | tail -20 | head -5`) to the same normalized command key when they **fail** (`failed(payload) === true`), so failure streaks and failed fix attempts still aggregate under the base command.
- Refuse to treat a zero exit (`!failed(payload)`) from any piped command as a passing run unless `pipefail` is enabled in the current foreground shell prior to every unquoted pipe in the command (and not disabled beforehand).
- Normalize leading option-enabling `set` prefixes (including `set -e`, `set -o pipefail`, `set -euo pipefail`, `set -oe pipefail`, and multi-statement `set -e; set -o pipefail` chains) and zsh `setopt` prefixes alongside `cd` in `normalizeCommand`, so verified piped passes (and failures) with `pipefail` map cleanly to the underlying command key.

## Non-Goals

- Semantic LLM evaluation of whether a root-cause claim is technically true (remains deterministic, regex-based, local-only, `<5ms`).
- Full POSIX shell AST parsing or reading external shell startup files (`.bashrc`, `BASH_ENV`, or `process.env.SHELLOPTS`, which reflects the hook's parent environment rather than the invoked tool subshell).
- Modifying any other gate script, hook wiring, `.claude/settings.json` (Claude Code hook/tool configuration), or `config/design-review-policy.json` (the repository's Elephant-Goldfish Model design-review path and threshold policy).

## Technical Plan

### 1. Reject non-diagnosis disclaimers in `hasRootCauseStatement`

Add a deterministic helper `isUncertainRootCause(tail)` backed by four case-insensitive (`i`) regex patterns (`UNCERTAIN_CAUSE_PATTERNS`, every unanchored pattern bounded on both ends with `\b` and supporting both ASCII `'` and typographic `’` apostrophes via `['’]`), and invoke it inside `hasRootCauseStatement(text)` on each `tail = (m[1] || '').trim()` captured by `ROOT_CAUSE_RE` from `cleaned = stripQuotedAndCode(text)`:

- **Length and word floor preserved:** A match still requires `tail.replace(/\s+/g, '').length >= 15` and `tail.split(/\s+/).filter(Boolean).length >= 3`. If `isUncertainRootCause(tail)` returns `true`, the loop `continue`s to the next match rather than returning `true`.
- **Four pattern groups in `UNCERTAIN_CAUSE_PATTERNS`:**
  1. **Clause-initial uncertainty (anchored at `^`)**: Matches when `tail` opens (optionally after `still`, `currently`, or `as yet`) with either:
     - **Predicative adjectival uncertainty** (`unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive`) ONLY when immediately followed by a predicate boundary — end-of-string, punctuation (`[,.;:!?—–-]`), or epistemic/temporal continuations (`\s+(?:to|yet|so\s+far|right\s+now|for\s+now|currently|still|at\s+this|at\s+the\s+moment|why|what|whether|how|where|after|from|because|since|due\s+to|pending|without|in\s+the\s+(?:logs?|output|trace))\b`) — so adjectival noun phrases (`unknown flag --foo`, `unknown host api.internal`, `unverified TLS certificate`, `unidentified variable foo`) are NOT rejected; OR
     - **Explicit non-diagnosis openers**: `tbd\b`, `not\s+(?:yet\s+)?(?:been\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)\b`, `(?:needs?|requires?|pending)\s+(?:more\s+|further\s+)?investigation\b`, `to\s+be\s+(?:determined|found|identified|investigated)\b`, `still\s+(?:investigating|debugging|looking\s+into|searching)\b`, `unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell)\b`, or `no\s+idea\b`.
  2. **Subject-scoped predicative uncertainty (explicit `\b` and `^` bounds, including negative contractions `isn't`, `wasn't`, `hasn't been`, `has not been`)**:
     - **Explicit cause/failure subjects anywhere in `tail`**: `\b(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)\s+(?:(?:is|was|remains?)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive|tbd|not\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated))|(?:isn['’]t|wasn['’]t)\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)|has(?:n['’]t|\s+not)\s+(?:yet\s+)?been\s+(?:known|clear|found|determined|identified|diagnosed|established|understood|investigated))\b`
     - **Pronoun subjects (`it|this|that`, `it's|that's`) anchored strictly at clause start `^`** (preventing false positives on mid-sentence back-references to system artifacts such as `cache key omits tenant id so it is not found on lookup` or `token expires before refresh so it is unverified`):
       `^(?:it|this|that)\s+(?:(?:is|was|remains?)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive|tbd|not\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated))|(?:isn['’]t|wasn['’]t)\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)|has(?:n['’]t|\s+not)\s+(?:yet\s+)?been\s+(?:found|determined|identified|diagnosed|understood|investigated))\b` and `^(?:it['’]s|that['’]s)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|tbd|not\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed))\b`
     - **First-person epistemic state anywhere in `tail`**: `\b(?:i['’]m|we['’]re|i\s+am|we\s+are)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unsure|uncertain|unclear|not\s+(?:yet\s+)?(?:sure|certain|clear))\b`.
  3. **Temporal "not yet ..." and ongoing investigation (anywhere in `tail`, explicit `\b`)**:
     `\b(?:not\s+yet\s+(?:been\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|understood|investigated)|(?:needs?|requires?|pending)\s+(?:more\s+|further\s+)?investigation|to\s+be\s+(?:determined|found|identified|investigated)|still\s+(?:investigating|debugging|looking\s+into|searching))\b`
  4. **First-person present/perfect or cause-object epistemic inability (anywhere in `tail`, explicit `\b`)**:
     - **First-person present/perfect (`I|we`)**: `\b(?:i|we)\s+(?:(?:still\s+)?(?:don['’]t|do\s+not|can['’]t|cannot|haven['’]t|have\s+not)\s+(?:yet\s+)?(?:know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\s+out)|(?:am|are)\s+unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell))\b` (note: past-tense `didn't` / `did not` is intentionally NOT matched unconditionally here so diagnoses like `we didn't know the API returns 204 so JSON.parse threw` pass; past-tense `didn't` requires `<cause-object>` below).
     - **Past-tense or impersonal inability with explicit `<cause-object>`** (`(?:(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)|why|what)\b`): `\b(?:(?:don['’]t|do\s+not|didn['’]t|did\s+not|can['’]t|cannot|couldn['’]t|could\s+not|haven['’]t|have\s+not|hasn['’]t|has\s+not)\s+(?:yet\s+)?(?:know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\s+out)|unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell))\s+<cause-object>`
     - **Explicit `no idea`**: `\b(?:have\s+)?no\s+idea\b`.
- **Multi-statement tolerance:** Because `hasRootCauseStatement` iterates over `cleaned.matchAll(ROOT_CAUSE_RE)` and `continue`s on uncertain tails, a later line in the same message containing a concrete diagnosis still releases `fixHold`.

### 2. Guard piped zero exits unless `pipefail` is set

Add three focused shell-inspection helpers in `scripts/three-strikes-gate.js`:

1. **`stripShellQuotesAndComments(command)`**:
   - Normalizes `\r\n` / `\r` to `\n`.
   - Performs a **single left-to-right alternation pass** with:
     `/'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\`[^\`]*\`|\\[\s\S]|(^|[ \t;&|()\n])#[^\n]*/g`
     where capture group 1 is named `commentPrefix`:
     - If `commentPrefix !== undefined` (an unquoted `#...` comment starting at line start or after a shell delimiter including `)`), replaces the match with `${commentPrefix} `.
     - If the match is a POSIX line continuation `\\\n` outside quotes, replaces it with `''` so continued lines join cleanly.
     - Otherwise (single-quoted string, double-quoted string including inner `\\\n`, backtick command substitution, or backslash-escaped character), replaces the match with the non-whitespace sentinel `'\x01'` rather than `' '`.
   - Replacing quoted/backtick spans with `'\x01'` preserves exact token positions so `"echo" set -o pipefail`, `` `echo echo` set -o pipefail ``, `set "--" -o pipefail`, and `set '' -o pipefail` never collapse quoted tokens into whitespace and shift `set` or `-o pipefail` into command/option position. Using `\\[\s\S]` prevents quote-parity inversion on double-quoted `\\\n` continuations.

2. **`hasPipefailBeforePipe(unquoted, pipeIndex)`**:
   - Slices `let before = unquoted.slice(0, pipeIndex);` (where `pipeIndex` is the exact index of the `|` character).
   - Repeatedly strips completed `(...)` subshell groups (`while (/\([^()]*\)/.test(before)) before = before.replace(/\([^()]*\)/g, ' \x01 ');`) so `(set -o pipefail; echo ok) && npm test | tail -20` neither leaks subshell options nor shifts subsequent tokens into command position.
   - Locates the **last** command-list separator in `before` using `const sepRe = /&&|\|\||(?<![|><&])&(?!&|>)|[;\n]/g;` (note `(?!&|>)` excludes both `&&` and bash combined redirections `&>` / `&>>`, and `(?<![|><&])` excludes `2>&1` and `|&`). If none exists, returns `false` (so `set -o pipefail | npm test | tail -20` never counts as enabling `pipefail`).
   - Takes `const prior = before.slice(0, lastSepEnd);` (**including** the terminating separator so a trailing background `&` is visible).
   - Splits `prior` into sequential lists on `[;\n]`. For each sequential list:
     - Splits on background operator `/(?<![|><&])&(?!&|>)/`. In POSIX sh/bash, every segment **before** a single `&` runs asynchronously in a background subshell (so `set -o pipefail &` and `set -o pipefail && true &` do NOT affect the current shell) and is **discarded**. Only the final segment after the last `&` (which is the whole list when no `&` is present, or empty when the list ended with `&`) runs in the current foreground shell.
     - Splits that foreground `and_or` list into pipeline items on `/&&|\|\|/`, skips empty items and any item containing `|` (pipeline subshells like `true | set -o pipefail`), then splits past any unclosed outer subshell `(` or current-shell brace group `{` delimiter (`/[({]/`, so `(set -o pipefail && npm test | tail -20)` and `{ set -o pipefail; npm test | tail -20; }` can inspect `set -o pipefail` inside the group), and inspects the first whitespace-delimited command word (`tokens[0]`):
       - **`set`**: iterates `i = 1..tokens.length - 1`. Each option token MUST match `/^([+-])([a-zA-Z]+)$/` — on the **first** token that does not match (including `--`, `-`, sentinel `'\x01'`, or any positional argument like `foo`), `break` immediately (matching POSIX/bash `set` option termination). For each matching bundle `(sign, flags)`, iterates every letter `ch` in `flags`; whenever `ch === 'o'`, consumes `const opt = tokens[++i]` and if `opt === 'pipefail'`, sets `enabled = (sign === '-')`. This handles `-o pipefail`, `-euo pipefail`, `-oe pipefail`, `-o errexit -o pipefail`, and disabling via `+o pipefail` or `+oe pipefail`.
       - **`setopt` / `unsetopt`** (zsh): iterates `tokens[1..]`, breaking at `--`; matches `/^pipe_?fail$/i` (`enabled = (cmd === 'setopt')`) and `/^no_?pipe_?fail$/i` (`enabled = (cmd === 'unsetopt')`).
   - Returns `enabled`.

3. **`isPipedWithoutPipefail(command)`**:
   - Computes `const unquoted = stripShellQuotesAndComments(command);`.
   - Iterates over **every** unquoted single pipe matching `/(^|[^|>])\|(?!\|)/g` (matching `|` and `|&`, never `||` and never POSIX noclobber redirection `>|`).
   - For each match `m`, computes the exact pipe character position `const pipeIndex = m.index + m[1].length;` and calls `hasPipefailBeforePipe(unquoted, pipeIndex)`.
   - If **any** pipe returns `false`, immediately returns `true` (catching multi-pipe bypasses like `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`).
   - If zero pipes are found or every pipe has `pipefail` active, returns `false`.

Update **`normalizeCommand(command)`**:
- Normalize `\r\n` / `\r` to `\n`, collapse horizontal whitespace `[ \t]+` to `' '`, and `.trim()`.
- Strip repeated leading prefixes (in any order) terminated by `&&`, `;`, or `\n`:
  - `cd <dir>`: `cd\s+\S+`
  - Option-enabling `set` (supporting mid-bundle `o` like `set -oe pipefail`, `set -euo pipefail`, `set -o errexit -o pipefail`, `set -o pipefail -e`, and standalone `set -e;` before `set -o pipefail && ...`, with option names constrained to `[a-zA-Z][a-zA-Z0-9_-]*` only when a flag bundle contains `o`, and explicitly NOT stripping `+` flags, `--`, or positional operands):
    `set(?:\s+(?:-[a-zA-Z]*o[a-zA-Z]*\s+[a-zA-Z][a-zA-Z0-9_-]*|-[a-np-zA-Z]+))+`
  - Zsh `setopt` with one or more option names (for example `setopt pipefail`, `setopt PIPE_FAIL`, `setopt errexit pipefail`), explicitly excluding any `no_?pipe_?fail` option (case-insensitive) and `unsetopt`:
    `setopt(?:\s+(?![nN][oO]_?[pP][iI][pP][eE]_?[fF][aA][iI][lL]\b)[a-zA-Z][a-zA-Z0-9_-]*)+`
- Collapse remaining whitespace (`\s+` -> `' '`).
- Strip fd redirections (`[12]?>&[12]`) and `/dev/null` redirections (`[12]?>\s*\/dev\/null`) **before** stripping trailing pipes, so both `npm test 2>&1 | tail -20` and `npm test | tail -20 2>&1` normalize cleanly to `npm test`.
- Strip trailing `|&? tail` / `|&? head` **repeatedly** via `/(?:\s*\|&?\s*(?:tail|head)(?:\s+-n\s*[+-]?\d+|\s+[+-]\d+)?)+$/` (requiring `-n` before unsigned counts like `tail -n20` / `tail -n 20` / `tail -n +20`, or an explicit leading sign `[+-]` without `-n` like `tail -20` / `head -50`, so bare filenames like `tail 20` or commands like `tail20` are untouched, and chained pipelines like `npm test | tail -20 | head -5` normalize cleanly to `npm test`).
- Collapse final whitespace and `.trim()`.
- Note on subshells: `normalizeCommand` intentionally does NOT unwrap outer `(...)` subshells; subshell-wrapped commands like `(set -o pipefail && npm test | tail -20)` remain distinct command keys and do not alias `npm test`.

Update **`recordResult(payload, options)`**:
- Capture `const rawCommand = commandOf(payload);` and `const key = normalizeCommand(rawCommand);`.
- Keep `if (!key || isProbe(key)) return null;` (`isProbe(key)` returns `true` when every shell segment in the normalized command is a read-only probe utility such as `grep`, `rg`, `ls`, `cat`, `head`, `tail`, `test`, `diff`, `find`, `stat`, or `command -v`/`-V`, whose non-zero exit is a normal answer rather than a command failure and therefore must not affect strikes or `pendingEdit`).
- Add the fast-path guard **before** `withLedgerLock(file, ...)`:
  `if (!failed(payload) && isPipedWithoutPipefail(rawCommand)) return null;`
  This avoids unnecessary lockfile acquisition and disk reads on unverified piped zero exits, while preserving `sessionState.fixHold`, `sessionState.commands[key]`, and `sessionState.pendingEdit` intact.
- When `failed(payload)` is `true`, the guard is skipped: `npm test | tail -20`, `npm test | head -n 50`, `npm test | tail -20 | head -5`, and `set -o pipefail && npm test | tail -20` all normalize to `npm test` and increment strikes and fix attempts on `npm test`.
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
- **Cons:** False-positives on legitimate technical diagnoses such as `Root cause: unknown flag --foo caused exit 2`, `Root cause: Node cannot find ./utils.js`, `Root cause: the TLS certificate is unverified`, or `Root cause: cache key omits tenant id so it is not found on lookup`.
- **Reason for Rejection:** Subject-scoped, predicate-bounded, and clause-initial context matching avoids trapping agents on genuine diagnoses while catching disclaimers.

## Risks, Constraints & Mitigations

- **Subshell, background `&`, quote-collapse, comment, backtick, bundled-flag, and multi-pipe `pipefail` bypasses:** Mitigated by single-pass `stripShellQuotesAndComments` (with `'\x01'` sentinel replacement, `\\[\s\S]` line-continuation support, backtick stripping, and `#` comment stripping including after `)`), completed `(...)` subshell stripping, background `&`-job discarding, POSIX-faithful `set` bundled-flag iteration terminating on any non-flag token, list-terminator enforcement before the pipe, and checking **every** unquoted pipe in `isPipedWithoutPipefail`.
- **Intentional heuristic limits (accepted trade-offs):**
  - Lightweight lexical scanning does not build a full POSIX shell AST: ANSI-C quoting (`$'...'`), heredocs (`<<EOF`), command-substitution exit masking (`set -o pipefail; echo $(npm test | tail -20)`), unexecuted control-flow branches (`false && set -o pipefail; ...`, `true || set -o pipefail; ...`), uninvoked function definitions (`f() { set -o pipefail; }`), inline `#` comments inside `normalizeCommand` (`set -o pipefail # note\nnpm test | tail -20`), and `case` pattern alternation (`a|b)`) are out of scope.
  - Because `ROOT_CAUSE_RE` captures to end-of-line (`[^\n]{15,}`), a single-line message mixing an uncertain clause and a real diagnosis on the same line (without a second `Root cause:` line) may be rejected; stating the concrete diagnosis on its own `Root cause:` line releases the hold.
  - Subshell-wrapped commands (`(set -o pipefail && npm test | tail -20)`) are not unwrapped by `normalizeCommand` and are tracked under their own key rather than aliasing `npm test`.
- **Latency:** Local synchronous regex/token scans on single commands and short assistant lines stay well under the `<5ms` hook latency budget, and checking `isPipedWithoutPipefail` before `withLedgerLock` eliminates lockfile contention on unverified piped zero exits.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `UNCERTAIN_CAUSE_PATTERNS` / `isUncertainRootCause` and apply in `hasRootCauseStatement`; add `stripShellQuotesAndComments`, `hasPipefailBeforePipe`, `isPipedWithoutPipefail`; update `normalizeCommand` to handle CRLF, leading `cd`/`set`/`setopt` prefixes, redirections before repeated trailing `|&? tail|head`, and `tail -n20`; add pre-lock `isPipedWithoutPipefail` pass guard in `recordResult`; export `isUncertainRootCause` and `isPipedWithoutPipefail`)
- `tests/three-strikes-gate.test.js` (Modify: add TDD regression tests for uncertain root-cause rejection, genuine diagnosis preservation across system-artifact false-positive cases, piped failure matching, piped zero-exit non-clearing without `pipefail`, piped zero-exit clearing with `pipefail`, and shell-parsing edge cases)
- `.changeset/three-strikes-debugging-nudge-gaps.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. **TDD Red phase:** Add regression tests in `tests/three-strikes-gate.test.js` covering:
   - `hasRootCauseStatement` rejecting `'Root cause: the root cause is still unknown to me'`, `'Root cause: unclear why the parser failed'`, `'Root cause: not yet found after reading the logs'`, `'Root cause: the root cause isn\'t clear from the stack trace'`, `'Root cause: it isn\'t known why the test failed'`, `'Root cause: the actual cause hasn\'t been determined yet'`, `'Root cause: I don’t know why the test failed'`, `'Root cause: needs more investigation before editing'`, `'Root cause: we haven\'t figured out why it fails'`, and end-to-end `evaluatePre` keeping `fixHold` active on those statements while releasing on a subsequent concrete diagnosis.
   - `hasRootCauseStatement` accepting genuine diagnoses that mention system artifacts (`unknown flag --foo caused the CLI to exit 2`, `unknown host api.internal in /etc/hosts inside container`, `unverified TLS certificate rejected by undici client`, `Node cannot find ./utils.js because tsconfig paths are not aliased`, `the TLS certificate is unverified in the sandbox container`, `the TLS connection was not established before write()`, `cache key omits tenant id so it is not found on lookup`, `we didn't know the API returns 204 so JSON.parse threw on empty body`, `config file not found when cwd is relative`, `session cache was not cleared on logout`).
   - `recordResult` / `evaluatePre` / `normalizeCommand`:
     - Piped failures (`npm test | tail -20`, `npm test | head -n 50`, `npm test | tail -n20`, `npm test | tail -20 2>&1`, `npm test | tail -20 | head -5`) still normalize to `npm test` and increment strikes / fix attempts; bare filename `npm test | tail 20` is untouched.
     - Piped zero exits without `pipefail` (`npm test | tail -20`, `npm test | head -n 50`) do NOT clear `fixHold`, `commands['npm test']`, or `pendingEdit`.
     - Piped zero exits WITH `pipefail` (`set -o pipefail && npm test | tail -20`, `set -euo pipefail; npm test | head -20`, `set -oe pipefail && npm test | tail -20`, `set -e; set -o pipefail && npm test | tail -20`, `set -o pipefail -e && npm test | tail -20`, multiline `set -o pipefail\r\nnpm test | tail -20`, `setopt PIPE_FAIL; npm test | tail -20`, `setopt errexit pipefail; npm test | tail -20`, chained `set -o pipefail && npm test | tail -20 | head -5`, and `set -o pipefail && npm test &> out.log | tail -20`) DO normalize to `npm test` and clear `fixHold` and strikes.
     - Shell bypasses rejected as unreliable passes: `set +o pipefail && npm test | tail -20`, `set -o pipefail && set +oe pipefail && npm test | tail -20`, `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`, `set -- -o pipefail && npm test | tail -20`, `set foo -o pipefail && npm test | tail -20`, `set "" -o pipefail && npm test | tail -20`, `"echo" set -o pipefail && npm test | tail -20`, `echo set -o pipefail && npm test | tail -20`, `# set -o pipefail\nnpm test | tail -20`, `` echo `set -o pipefail` && npm test | tail -20 ``, `(set -o pipefail; echo ok) && npm test | tail -20`, `set -o pipefail & npm test | tail -20`, `set -o pipefail && true & npm test | tail -20`, `set -o pipefail | npm test | tail -20`, `npm test | tail -20; set -o pipefail`, and double-quoted line-continuation parity bypass (`echo "a\\\nb" && echo "set -o pipefail && x" && npm test | tail -20`).
     - Non-pipe constructs still clear holds on zero exit: quoted pipes (`node --test --test-name-pattern "a|b"`), noclobber redirection (`npm test >| out.log`), commented pipes (`npm test # a | b`), and escaped pipes (`echo a\|b`).
   - Run `node --test tests/three-strikes-gate.test.js` and verify the new tests fail before editing `scripts/three-strikes-gate.js`.
2. **TDD Green phase:** Implement the changes specified in Technical Plan §1 and §2 in `scripts/three-strikes-gate.js` and export `isUncertainRootCause` and `isPipedWithoutPipefail`.
3. **Verification & Changeset:**
   - Run `node --test tests/three-strikes-gate.test.js`, plus sibling PR-discipline gate test suites sharing `config/pr-discipline.json` (`tests/reply-discipline-gates.test.js`, `tests/pr-discipline-gates.test.js`), and the repo test suite (`npm test`).
   - Create `.changeset/three-strikes-debugging-nudge-gaps.md`.
   - Run `node scripts/changeset-check.js --base=origin/main` (enforces valid changesets for release-relevant changes) and `node scripts/design-review-gate.js check --base origin/main` (enforces the stamped Elephant-Goldfish Model design review on `>= 20` changed lines in gate-logic paths).
4. **Draft PR:** Push the branch once and open one draft PR titled `fix: two gaps in the debugging nudge (follow-up to #7013)` with the `Design-Doc: docs/designs/2026-12-28-three-strikes-debugging-nudge-gaps.md` trailer required by `design-review-gate.js`.
