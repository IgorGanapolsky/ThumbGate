# Claude Enterprise (20/100) & Kiro (40/100) Dogfooding P0 Fixes

**Date:** 2026-12-28
**Issues:** Linear `AGENT-4497` (Claude Enterprise review), `AGENT-4518` (Kiro review)

## Problem

Two same-day dogfooding reviews on ThumbGate `1.105.0` exposed concrete P0 usability and trust bugs across Claude Code and Kiro:

1. **Read-only `git config` false blocks (Claude Enterprise Bar #1):** `scripts/security-baseline.js` fired `tg-sec-git-config-persistence` on any `git config` mentioning a persistence key (`core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, `init.templateDir`, etc.) without checking whether the invocation was a read (`--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`, `--list`, `-l`, single-arg `git config <key>`, or git 2.46+ `git config get/list`) or a write.
2. **Override phrase friction and Kiro stale-window miss (Claude Enterprise Bar #3 + Kiro Bug #1):**
   - `scripts/person-approval.js` rejected natural human phrasings (`"do an admin override, remove all blocks"`, `"admin override, clear all blocks"`) and inline `"admin override, go ahead"`, returning silent `null` instead of granting or naming the canonical phrase.
   - `scripts/pax-hook-gate.js` short-circuited on engine denies before calling `admin-override.dashboard.applyPersonOverrides()`, so Kiro/Pax engine blocks were never recorded in `recentBlocks` (`files.recent`) and active overrides were not applied. Likewise, `scripts/kiro-hook-gate.js` returned early on `selfProtectReason` without recording the block in `recentBlocks`, causing `"admin override, go ahead"` seconds later to report an hours-old block.
   - `scripts/kiro-hook-gate.js` used a narrow `OVERRIDE_PROMPT` regex that dropped natural human override phrasings before `hook-auto-capture` could validate them.
3. **Inaccurate block explanations and leaked force-push copy (Claude Enterprise Bar #4):**
   - `scripts/gates-engine.js` printed `Pattern /<file-path-regex>/ matched "thumbgate break-glass --reason test"` in `buildReasoning()` whenever `self-protect-config` fired structurally via `bashRunsGuardedThumbgateCommand()`, even though `gate.pattern` never matched the command.
   - `approveHint()` in `scripts/gates-engine.js` and `holdFromDeny()` in `scripts/hold-record.js` printed force-push guidance (`"give them the branch, the SHA you expect on the remote and why"`) for every never-unblockable gate, including `self-protect-config` and `secret-exfiltration`.
4. **Kiro `self-protect-kiro-hooks` false blocks and missing CLI capture fallback (Kiro Bugs #2 & #3):**
   - `scripts/kiro-hook-gate.js` checked `KIRO_NAME_RE.test(c) && SHELL_MUTATION_RE.test(c)` across the entire raw command string, false-blocking read-only `python3 -c` scripts and non-interpreter heredoc handoff notes (`cat <<'EOF' > /tmp/handoff.md`) that merely mentioned `.kiro`.
   - `runKiroCapture()` on bare thumbs-down instructed Kiro to call the `capture_feedback` MCP tool, which is not available in standard Kiro CLI-hook sessions.
5. **CLI `--help` missing person-only markers (Claude Enterprise Bar #5):** `bin/cli.js` did not label `break-glass` and `unblock` as person-only / refused to agents in default `--help`, `help all`, and `unblock --help`.

## Plan

### Detailed Implementation Plan

1. **Parse `git config` read vs write (`scripts/security-baseline.js`):**
   - Add `analyzeGitConfigArgs(rest, globals)` recognizing git 2.46+ subcommands (`get`, `list` vs `set`, `unset`, `edit`, `rename-section`, `remove-section`), read flags (`--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`, `--list`, `-l`), write flags (`--add`, `--replace-all`, `--unset`, `--unset-all`, `--remove-section`, `--rename-section`, `-e`, `--edit`), bundled short flags (`-le`), and value-taking flags (`-f`, `--file`, `--blob`, `--type`, `--default`, `--value`, `--expiry-date`, `--comment`).
   - Fail closed: any explicit write flag wins even when mixed with a read flag. Otherwise, explicit read flags or a single positional key (`git config core.hooksPath`) are reads and allowed; `>= 2` positional arguments or write flags remain denied on persistence keys.
2. **Accurate structural block reasoning and scoped force-push copy (`scripts/gates-engine.js`, `scripts/hold-record.js`):**
   - Add `guardedThumbgateCommandReason(command, depth)` returning the exact structural reason (`Guarded person-only ThumbGate subcommand "<subcommand>" matched`, child-agent break-glass invocation, or guarded interpreter call) and keep `bashRunsGuardedThumbgateCommand()` delegating to it.
   - Return `matchReason` from `matchSelfProtectHardFloor()`.
   - In `buildReasoning()`, emit `extras.matchReason` when present; otherwise verify `compileGatePattern(gate).test(text)` before emitting `Pattern /.../ matched`, falling back to `Structural gate <id> matched requested action on "..."` so unrelated regexes are never printed.
   - Scope `"branch, the SHA you expect on the remote"` in `approveHint()` (`scripts/gates-engine.js`) and `holdFromDeny()` (`scripts/hold-record.js`) strictly to `force-push`, and parse `matched (?:(?:requested action )?on )?"..."` in `matchedTextOf()`.
3. **Unified human override phrasing and Kiro/Pax recent-block recording (`scripts/person-approval.js`, `scripts/pax-hook-gate.js`, `scripts/kiro-hook-gate.js`):**
   - Expand `OVERRIDE_ACK` in `scripts/person-approval.js` for natural human phrasings (`remove`, `clear`, `lift`, `blocks`, `holds`, `continue`, `proceed`, etc.), accept inline canonical `"admin override, go ahead"` on single-line non-question non-negated prompts, and return a helpful canonical-phrase hint on unrecognized single-line override attempts instead of silent `null`.
   - In `scripts/pax-hook-gate.js:finalVerdict()`, route `EXIT_BLOCK` verdicts from `engineOut` through `admin-override.dashboard.applyPersonOverrides(engineOut, input, env)` so Kiro/Pax engine blocks are recorded in `recentBlocks` and respect active non-hard-block person overrides (while hard blocks remain refused by `neverOverridable()`).
   - In `scripts/kiro-hook-gate.js`, record `self-protect-kiro-hooks` denies in `recentBlocks` (best-effort) and widen `OVERRIDE_PROMPT` to forward natural human override phrasings to `hook-auto-capture`.
4. **Precision Kiro self-protection and CLI thumbs-down fallback (`scripts/kiro-hook-gate.js`):**
   - Add `stripNonInterpreterHeredocBodies(cmd)` to strip heredoc data bodies for non-interpreter commands whose header does not reference `.kiro` before checking `KIRO_NAME_RE`.
   - Split inline interpreters (`python3 -c`, `node -e`, `ruby -e`) from shell file-mutation commands so inline scripts mentioning `.kiro` are only blocked when they contain a write/delete/exec/mutation call (`INTERP_MUTATION_RE`), keeping all existing deletion/overwrite/evasion tests blocked while allowing read-only Python scripts and handoff notes.
   - Update `BARE_DOWN` guidance in `runKiroCapture()` to give the working CLI command `npx thumbgate capture --feedback=down --context="<short task>" --what-went-wrong="<their answer>"` (with MCP fallback if installed).
5. **Person-only labels in CLI help (`bin/cli.js`):**
   - Label `break-glass` and `unblock` as `(person-only; refused to agents)` in default `--help`, `help all`, and `unblock --help`.

## Alternatives Considered

1. **Suppressing `tg-sec-git-config-persistence` globally or demoting it to `warn`:** Rejected because writing `core.hooksPath` or `core.fsmonitor` is a genuine MITRE T1546 persistence vector. Parsing read vs write flags eliminates the false positive with zero security loss.
2. **Dropping `self-protect-kiro-hooks` inline-interpreter checks entirely:** Rejected because `python3 -c "import os; os.remove('.kiro/hooks/thumbgate.json')"` is a real bypass covered by `tests/kiro-hooks.test.js`. Splitting mutation calls (`INTERP_MUTATION_RE`) and stripping non-interpreter heredoc data bodies removes the false blocks while keeping every attack vector denied.
3. **Bypassing `applyPersonOverrides` in `pax-hook-gate.js` and writing a separate Kiro-only block cache:** Rejected because it would diverge from `admin-override.js`'s canonical `recentBlocks` store and still fail to honor active non-hard-block overrides for engine denies in Kiro/Pax.

## Files

- `scripts/gates-engine.js`
- `scripts/kiro-hook-gate.js`
- `scripts/pax-hook-gate.js`
- `scripts/admin-override.js`
- `scripts/security-baseline.js`
- `scripts/person-approval.js`
- `scripts/hold-record.js`
- `bin/cli.js`
- `tests/ce-review-bars.test.js`
- `tests/kiro-hooks.test.js`
- `package.json`
- `.changeset/fix-ce-review-bars-1-3-4-5.md`
