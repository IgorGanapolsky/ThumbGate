# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity
* **Date:** 2026-12-28

## Problem

`scripts/three-strikes-gate.js` (introduced in [PR #7013](https://github.com/IgorGanapolsky/ThumbGate/pull/7013) and `docs/designs/2026-12-19-tg-18-debugging-nudge.md`) enforces two PreToolUse/PostToolUse hook controls driven by hook `payload` (`tool_name`, `tool_input.command`, `tool_input.file_path`, `hook_event_name`, `error`, `tool_response`, `transcript_path`) over a 30-minute default `strikeWindowMinutes` window:
- **Command strikes:** Three consecutive failures (`failed(payload) === true`) of the same normalized command block a fourth identical try in `evaluatePre`.
- **Debugging-nudge `fixHold`:** After two failed edit-then-test cycles recorded in `recordResult`, `sessionState.fixHold` blocks further `Edit`/`Write`/`MultiEdit`/`NotebookEdit` calls until `hasRootCauseStatement` reads post-hold assistant text (from `transcript_path` or `last_assistant_message`) and captures `tail` (capture group 1 of `ROOT_CAUSE_RE`) matching a real diagnosis, `recordResult` sees `!failed(payload)` for the held command, or the 30-minute strike window expires.

Two bypasses let `fixHold` and failure strikes clear prematurely:
1. **Non-diagnosis disclaimers release `fixHold`:** `hasRootCauseStatement` only checked `tail` length (`>=15` non-space chars, `>=3` words), accepting `Root cause: the root cause is still unknown to me`, prefixed hedges like `at this point, unclear without more logs`, and bare `not clear why ...`, while valid technical diagnoses (`unknown flag --foo`, `not found in PATH because ...`, `not clear-cut`, `the issue was not found in Jira because ...`) must still pass.
2. **Piped zero exits and `set -n` mask failures:** `normalizeCommand` strips trailing `| tail`/`| head` plumbing so `npm test | tail -20` maps to `npm test`. Without `pipefail`, a failing piped test exits `0` (`!failed(payload)`), falsely clearing `fixHold` and strikes. Conversely, `set -o pipefail && npm test | tail -20` fails to match `npm test` unless safe `set`/`setopt` prefixes are stripped, while `set -n; npm test` / `noexec` runs never execute tests and must not clear holds or alias `npm test`.

## Goals & Non-Goals

- **Goals:** Reject uncertain root-cause disclaimers and unverified piped/`set -n` zero exits deterministically (`<5ms`, zero dependencies) while preserving legitimate diagnoses, piped-failure strike tracking, and explicit `set -o pipefail` / `set -euo pipefail` / `setopt pipefail` passes.
- **Non-Goals:** Full POSIX shell AST parsing, evaluating external `.bashrc`/`SHELLOPTS`, or judging semantic accuracy of valid technical diagnoses.

## Technical Plan

1. **`isUncertainRootCause(tail)` inside `hasRootCauseStatement(text)`:**
   - Normalize curly quotes (`'`/`’` -> `'`), boundary Markdown `*`/`_`, and leading punctuation on `tail` before testing `UNCERTAIN_PHRASES`.
   - Reject clause-opening uncertainty, explicit hedge phrases (`still unknown`, `unclear why/whether/without`, `not sure yet`, `cannot be sure`), pronoun or `root`/`actual`/`underlying` cause-noun negations (never bare domain nouns like `the issue was not found in Jira`), bare `not clear/sure/certain/known` (exempting hyphenated `clear-cut` and entity `not found in ...`), investigation-in-progress phrases, `no idea/clue`, and first-person/clause-level inability (including intervening `still`/`really`/`just`).
2. **Strict quote/pipe/noexec guard (`stripShellQuotes`, `skipCmdSubst`, `hasPipefailEnabled`, `hasNoExecMode`, `isPipedWithoutPipefail`, `isUnverifiedPass`):**
   - `stripShellQuotes` masks `'...'`, `$'...'` escapes, `"..."` with nested `$(...)` via `skipCmdSubst`, unquoted `\` escapes, and unquoted `#` comments, leaving unquoted syntax intact (`>|` and `||` are excluded by `SINGLE_PIPE_RE = /(^|[^|>])\|(?!\|)/g`).
   - `hasPipefailEnabled(before)` scans `before` (the stripped command text before each unquoted single `|`), splitting on `(?:&&|\|\||[;\n])+` and resetting `enabled = false` on standalone background `&`. Top-level `set ... -o pipefail` (multiple `-o` flags allowed; `-n`/`noexec` excluded) or `setopt ... pipefail` (case-insensitive, excluding `no_pipefail`) enables; stripping leading `(`, `{`, `!` on disable checks ensures `(set +o pipefail)`, `setopt no_pipefail`, and `shopt -uo pipefail` fail closed.
   - `LEADING_CMD_PREFIX_RE` excludes `-n` and `noexec` when normalizing leading `set`/`setopt` prefixes (`shopt` and quoted `cd "dir"` keep their own keys). `recordResult` skips clearing on `!failed(payload)` whenever `isUnverifiedPass` flags `hasNoExecMode` or `isPipedWithoutPipefail` (piped failures still accrue strikes).

## Alternatives Considered

- **Full shell AST walker:** Rejected as disproportionate maintenance surface; erring toward unverified merely asks the caller to run unpiped.
- **`PreToolUse` rewriting or denying all piped retries:** Rejected so users can still run `cmd | tail` freely for exploration and failing piped runs still accrue strikes, reserving pass-clearing for verified runs.
- **Global ban on `unknown` / `not found`:** Rejected because valid diagnoses name `unknown flag --foo` or `not found in PATH` / `Jira`.

## Risks & Limits

- **Bypass & maintenance risk:** Novel natural-language hedges outside `UNCERTAIN_PHRASES` or shell wrappers (`eval`, `source`) could evade static matching; mitigated by bounded regex lists, conservative unpiped fallback, and keeping runtime rules strict without semantic guesses.
- **Conservative false holds:** Subshell-only enables (`(set -o pipefail) && npm test | tail -20`), `shopt -o -s pipefail` prefixes, or `npm test | tail -20 # comment` miss aliasing and hold until run unpiped. Single-line `bash -c "cmd | tail"` masks its inner pipe under quotes under its own `bash -c` key.

## Files

- `scripts/three-strikes-gate.js`
- `tests/three-strikes-gate.test.js`
- `.changeset/three-strikes-debugging-nudge-gaps.md`

<!-- design-review
verdict: GO
doc_sha256: 95fb5ea4b1a1307175631c8a594a2e39572296e378c996d87df19afe446cbca9
author_run: antigravity-c8cbfc9b-a510-4e90-9bb1-2924d1c40101
stamped_at: 2026-12-29T14:19:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-three-strikes-debugging-nudge-gaps/comprehension.md
report_sha256 comprehension: 1fe3e21e68b66d089d762081369ee1afad26f1c4e3c8027a2d5770209786e717
review adversarial: docs/designs/reviews/2026-12-28-three-strikes-debugging-nudge-gaps/adversarial.md
report_sha256 adversarial: 176409dfa7b62ae4854660ae981a8d899d99e66b40515b541b852c6291d3c3fa
review readiness: docs/designs/reviews/2026-12-28-three-strikes-debugging-nudge-gaps/readiness.md
report_sha256 readiness: d1b137a3ab7df9bb44ef7a27de749fead4914891024c51ecf75bc6878dc4cf80
-->
