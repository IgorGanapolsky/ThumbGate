# Close two gaps in the debugging nudge (follow-up to #7013)

* **Author:** Antigravity
* **Date:** 2026-12-28

## Problem

`scripts/three-strikes-gate.js` (introduced in [PR #7013](https://github.com/IgorGanapolsky/ThumbGate/pull/7013) and `docs/designs/2026-12-19-tg-18-debugging-nudge.md`) enforces two PreToolUse/PostToolUse hook controls driven by hook `payload` (`tool_name`, `tool_input.command`, `tool_input.file_path`, `hook_event_name`, `error`, `tool_response`, `transcript_path`):
- **Command strikes:** Three consecutive failures (`failed(payload) === true`) of the same normalized command block a fourth identical try in `evaluatePre`.
- **Debugging-nudge `fixHold`:** After two failed edit-then-test cycles recorded in `recordResult`, `sessionState.fixHold` blocks further `Edit`/`Write`/`MultiEdit`/`NotebookEdit` calls until `hasRootCauseStatement` finds a post-hold diagnosis, `recordResult` sees `!failed(payload)` for the held command, or the strike window expires.

Two bypasses let `fixHold` and failure strikes clear prematurely:
1. **Non-diagnosis disclaimers release `fixHold`:** `hasRootCauseStatement` only checked length (>=15 non-space chars, >=3 words), accepting `Root cause: the root cause is still unknown to me`, prefixed hedges like `at this point, unclear without more logs`, and `not sure yet`, while real technical diagnoses (such as `unknown flag --foo`, `not found in PATH because ...`, or `the issue was not found in Jira because ...`) must still pass.
2. **Piped zero exits and `set -n` mask failures:** Without `pipefail`, `npm test | tail -20` exits `0` (`!failed(payload)`) even when `npm test` fails, clearing `fixHold` and strikes. Conversely, `set -o pipefail && npm test | tail -20` fails to match `npm test` unless safe `set`/`setopt` prefixes are stripped, while `set -n; npm test` / `noexec` runs never execute `npm test` and must not clear holds or alias `npm test`.

## Goals & Non-Goals

- **Goals:** Reject uncertain root-cause disclaimers and unverified piped/`set -n` zero exits deterministically (`<5ms`, zero dependencies) while preserving legitimate diagnoses, piped-failure strike tracking, and explicit `set -o pipefail` / `set -euo pipefail` / `setopt pipefail` passes.
- **Non-Goals:** Full POSIX shell AST parsing, evaluating external `.bashrc`/`SHELLOPTS`, or judging semantic accuracy of valid technical diagnoses.

## Technical Plan

1. **`isUncertainRootCause(tail)` inside `hasRootCauseStatement(text)`:**
   - Normalize curly quotes (`'`/`’` -> `'`), boundary Markdown `*`/`_`, and leading punctuation before testing `UNCERTAIN_PHRASES`.
   - Reject clause-initial uncertainty (`unknown`/`unclear` before delimiters or epistemic tails), explicit hedge phrases (`still unknown`, `unclear why/whether/without`, `not sure yet`, `cannot be sure`), pronoun or `root`/`actual`/`underlying` cause-noun negations (never bare domain nouns like `the issue was not found in Jira`), investigation-in-progress phrases, `no idea/clue`, and first-person/clause-level inability. Exempt hyphenated `clear-cut` (`clear(?!-)`) and entity `not found in ...` paths.
2. **Strict quote/pipe/noexec guard (`stripShellQuotes`, `skipCmdSubst`, `hasPipefailEnabled`, `hasNoExecMode`, `isPipedWithoutPipefail`, `isUnverifiedPass`):**
   - `stripShellQuotes` tracks `'...'`, `$'...'` backslash escapes, `"..."` with nested `$(...)` via `skipCmdSubst`, unquoted `\` escapes, and unquoted `#` comments, leaving unquoted tokens intact (`>|` noclobber and `||` OR are ignored by `SINGLE_PIPE_RE = /(^|[^|>])\|(?!\|)/g`).
   - `hasPipefailEnabled(before)` splits commands on `[;&\n]+`. Enabling matches top-level `set ... -o pipefail` (excluding `-n`/`noexec`, allowing multiple `-o` flags) or `setopt ... pipefail`; disabling strips leading `(`, `{`, `!` delimiters so subshell/brace overrides (`(set +o pipefail)`, `shopt -uo pipefail`) fail closed to unverified.
   - `LEADING_CMD_PREFIX_RE` excludes `-n` and `noexec` when normalizing `set`/`setopt` prefixes (note `shopt` and quoted `cd "dir"` retain their own command keys and never alias `npm test`). `recordResult` skips clearing on `!failed(payload)` whenever `isUnverifiedPass` detects `hasNoExecMode` or `isPipedWithoutPipefail` (piped failures still increment strikes). Erring toward unverified simply asks the caller to run unpiped.

## Alternatives Considered

- **Full shell AST walker:** Rejected as high complexity and maintenance cost relative to running unpiped when heuristic confidence is false.
- **Global ban on `unknown` / `not found`:** Rejected because valid diagnoses name `unknown flag --foo` or `not found in PATH` / `Jira`.

## Risks & Limits

- Subshell-only enables (`(set -o pipefail) && npm test | tail -20`), `shopt -o -s pipefail` prefixes, or `npm test | tail -20 # comment` normalization miss aliasing and fail conservative (holding until run unpiped).
- Single-line `bash -c "cmd | tail"` masks the inner pipe under quotes and is tracked under its full `bash -c` key rather than aliasing `npm test`.
- Complex unquoted command-substitution forms inside pipelines default to unverified rather than falsely passing.

## Files

- `scripts/three-strikes-gate.js`
- `tests/three-strikes-gate.test.js`
- `.changeset/three-strikes-debugging-nudge-gaps.md`
