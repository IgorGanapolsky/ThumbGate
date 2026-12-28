# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity (Elephant author)
* **Status:** Proposed (Revision 5 — resolved Round-4 Adversarial Critic Blockers, Majors, and Nits)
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

- Reject non-diagnosis root-cause disclaimers (statements saying the cause is unknown, unclear, or not yet found) in `hasRootCauseStatement(text)` while continuing to accept legitimate technical diagnoses — including clause-initial and mid-clause system-artifact statements (`unknown flag --foo`, `the failure is unknown host api.internal`, `unverified TLS certificate`, `TLS connection was not established`, `Node cannot find ./utils.js`, `unit tests didn't find the bug`, `the parser cannot determine whether the input is YAML or JSON`, `the dynamic port is not yet known before bind()`, `we cannot find ~/.config/app.json in CI`, `the bug was not found by unit tests`, and `cache key omits tenant id so it is not found`).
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
- **Opening normalization inside `isUncertainRootCause(tail)`:** Before matching, normalize a working copy `norm` by stripping Markdown emphasis markers (`/[*_]+/g` -> `''`) and leading wrappers/punctuation (`/^[(\[\s—–-]+/` -> `''`, with `-` last in the character class) so disclaimers like `Root cause: **unknown** at this point`, `Root cause: [unknown] at this point`, or `Root cause: (still unclear from the logs)` do not evade `^`-anchored checks.
- **Shared regex building blocks (all hyphens placed last in character classes so every RegExp compiles cleanly):**
  - `PUNCT_END`: `(?:$|[,.;:!?—–)\]-])`
  - `PRED_BOUNDARY`: `(?:$|[,.;:!?—–)\]-]|\s+(?:to|yet|so\s+far|right\s+now|for\s+now|currently|still|at\s+this|at\s+the\s+moment|why|what|whether|if|how|where|after|from|because|since|due\s+to|pending|without|and|but|or|until|unless|despite|even|when|on|for|as|given|in\s+the\s+(?:logs?|output|trace))\b)`
  - `CAUSE_SUBJECT`: `(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)`
  - `CAUSE_OBJECT`: `(?:(?:the\s+)?(?:root\s+|actual\s+|underlying\s+)?(?:cause|reason|bug|issue|problem|failure)|why|what|where|whether|if|how)\b`
  - `UNCERTAIN_ADJ`: `(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive)`
  - `UNCERTAIN_PRED`: `(?:<UNCERTAIN_ADJ>(?=<PRED_BOUNDARY>)|(?:tbd|not\s+(?:yet\s+)?(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated))\b(?!\s+by\b))`
  - `NEG_PRED`: `(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)\b(?!\s+by\b)`
- **Four pattern groups in `UNCERTAIN_CAUSE_PATTERNS` (compiled via `new RegExp(..., 'i')` and tested against `norm`):**
  1. **Clause-initial uncertainty (anchored at `^`)**: Matches when `norm` opens (optionally after `still`, `currently`, or `as yet`) with `<UNCERTAIN_PRED>` OR explicit non-diagnosis openers (`not\s+(?:yet\s+)?been\s+<NEG_PRED>`, `(?:needs?|requires?|pending)\s+(?:more\s+|further\s+)?investigation\b`, `to\s+be\s+(?:determined|found|identified|investigated)\b`, `still\s+(?:investigating|debugging|looking\s+into|searching)\b`, `unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell)\b`, or `no\s+idea\b`). Using `<UNCERTAIN_PRED>` ensures adjectival noun phrases (`unknown flag --foo`, `unknown host api.internal`, `unverified TLS certificate`, `unidentified variable foo`) are NOT rejected while predicative disclaimers (`unknown and we should inspect logs first`, `unclear if this is a race condition`, `unknown until reproduced locally`, `[unknown] at this point`) ARE rejected.
  2. **Subject-scoped predicative uncertainty (explicit `\b` and `^` bounds, reusing `<UNCERTAIN_PRED>` and `<NEG_PRED>` so adjectival noun phrases like `the failure is unknown host api.internal` and `it's unknown flag --foo` pass, and passive technical attributions like `the bug was not found by unit tests` pass)**:
     - **Explicit `CAUSE_SUBJECT` anywhere in `norm`**: `\b<CAUSE_SUBJECT>\s+(?:(?:is|was|remains?)\s+(?:(?:still|currently|as\s+yet)\s+)?<UNCERTAIN_PRED>|(?:isn['’]t|wasn['’]t)\s+(?:yet\s+)?<NEG_PRED>|has(?:n['’]t|\s+not)\s+(?:yet\s+)?been\s+<NEG_PRED>)`
     - **Pronoun subjects (`it|this|that`, `it's|that's`) anchored strictly at clause start `^`** (preventing false positives on mid-sentence back-references such as `cache key omits tenant id so it is not found on lookup`), with identical predicate coverage across both branches:
       `^(?:it|this|that)\s+(?:(?:is|was|remains?)\s+(?:(?:still|currently|as\s+yet)\s+)?<UNCERTAIN_PRED>|(?:isn['’]t|wasn['’]t)\s+(?:yet\s+)?<NEG_PRED>|has(?:n['’]t|\s+not)\s+(?:yet\s+)?been\s+<NEG_PRED>)` and `^(?:it['’]s|that['’]s)\s+(?:(?:still|currently|as\s+yet)\s+)?<UNCERTAIN_PRED>`
     - **First-person epistemic state anywhere in `norm`**: `\b(?:i['’]m|we['’]re|i\s+am|we\s+are)\s+(?:(?:still|currently|as\s+yet)\s+)?(?:unsure|uncertain|unclear|not\s+(?:yet\s+)?(?:sure|certain|clear))\b`.
  3. **Temporal "not yet ..." and ongoing investigation (anywhere in `norm`, explicit `\b`)**:
     `\b(?:not\s+yet\s+(?:been\s+)?(?:clear|certain|sure|found|determined|identified|diagnosed|understood|investigated)|(?:needs?|requires?|pending)\s+(?:more\s+|further\s+)?investigation|to\s+be\s+(?:determined|found|identified|investigated)|still\s+(?:investigating|debugging|looking\s+into|searching))\b` (omitting bare `not yet known` so technical statements like `the dynamic port is not yet known before bind()` pass, while `the root cause is not yet known`, `it is not yet known`, and `^not yet known` are still caught by Patterns 1 and 2).
  4. **Epistemic inability (constrained to clause-initial, post-punctuation, or first-person/adverbial subject so third-person software/test subjects like `unit tests didn't find the bug`, `the parser cannot determine whether...`, and `the router cannot tell where...` pass)**:
     - `(?:^|[,;:]\s*|\b(?:i|we)\s+(?:still\s+|currently\s+)?|\b(?:still|currently)\s+)(?:(?:don['’]t|do\s+not|didn['’]t|did\s+not|can['’]t|cannot|couldn['’]t|could\s+not|haven['’]t|have\s+not|hasn['’]t|has\s+not)\s+(?:yet\s+)?(?:know|tell|find|found|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\s+out)|(?:(?:am|are)\s+)?unable\s+to\s+(?:determine|find|identify|pinpoint|diagnose|tell))(?:\s+<CAUSE_OBJECT>|(?=<PUNCT_END>|\s+(?:yet|so\s+far|right\s+now|at\s+this)\b))`
     - Plus `\b(?:have\s+)?no\s+idea\b`.
- **Multi-statement tolerance:** Because `hasRootCauseStatement` iterates over `cleaned.matchAll(ROOT_CAUSE_RE)` and `continue`s on uncertain tails, a later line in the same message containing a concrete diagnosis still releases `fixHold`.

### 2. Guard piped zero exits unless `pipefail` is set

Add three focused shell-inspection helpers in `scripts/three-strikes-gate.js`:

1. **`stripShellQuotesAndComments(command)` (linear character scanner with nested `"$(...)"` support)**:
   - Normalizes `\r\n` / `\r` to `\n`.
   - Helper `skipDollarSubshell(text, start)` consumes a balanced `$(...)` starting at `start` (after `$(`), respecting nested single quotes `'...'`, double quotes `"..."` (which may recursively contain `$(...)`), backticks `` `...` `` (respecting `\` escapes), backslash escapes `\\` + char, unquoted `#` comments, and nested `(` / `)`.
   - Scans characters linearly (`O(n)`, zero regex backtracking) tracking `atTokenBoundary = true`:
     - **Line continuation (`\` followed by `\n`) outside quotes**: skips both characters **without** clearing `atTokenBoundary`, so `echo \\\n# ; set -o pipefail\nnpm test | tail -20` still recognizes `#` as starting a comment, while `a\\\n#` keeps `atTokenBoundary = false` and treats `#` as mid-word.
     - **Other backslash escape (`\` + char) outside quotes**: emits non-whitespace sentinel `'\x01'`, advances by 2, and sets `atTokenBoundary = false`.
     - **Single-quoted `'...'`**: scans to the next `'` (in POSIX sh, `\` is literal inside single quotes), emits `'\x01'`, sets `atTokenBoundary = false`.
     - **Double-quoted `"..."`**: scans to the matching unescaped `"`: skips `\` + any char (including `\n`), and whenever encountering unescaped `$(`, calls `skipDollarSubshell` so inner quotes inside `"$(echo "x; set -o pipefail")"` never prematurely close the outer double-quoted token! Emits a single `'\x01'` for the entire double-quoted span and sets `atTokenBoundary = false`.
     - **Backtick `` `...` ``**: scans to the matching unescaped `` ` `` (skipping `\` + any char so `` \` `` and `\\` do not prematurely close the span), emits `'\x01'`, sets `atTokenBoundary = false`.
     - **Unquoted `#` when `atTokenBoundary === true`**: skips all characters up to (but not consuming) `\n`, emits `' '`, and leaves `atTokenBoundary = true`.
     - **Any other character `ch`**: emits `ch` and sets `atTokenBoundary = /[ \t;&|()\n]/.test(ch)`.
   - Replacing quoted/backtick spans with `'\x01'` preserves exact token positions so `"echo" set -o pipefail`, `` `echo echo` set -o pipefail ``, `set "--" -o pipefail`, and `set '' -o pipefail` never collapse quoted tokens into whitespace and shift `set` or `-o pipefail` into command/option position.

2. **`hasPipefailBeforePipe(unquoted, pipeIndex)` (depth-0 structural scanner)**:
   - Slices `const before = unquoted.slice(0, pipeIndex);` (where `pipeIndex` is the exact index of the `|` character).
   - Evaluates `before` with `scanShellForPipefail(source, initialEnabled, { requireTerminator })`:
     - **Explicit command-position `{` / `}` tracking and redirection-safe `&` detection**:
       - `isBackgroundAmp(s, i)` is `true` only when `s[i] === '&'` and `s[i - 1]` is NOT in `[&><|]` and `s[i + 1]` is NOT in `[&>]` (correctly excluding `&&`, `>&`, `1>&2`, `2>&1`, `2>&-`, `<&0`, `|&`, `&>`, `&>>`).
       - `isCmdPosBraceOpen(s, i)` is `true` only when `s[i] === '{'`, preceded only by `[ \t]*` after start-of-string or `[;\n&|({]`, and followed by `[ \t\n]` (so `${VAR}` and literal `{` arguments like `echo { set -o pipefail` never alter `braceDepth`).
       - `isCmdPosBraceClose(s, i)` is `true` only when `braceDepth > 0`, `s[i] === '}'`, preceded only by `[ \t]*` after start-of-string or `[;\n&|({]`, and followed by end-of-string or `[ \t;\n&|)]`.
     - **Step A — Split `source` into depth-0 sequential list segments `{ text, terminator }`**: Walk `source` tracking `parenDepth` and `braceDepth`. At depth 0 (`parenDepth === 0 && braceDepth === 0`), split on `;`, `\n`, or `isBackgroundAmp(source, i)`, recording each segment's exact `terminator` (`';'`, `'\n'`, `'&'`, or `'EOF'` for the final trailing text).
     - **Step B — Process segments in order**:
       - If `seg.terminator === '&'`, **discard** the entire segment (asynchronous background subshell: discards `set -o pipefail &`, `set -o pipefail && true &`, and `{ echo ok; set -o pipefail; } &`).
       - Otherwise split `seg.text` on depth-0 `&&` / `||` into `andOrItems`.
       - Determine which items are **completed foreground items** vs. the **trailing unclosed-group candidate**:
         - If `seg.terminator === 'EOF' && requireTerminator`: `completedItems = andOrItems.slice(0, -1)` and `trailingItem = andOrItems[andOrItems.length - 1]`.
         - Otherwise: `completedItems = andOrItems` and `trailingItem = null`.
       - For each `item` in `completedItems`:
         - If `item` contains a depth-0 single `|` (not `||` and not `>|`), **discard** the entire pipeline (prevents piped subshells like `true | { echo ok; set -o pipefail; }` from mutating foreground state).
         - Trim `item`. If empty, skip.
         - If `item.startsWith('(')`: **discard** the entire item (covers both bare `(set -o pipefail; echo ok)` and redirected `(set -o pipefail) 2>&1` subshells, because a depth-0 completed item starting with `(` is always a subshell).
         - If `isCmdPosBraceOpen(item, 0)`: find its matching depth-0 closing `}` at `closeIdx`; if found, recursively run `enabled = scanShellForPipefail(item.slice(1, closeIdx), enabled, { requireTerminator: false })` (current-shell brace group); otherwise skip.
         - Otherwise inspect the simple command's whitespace-delimited tokens (`tokens = item.split(/\s+/)`, `cmd = tokens[0]`):
           - **`set`**: iterate `i = 1..tokens.length - 1`. Each option token MUST match `/^([+-])([a-zA-Z]+)$/` — on the **first** token that does not match (including `--`, `-`, sentinel `'\x01'`, or any positional argument like `foo`), `break` immediately. For each matching bundle `(sign, flags)`, iterate every letter `ch` in `flags`; whenever `ch === 'o'`, consume `const opt = tokens[++i]`; if `!opt || !/^[a-zA-Z]/.test(opt)` (for example invalid `set -o -e -o pipefail`), `break` out of the `set` loop immediately; if `opt === 'pipefail'`, set `enabled = (sign === '-')`.
           - **`setopt` / `unsetopt`** (zsh): iterate `i = 1..tokens.length - 1`; break on `--`. Handle `-o` / `+o` explicitly: when `tok === '-o'` or `tok === '+o'`, consume `const opt = tokens[++i]`; if `!opt`, break; invert enable polarity on `+o` (`effectiveEnable = (cmd === 'setopt') === (tok === '-o')`) and match `/^pipe_?fail$/i` (`enabled = effectiveEnable`) or `/^no_?pipe_?fail$/i` (`enabled = !effectiveEnable`). Skip other `-`/`+` flag tokens. For bare option names, match `/^pipe_?fail$/i` (`enabled = (cmd === 'setopt')`) and `/^no_?pipe_?fail$/i` (`enabled = (cmd === 'unsetopt')`).
       - Finally, if `trailingItem !== null` (the final `EOF` item running right up to `pipeIndex` when `requireTerminator: true`):
         - Trim `trailingItem`.
         - If `trailingItem.startsWith('(')` and its `parenDepth` stays `> 0` through the end of `trailingItem` (genuinely unclosed outer subshell, such as `(set -o pipefail && npm test | tail -20)` or `set -o pipefail && (set +o pipefail; npm test | tail -20)`), strip that single leading `(` and recurse: `enabled = scanShellForPipefail(trailingItem.slice(1), enabled, { requireTerminator: true })`.
         - Else if `isCmdPosBraceOpen(trailingItem, 0)` and its `braceDepth` stays `> 0` through the end of `trailingItem` (genuinely unclosed brace group, such as `{ set -o pipefail; npm test | tail -20; }` or `set -o pipefail && { set +o pipefail; npm test | tail -20; }`), strip that single leading `{` and recurse: `enabled = scanShellForPipefail(trailingItem.slice(1), enabled, { requireTerminator: true })`.
         - Otherwise discard `trailingItem` (it is the unseparated start of the current pipeline, such as `set -o pipefail | npm test`).
   - Returns `enabled`.

3. **`isPipedWithoutPipefail(command)`**:
   - Computes `const unquoted = stripShellQuotesAndComments(command);`.
   - Iterates over **every** unquoted single pipe matching `/(^|[^|>])\|(?!\|)/g` (matching `|` and `|&`, never `||` and never POSIX noclobber redirection `>|`).
   - For each match `m`, computes the exact pipe character position `const pipeIndex = m.index + m[1].length;` and calls `hasPipefailBeforePipe(unquoted, pipeIndex)`.
   - If **any** pipe returns `false`, immediately returns `true` (catching multi-pipe bypasses like `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`).
   - If zero pipes are found or every pipe has `pipefail` active, returns `false`.

Update **`normalizeCommand(command)`**:
- Normalize `\r\n` / `\r` to `\n`, collapse horizontal whitespace `[ \t]+` to `' '`, and `.trim()`.
- Strip repeated leading prefixes (in any order) using **horizontal whitespace `[ \t]+` only** inside each prefix (never `\s+`, so arguments cannot cross `\n`) and explicit terminators `(?:[ \t]*(?:&&|;)\s*|[ \t]*\n\s*)`:
  - `cd <dir>`: `cd[ \t]+[^\s;&|]+` (never greedily swallows `;` or `&&` on `cd /repo;npm;echo hi`).
  - Option-enabling `set` (tightened non-backtracking `-[a-np-zA-Z]*o[a-zA-Z]*`, option names `[a-zA-Z][a-zA-Z0-9_-]*`, excluding `+`, `--`, and positional operands):
    `set(?:[ \t]+(?:-[a-np-zA-Z]*o[a-zA-Z]*[ \t]+[a-zA-Z][a-zA-Z0-9_-]*|-[a-np-zA-Z]+))+`
  - Zsh `setopt` with one or more option names on the same line, explicitly excluding `no_?pipe_?fail` (case-insensitive) and `unsetopt`:
    `setopt(?:[ \t]+(?![nN][oO]_?[pP][iI][pP][eE]_?[fF][aA][iI][lL]\b)[a-zA-Z][a-zA-Z0-9_-]*)+`
- Collapse remaining whitespace (`\s+` -> `' '`).
- Strip fd redirections (`/\s*[12]?>&[12]\s*/g` -> `' '`) and `/dev/null` redirections (`/\s*(?:(?<!&)&|[12]?)>\s*\/dev\/null\s*/g` -> `' '`, guarding `&>` with `(?<!&)` so `&& >/dev/null` is never corrupted), then `.trim()` **before** stripping trailing pipes so `npm test | tail -20 2>&1` has no trailing space blocking `$`.
- Strip trailing `|&? tail` / `|&? head` **repeatedly** via `/(?:\s*(?<![|>])\|&?\s*(?:tail|head)(?:\s+-n\s*[+-]?\d+|\s+[+-]\d+)?)+\s*$/` (guarding `|` with `(?<![|>])` so `npm test || tail -20` is never corrupted, requiring `-n` before unsigned counts or an explicit `[+-]` sign without `-n` so bare filenames like `tail 20` or commands like `tail20` are untouched, and stripping chained `| tail -20 | head -5` cleanly).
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
- **Cons:** False-positives on legitimate technical diagnoses such as `Root cause: unknown flag --foo caused exit 2`, `Root cause: the failure is unknown host api.internal`, `Root cause: unit tests didn't find the bug`, `Root cause: the TLS certificate is unverified`, or `Root cause: cache key omits tenant id so it is not found on lookup`.
- **Reason for Rejection:** Subject-scoped, predicate-bounded, and clause-initial context matching avoids trapping agents on genuine diagnoses while catching disclaimers.

## Risks, Constraints & Mitigations

- **Subshell, redirected subshell, piped/backgrounded brace group, unclosed-group `set +o pipefail`, `"$(...)"` nested quote, quote-collapse, `\\\n#` comment, backtick, bundled-flag, `setopt +o pipefail`, and multi-pipe bypasses:** Mitigated by the linear `stripShellQuotesAndComments` scanner (recursively consuming `$(...)` inside `"..."`, handling escapes inside backticks, preserving `atTokenBoundary` across `\\\n`, emitting `'\x01'` sentinels, and stripping unquoted `#` comments including after `)`), depth-0 structural splitting in `scanShellForPipefail` (explicitly preserving segment terminators, discarding `&`-terminated jobs, piped subshells, and completed/redirected `(...)` subshells, and recursing into unclosed trailing `(` / `{` groups so `set +o pipefail` inside them is caught), POSIX-faithful `set` and zsh `setopt` option loops, and checking **every** unquoted pipe in `isPipedWithoutPipefail`.
- **Intentional heuristic limits (accepted trade-offs):**
  - Lightweight lexical/depth-0 scanning does not build a full POSIX shell AST: ANSI-C quoting (`$'...'`), heredocs (`<<EOF`), command-substitution exit masking (`set -o pipefail; echo $(npm test | tail -20)`), unexecuted control-flow branches (`false && set -o pipefail; ...`, `true || set -o pipefail; ...`), uninvoked function definitions (`f() { set -o pipefail; }`), unknown alphabetic `set -o <bogus>` names (as distinct from flag-like `-e`), multi-`o` `normalizeCommand` flag bundles (`set -oo errexit pipefail`), inline `#` comments inside `normalizeCommand` (`set -o pipefail # note\nnpm test | tail -20`), and `case` pattern alternation (`a|b)`) are out of scope.
  - Because `ROOT_CAUSE_RE` captures to end-of-line (`[^\n]{15,}`), a single-line message mixing an uncertain clause and a real diagnosis on the same line (without a second `Root cause:` line) may be rejected; stating the concrete diagnosis on its own `Root cause:` line releases the hold.
  - Subshell-wrapped commands (`(set -o pipefail && npm test | tail -20)`) are not unwrapped by `normalizeCommand` and are tracked under their own key rather than aliasing `npm test`.
- **Latency:** Linear scanning and anchored/bounded regexes on single commands and short assistant lines stay well under the `<5ms` hook latency budget, and checking `isPipedWithoutPipefail` before `withLedgerLock` eliminates lockfile contention on unverified piped zero exits.

## Files

- `scripts/three-strikes-gate.js` (Modify: add `UNCERTAIN_CAUSE_PATTERNS` / `isUncertainRootCause` and apply in `hasRootCauseStatement`; add linear `stripShellQuotesAndComments` with nested `"$(...)"` handling, depth-0 `scanShellForPipefail` / `hasPipefailBeforePipe`, and `isPipedWithoutPipefail`; update `normalizeCommand` to handle CRLF, horizontal-whitespace leading `cd`/`set`/`setopt` prefixes, `(?<!&)&>/dev/null` and redirections before `(?<![|>])`-guarded repeated trailing `|&? tail|head`, and `tail -n20`; add pre-lock `isPipedWithoutPipefail` pass guard in `recordResult`; export `isUncertainRootCause` and `isPipedWithoutPipefail`)
- `tests/three-strikes-gate.test.js` (Modify: add TDD regression tests for uncertain root-cause rejection, genuine diagnosis preservation across system-artifact false-positive cases, piped failure matching, piped zero-exit non-clearing without `pipefail`, piped zero-exit clearing with `pipefail`, and shell-parsing edge cases)
- `.changeset/three-strikes-debugging-nudge-gaps.md` (Create: patch changeset for `thumbgate`)

## Detailed Implementation Plan

1. **TDD Red phase:** Add regression tests in `tests/three-strikes-gate.test.js` covering:
   - `hasRootCauseStatement` rejecting `'Root cause: the root cause is still unknown to me'`, `'Root cause: unclear why the parser failed'`, `'Root cause: not yet found after reading the logs'`, `'Root cause: the root cause isn\'t clear from the stack trace'`, `'Root cause: it isn\'t known why the test failed'`, `'Root cause: it\'s inconclusive from the logs so far'`, `'Root cause: the actual cause hasn\'t been determined yet'`, `'Root cause: I don’t know why the test failed'`, `'Root cause: I don\'t know if the cache is stale or expired'`, `'Root cause: **unknown** at this point in the investigation'`, `'Root cause: [unknown] at this point in the investigation'`, `'Root cause: unknown and we should inspect logs first'`, `'Root cause: unclear if this is a race condition'`, `'Root cause: needs more investigation before editing'`, `'Root cause: after reading logs, couldn\'t determine whether the lock timed out'`, `'Root cause: we haven\'t figured out why it fails'`, and end-to-end `evaluatePre` keeping `fixHold` active on those statements while releasing on a subsequent concrete diagnosis.
   - `hasRootCauseStatement` accepting genuine diagnoses that mention system artifacts (`unknown flag --foo caused the CLI to exit 2`, `the failure is unknown host api.internal in /etc/hosts`, `it's unknown flag --foo passed to the CLI`, `unverified TLS certificate rejected by undici client`, `Node cannot find ./utils.js because tsconfig paths are not aliased`, `unit tests didn't find the bug because the fixture was non-empty`, `the parser cannot determine whether the input is YAML or JSON`, `the router cannot tell where to forward requests when baseUrl is empty`, `the dynamic port is not yet known before bind() so the client connects to 0`, `we cannot find ~/.config/app.json in CI because HOME is ephemeral`, `null check missed empty arrays, and the bug was not found by unit tests because the fixture was non-empty`, `the TLS certificate is unverified in the sandbox container`, `the TLS connection was not established before write()`, `cache key omits tenant id so it is not found on lookup`, `we didn't know the API returns 204 so JSON.parse threw on empty body`, `config file not found when cwd is relative`, `session cache was not cleared on logout`).
   - `recordResult` / `evaluatePre` / `normalizeCommand` / `isPipedWithoutPipefail`:
     - Piped failures (`npm test | tail -20`, `npm test | head -n 50`, `npm test | tail -n20`, `npm test | tail -20 2>&1`, `npm test | tail -20 | head -5`, `npm test &>/dev/null | tail -20`) still normalize to `npm test` and increment strikes / fix attempts; bare filename `npm test | tail 20`, logical OR `npm test || tail -20`, `cd /repo;npm;echo hi`, `npm test && >/dev/null`, and multiline `setopt pipefail\nnpm test && npm run lint` are not corrupted.
     - Piped zero exits without `pipefail` (`npm test | tail -20`, `npm test | head -n 50`) do NOT clear `fixHold`, `commands['npm test']`, or `pendingEdit`.
     - Piped zero exits WITH `pipefail` (`set -o pipefail && npm test | tail -20`, `set -euo pipefail; npm test | head -20`, `set -oe pipefail && npm test | tail -20`, `set -e; set -o pipefail && npm test | tail -20`, `set -o pipefail -e && npm test | tail -20`, `set -o pipefail 1>&2 && npm test | tail -20`, multiline `set -o pipefail\r\nnpm test | tail -20`, `setopt PIPE_FAIL; npm test | tail -20`, `setopt errexit pipefail; npm test | tail -20`, chained `set -o pipefail && npm test | tail -20 | head -5`, and `set -o pipefail && npm test &>/dev/null | tail -20`) DO normalize to `npm test` and clear `fixHold` and strikes; `isPipedWithoutPipefail` returns `false` for `set -o pipefail && npm test &> out.log | tail -20`, `(set -o pipefail && npm test | tail -20)`, and `{ set -o pipefail; npm test | tail -20; }`.
     - Shell bypasses rejected as unreliable passes (`isPipedWithoutPipefail(...) === true` and `fixHold` preserved): `set +o pipefail && npm test | tail -20`, `set -o pipefail && set +oe pipefail && npm test | tail -20`, `set -o -e -o pipefail && npm test | tail -20`, `set -o pipefail && (set +o pipefail; npm test | tail -20)`, `set -o pipefail && { set +o pipefail; npm test | tail -20; }`, `setopt +o pipefail && npm test | tail -20`, `set -o pipefail && true | true && set +o pipefail && npm test | tail -20`, `set -- -o pipefail && npm test | tail -20`, `set foo -o pipefail && npm test | tail -20`, `set "" -o pipefail && npm test | tail -20`, `"echo" set -o pipefail && npm test | tail -20`, `echo set -o pipefail && npm test | tail -20`, `echo { set -o pipefail && npm test | tail -20`, `echo "$(echo "x; set -o pipefail; echo y")" && npm test | tail -20`, `# set -o pipefail\nnpm test | tail -20`, `echo \\\n# ; set -o pipefail\nnpm test | tail -20`, `` echo `set -o pipefail` && npm test | tail -20 ``, `(set -o pipefail; echo ok) && npm test | tail -20`, `(set -o pipefail) 2>&1 && npm test | tail -20`, `true | { echo ok; set -o pipefail; } && npm test | tail -20`, `{ echo ok; set -o pipefail; } & npm test | tail -20`, `set -o pipefail & npm test | tail -20`, `set -o pipefail && true & npm test | tail -20`, `set -o pipefail | npm test | tail -20`, `npm test | tail -20; set -o pipefail`, and double-quoted line-continuation parity bypass (`echo "a\\\nb" && echo "set -o pipefail && x" && npm test | tail -20`).
     - Non-pipe constructs still clear holds on zero exit: quoted pipes (`node --test --test-name-pattern "a|b"`), nested command-sub quotes (`echo "$(echo "a|b")"`), noclobber redirection (`npm test >| out.log`), commented pipes (`npm test # a | b`), and escaped pipes (`echo a\|b`).
   - Run `node --test tests/three-strikes-gate.test.js` and verify the new tests fail before editing `scripts/three-strikes-gate.js`.
2. **TDD Green phase:** Implement the changes specified in Technical Plan §1 and §2 in `scripts/three-strikes-gate.js` and export `isUncertainRootCause` and `isPipedWithoutPipefail`.
3. **Verification & Changeset:**
   - Run `node --test tests/three-strikes-gate.test.js`, plus sibling PR-discipline gate test suites sharing `config/pr-discipline.json` (`tests/reply-discipline-gates.test.js`, `tests/pr-discipline-gates.test.js`), and the repo test suite (`npm test`).
   - Create `.changeset/three-strikes-debugging-nudge-gaps.md`.
   - Run `node scripts/changeset-check.js --base=origin/main` (enforces valid changesets for release-relevant changes) and `node scripts/design-review-gate.js check --base origin/main` (enforces the stamped Elephant-Goldfish Model design review on `>= 20` changed lines in gate-logic paths).
4. **Draft PR:** Push the branch once and open one draft PR titled `fix: two gaps in the debugging nudge (follow-up to #7013)` with the `Design-Doc: docs/designs/2026-12-28-three-strikes-debugging-nudge-gaps.md` trailer required by `design-review-gate.js`.
