# Claude Enterprise (20/100) & Kiro (40/100) Dogfooding P0 Fixes

**Date:** 2026-12-28
**Issues:** Linear `AGENT-4497` (Claude Enterprise dogfooding review, 20/100 across 10 rubric bars) and `AGENT-4518` (Kiro CLI-hook dogfooding review, 40/100)

## Background & Glossary

- **ThumbGate:** Pre-action guardrail engine (`scripts/gates-engine.js` + `scripts/security-baseline.js`) wired into coding agents via host hook adapters (Claude Code `PreToolUse` / `UserPromptSubmit`, Kiro CLI hooks in `scripts/kiro-hook-gate.js`, and Pydantic AI Pax hooks in `scripts/pax-hook-gate.js`).
- **Kiro / Pax shared verdict layer:** Neither Kiro nor Pax supports interactive host approval prompts, so `scripts/kiro-hook-gate.js` reuses `scripts/pax-hook-gate.js:finalVerdict(engineOut, input, { host })` and `verdictToPax()` to combine `gates-engine.js` decisions, `security-baseline.js`, `admin-override.js` overrides, and catastrophic `ALWAYS_BLOCKED` floors into a binary exit code (`EXIT_ALLOW = 0`, `EXIT_BLOCK = 2`).
- **Gate tiers:**
  - *Hard / never-unblockable blocks* (`neverOverridable()` in `scripts/admin-override.js` and `isCatastrophicBaselineGate()` in `scripts/security-baseline.js`): catastrophic destructive commands (`force-push`, `rm-rf-home-or-root`), secret exfiltration, and ThumbGate self-protection (`self-protect-config`, `self-protect-kiro-hooks`, `self-protect-pax-hooks`). These can never be overridden by an agent or chat override.
  - *Overridable blocks:* non-catastrophic policy or security gates that a person may temporarily override in chat (`"admin override, go ahead"`) or in their own terminal (`thumbgate unblock <gate>`).
- **Recent blocks & chat overrides (`recentBlocks` / `files.recent`):** `scripts/admin-override.js` persists recent denies to `recentBlocks` (`files.recent(env)`), keyed by command hash and `session`. When a person submits a chat prompt, the host's prompt hook (`hook-auto-capture` in `bin/cli.js`) invokes `scripts/person-approval.js:grantOverrideFromPrompt()`, which looks up the newest block within a 60-minute window (`OVERRIDE_RECENT_MS`) for that session and grants an audited, time-boxed rule disable (or refuses if hard-blocked).
- **Holds (`scripts/hold-record.js` & `scripts/send-gate.js`):** Every deny ends with a machine-readable `thumbgate-hold: {...}` JSON line produced by `holdFromDeny(result, approveLine)` telling the agent whether it can clear the block (`agentCanClear`) and its `safeNextStep`. Separately, thumbs-down feedback can arm a send hold released by `send-gate.js` (`applyThumbHold`) on phrases such as `"clear all holds"`.
- **Person-only CLI commands:** `break-glass` (short-TTL emergency hook-settings recovery) and `unblock` (time-boxed override of one non-catastrophic gate) enforce caller checks (`shellCallerLooksLikeAgent` in `scripts/person-approval.js`) and `self-protect-config` bash guards so agents cannot run them.

## Problem

Two same-day dogfooding sessions on ThumbGate `1.105.0` exposed five P0 accuracy and usability bugs:

1. **Read-only `git config` false blocks (`AGENT-4497` Bar #1):** `scripts/security-baseline.js` fired `tg-sec-git-config-persistence` on any `git config` mentioning a persistence key (`core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, `init.templateDir`, etc.) without distinguishing reads (`--get`, `--list`, `-l`, single-arg lookup, git 2.46+ `get/list`) from writes.
2. **Inaccurate block explanations and leaked force-push copy (`AGENT-4497` Bar #4):**
   - `scripts/gates-engine.js:buildReasoning()` printed `Pattern /<file-path-regex>/ matched "thumbgate break-glass --reason test"` whenever `self-protect-config` fired structurally via `bashRunsGuardedThumbgateCommand()`, even though `gate.pattern` never matched the command.
   - `approveHint()` (`scripts/gates-engine.js`) and `holdFromDeny()` (`scripts/hold-record.js`) printed force-push guidance (`"give them the branch, the SHA you expect on the remote and why"`) on every never-unblockable gate, including `self-protect-config` and `secret-exfiltration`.
3. **Override phrase friction and Kiro/Pax stale-window miss (`AGENT-4497` Bar #3 + `AGENT-4518` Bug #1):**
   - `scripts/person-approval.js` rejected natural human phrasings (`"do an admin override, remove all blocks"`, `"admin override, clear all blocks"`) and inline `"admin override, go ahead"`, returning silent `null`.
   - `scripts/pax-hook-gate.js:finalVerdict()` returned immediately on `EXIT_BLOCK` from `engineOut` before calling `applyPersonOverrides()`, so Kiro/Pax engine blocks were never recorded in `recentBlocks` and ignored active person overrides. Similarly, `selfProtectReason` early returns in `kiro-hook-gate.js` and `pax-hook-gate.js` never wrote to `recentBlocks`, causing `"admin override, go ahead"` seconds later to report a stale hours-old block.
   - `scripts/kiro-hook-gate.js` used a narrow `OVERRIDE_PROMPT` regex that dropped natural human phrasings before `hook-auto-capture` saw them, and returned empty stdout on child failure.
4. **Kiro `self-protect-kiro-hooks` false blocks and broken bare thumbs-down instruction (`AGENT-4518` Bugs #2 & #3):**
   - `scripts/kiro-hook-gate.js` tested `KIRO_NAME_RE.test(c) && SHELL_MUTATION_RE.test(c)` over the raw command string, false-blocking read-only `python3 -c` scripts and plain `cat <<'EOF' > /tmp/handoff.md` handoff notes that merely mentioned `.kiro`.
   - On a bare thumbs-down (`BARE_DOWN`), `runKiroCapture()` instructs Kiro to ask `"What should I do instead?"` and save the answer — previously telling Kiro to call `capture_feedback`, an MCP tool absent in standard Kiro CLI-hook sessions.
5. **CLI `--help` missing person-only labels (`AGENT-4497` Bar #5):** `bin/cli.js` omitted person-only / refused-to-agents labels on `break-glass` and `unblock` in default `--help`, `help all`, and `unblock --help`.

## Goals & Non-Goals

**Goals**
- Eliminate false blocks on read-only `git config` queries, read-only inline Python scripts mentioning `.kiro`, and single plain-document `cat` heredocs writing outside `.kiro` without weakening any persistence or self-protection security invariant.
- Guarantee every Kiro and Pax deny (engine, baseline, or self-protect) is recorded in `recentBlocks` with session scope while preserving `security-baseline` and `ALWAYS_BLOCKED` enforcement even when an engine gate is overridden.
- Accept natural human admin-override phrasings and inline `"admin override, go ahead"` without hijacking `send-gate.js` hold-release phrases (`"clear all holds"`).
- Report exact structural block reasons and gate-appropriate next-step copy, give Kiro a working CLI capture command on bare thumbs-down, and mark person-only commands clearly in CLI help.

**Non-Goals**
- Changing Kiro/Pax handling of `security-baseline` `ask` verdicts (which remain non-blocking `EXIT_ALLOW` per the existing `pax-hook-gate.js` contract; converting promptless `ask` verdicts to blocks is tracked separately).
- Changing the 1-thumb auto-promotion threshold (`auto-promote-gates.js`) or consolidating global vs per-project stats counters (tracked separately in Wave 2 of `AGENT-4497` / `AGENT-4518`).
- Changing Claude Code or Kiro hook JSON wire protocols or relaxing any `neverOverridable` / catastrophic hard floor.

## Proposed Architecture

### PreToolUse Pipeline (Kiro & Pax)
1. `runKiroGate` / `runPaxGate` runs host-specific `selfProtectReason()`. On deny, it calls `admin-override.dashboard.recordRecentBlock()` (using `payload.session_id || KIRO_SESSION_ID || THUMBGATE_SESSION_ID`) before exiting `EXIT_BLOCK`.
2. Otherwise `gates-engine.runAsync(input)` evaluates declarative and structural gates (`matchSelfProtectHardFloor()` attaches exact `matchReason` for `buildReasoning()`).
3. `pax-hook-gate.js:finalVerdict(engineOut, input, { host })` enforces strict ordering:
   - If `engineOut` is `EXIT_BLOCK`, pass it through `applyPersonOverrides(engineOut, input, env)` so the deny is recorded in `recentBlocks` and active non-hard-block overrides are checked.
   - If the overridden verdict is **still** `EXIT_BLOCK`, return it immediately.
   - If `applyPersonOverrides` cleared/downgraded `engineOut`, assign `effectiveEngineOut = overridden` and **continue** into `baseline.applyBaseline(effectiveEngineOut, input, { env, host })`, override check on baseline denies, and the `ALWAYS_BLOCKED` / `isCatastrophicBaselineGate` backstop — guaranteeing an overridden engine gate can **never** bypass `security-baseline` or catastrophic floors.

### UserPromptSubmit Override & Hold Pipeline (Claude Code & Kiro)
1. In Kiro, `runKiroCapture` checks `isExplicitThumb`, `send-gate.isReleasePrompt`, and `OVERRIDE_PROMPT` (aligned with `person-approval.js`'s `OVERRIDE_FILLER`), forwarding matching prompts with `session_id` to `bin/cli.js hook-auto-capture`. On non-zero child exit for an override prompt, it surfaces an explicit error line rather than silent empty output.
2. In `bin/cli.js hook-auto-capture`, `grantOverrideFromPrompt()` runs before `send-gate.applyThumbHold()`. Because `OVERRIDE_ATTEMPT_HINT_RE` deliberately excludes `holds?`, hold-release commands (`"clear all holds"`, `"remove all holds"`, `"lift all holds"`) return `null` from `grantOverrideFromPrompt()` and flow cleanly to `send-gate.js`.

## Plan

### Phased Implementation Plan

#### Phase 1 — `git config` read/write parsing, accurate structural reasoning, and CLI help (`AGENT-4497` Bars #1, #4, #5)

1. **Parse `git config` read vs write (`scripts/security-baseline.js`):**
   - Add `analyzeGitConfigArgs(rest, globals)` where `rest` is the argument array after `git config` and `globals` is the array of `git` pre-subcommand options (e.g. `--global`).
   - Recognize git 2.46+ subcommands (`get`, `list` vs `set`, `unset`, `edit`, `rename-section`, `remove-section`) both at `rest[0]` and after leading flags (e.g. `git config --global set core.hooksPath /tmp/x`), exact read flags (`--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`, `--list`, `-l`), read-subcommand-scoped flags (`--all`, `--regexp`, `--url` allowed **only** after `get`/`list` when `!hasWriteFlag`, keeping `git config set --all` denied), write flags (`--add`, `--replace-all`, `--unset`, `--unset-all`, `--remove-section`, `--rename-section`, `-e`, `--edit`), exact value-taking flags (`-f`, `--file`, `--blob`, `-t`, `--type`, `--default`, `--value`, `--comment` — excluding boolean `--expiry-date`), exact read-safe boolean modifiers (`GIT_CONFIG_SAFE_BOOL_FLAGS`, including `--show-names` and `--bool-or-str`), and left-to-right short-flag cluster parsing (breaking immediately when `f` or `t` appears with an attached value such as `-tbool`, `-flocal`, `-fconf`, and consuming the next token only when `f`/`t` is the last character as in `-lf <file>`).
   - Fail closed on Git's `parse-options` unique-prefix abbreviations: any `--*` flag outside the exact known read/write/value/safe-bool sets flips both `hasWriteFlag = true` and `global = true`, `--gl*` / `--sy*` prefixes flip `global = true`, and `checkGit` checks every positional token in `cfg.keys` against the persistence key list so an unrecognized or abbreviated flag (`--ty`, `--fil`, `--com`, `--uns`, `--gl`, `--sy`) can never hide a persistence key in `pos[1]` or evade global-scope checks.
   - Otherwise, an explicit read flag/subcommand or a single positional key (`git config core.hooksPath`) is treated as a read and allowed; `>= 2` positional arguments remain denied on persistence keys.
2. **Accurate structural block reasoning, scoped force-push copy, and CLI help (`scripts/gates-engine.js`, `scripts/hold-record.js`, `scripts/unblock.js`, `bin/cli.js`):**
   - Add `guardedThumbgateCommandReason(command, depth)` (where `depth` bounds nested `bash -c` / shell heredoc recursion to `<= 4`) returning the exact structural match reason (`Guarded person-only ThumbGate subcommand "<subcommand>" matched`, child-agent break-glass invocation, or guarded interpreter API call) and delegate `bashRunsGuardedThumbgateCommand()` to it.
   - Return `matchReason` inside `matchDetails` from `matchSelfProtectHardFloor()`, forward it through `matchGate()`, and pass it as `extras` to `buildReasoning(gate, toolName, toolInput, extras)`.
   - In `buildReasoning()`, emit `${extras.matchReason} on "${snippet}"` when `extras.matchReason` is set; otherwise verify `compileGatePattern(gate, toolName).test(text)` before emitting `Pattern /.../ matched`, falling back to `Structural gate <id> matched requested action on "..."`.
   - In `approveHint()` (`scripts/gates-engine.js`), `holdFromDeny()` (`scripts/hold-record.js`), and `refusalFor()` (`scripts/unblock.js`), emit `"branch, the SHA you expect on the remote"` / `--force-with-lease` strictly when `gate === 'force-push'`; all other never-unblockable gates instruct asking the person to run the command in their own terminal and explain why. Update `matchedTextOf()` in `scripts/hold-record.js` to match `matched (?:(?:requested action )?on )?"..."`.
   - Label `break-glass` and `unblock` as `(person-only; refused to agents)` in default `--help`, `help all`, and `unblock --help` in `bin/cli.js`.
   - **Phase 1 Checkpoint:** `node --test tests/ce-review-bars.test.js` passes.

#### Phase 2 — Unified human override phrasing, Kiro/Pax `recentBlocks`, and `finalVerdict` baseline floor (`AGENT-4497` Bar #3 + `AGENT-4518` Bug #1)

3. **Override parsing, `recentBlocks`, session precedence, and `ALWAYS_BLOCKED` parity (`scripts/person-approval.js`, `scripts/admin-override.js`, `scripts/pax-hook-gate.js`, `scripts/kiro-hook-gate.js`, `bin/cli.js`):**
   - Export `recordRecentBlock` and `resolveSessionId` on `dashboardPage` in `scripts/admin-override.js` (when `thumbgate_host === 'kiro'`, resolve `KIRO_SESSION_ID` ahead of an inherited `CLAUDE_SESSION_ID`), add `tg-sec-parse-error`, `shell-nesting-too-deep`, `shell-too-long`, and `shell-too-many-possibilities` to `neverOverridable()`, and check `adminOverride.dashboard.neverOverridable(id)` inside `scripts/unblock.js:refusalFor()` so both chat and CLI overrides refuse them cleanly instead of granting a dead override.
   - In `scripts/person-approval.js`, keep `OVERRIDE_ACK` tight for non-admin overrides while expanding `OVERRIDE_ADMIN_ACK` for explicit `admin override` phrasings (`remove`, `clear`, `lift`, `blocks`, `continue`, `proceed`, etc.), check `OVERRIDE_WITHHELD_RE` against the full prompt before splitting `: reason` / `— reason`, accept inline canonical `"admin override, go ahead"` on single-line non-question non-negated prompts **unless** quoted/backticked, preceded by an explicit thumb, or starting with a meta-documentation/testing verb targeting the override phrase (`OVERRIDE_META_OR_THUMB_RE`, while still allowing ordinary task instructions like `"Copy the file — admin override, go ahead"`), and return a `hintOnly: true` canonical-phrase hint only on anchored block-override attempts (`OVERRIDE_ATTEMPT_HINT_RE`, explicitly excluding `holds?`, ordinary sentences mentioning `"admin override"`, and prompts that already contain `OVERRIDE_INLINE_CANONICAL_RE`). In `bin/cli.js:hookAutoCapture`, skip `grantOverrideFromPrompt` when the prompt begins with an explicit thumb and never early-return on `hintOnly` results so `secret-approve-once`, Stop-hook reminders, `detectFeedbackSignal`, and `applyThumbHold` run first.
   - In `scripts/pax-hook-gate.js:finalVerdict()`, run `applyPersonOverrides(engineOut, input, env)` on engine denies; return early only if the resulting verdict is still `EXIT_BLOCK`, otherwise pass `effectiveEngineOut` into `baseline.applyBaseline` and the `ALWAYS_BLOCKED` / `isCatastrophicBaselineGate` checks, recording `ALWAYS_BLOCKED` backstop denies into `recentBlocks` via `dashboard.recordRecentBlock()` before returning. In `selfProtectReason`, normalize POSIX backslash-newline continuations (`command.replace(/\\\r?\n/g, ' ')`), match `.clai` case-insensitively with non-identifier boundaries (`(^|[^A-Za-z0-9_])\.clai(?=$|[^A-Za-z0-9_])`i, catching `${X:-.clai/...}` and `{.clai,foo}/...`) and `isClaiSettingsPath`, fail closed unconditionally on any `run_code` (`a.code ?? a.source ?? a.command`) referencing `.clai` and on any case-insensitive `shell`/`bash` interpreter (`python*`, `node`, `bun`, `deno`, `tsx`, `ruby`, `perl`, `php`, `lua`, `pwsh`, `osascript`, `g?awk`) or mutating command (including non-`/dev/null`, non-fd-dup output redirections `(?:>>?\|?|<>)\s*(?!\/dev\/null\b|&\d)`, `curl -o`/`--output`, `wget -O`/`--output-document`, `find`, `patch`, `rsync`, `touch`, backup-suffix-tolerant `sed -i*` and `git clean|checkout|restore|reset|stash`) referencing `.clai`, route `run_code` engine denies through `applyPersonOverrides`, and record `self-protect-pax-hooks` denies via `dashboard.recordRecentBlock()` using `dashboard.resolveSessionId()`.
   - Share `dashboard.resolveSessionId(input, env)` across `scripts/admin-override.js`, `scripts/kiro-hook-gate.js`, `scripts/pax-hook-gate.js`, and `bin/cli.js` (`hook-auto-capture` override and `takePendingReminder`).
   - In `scripts/kiro-hook-gate.js`, record `self-protect-kiro-hooks` denies via `dashboard.recordRecentBlock()`, gate `override` on `!thumb && !/\bholds?\b/i.test(text) && OVERRIDE_PROMPT.test(text)` (intentionally omitting `!release` because `send-gate.js:OVERRIDE_HOLD_RE` also matches `"admin override, go ahead"`, while `OVERRIDE_PROMPT` is anchored and requires inline `"admin override, go ahead"` so `"go ahead and document admin override"` stays `override = false` and `"thumbs down, the admin override is broken"` stays a thumb), and return a clear error line if `hook-auto-capture` fails on an override prompt.
   - **Phase 2 Checkpoint:** `node --test tests/chat-admin-override.test.js tests/pax-hook-gate.test.js` passes.

#### Phase 3 — Precision Kiro self-protection, CLI thumbs-down fallback, test registration & changeset (`AGENT-4518` Bugs #2 & #3)

4. **Precision Kiro self-protection and CLI thumbs-down fallback (`scripts/kiro-hook-gate.js`):**
   - Match `.kiro` case-insensitively with non-identifier boundaries (`(^|[^A-Za-z0-9_])\.kiro(?=$|[^A-Za-z0-9_])`i, catching `${X:-.kiro/...}`, `{.kiro,foo}/...`, and `.KIRO/...`) and in the Write/Edit path guard.
   - Add `stripPlainDocumentHeredocBody(cmd)` on the raw command (so trailing-`\` header continuations stay rejected) which strips a heredoc body **only** when the entire command is a single plain `cat` redirect with an **explicitly quoted** delimiter (`<<'EOF'` / `<<"EOF"`), a strict safe redirect target (`[A-Za-z0-9_./+:-]+` with zero backslashes or shell metacharacters), no pipes, command chaining, subshells, interpreters, or non-blank lines after the closing delimiter, and strict `<<` vs `<<-` delimiter indentation matching. After heredoc stripping, normalize POSIX backslash-newline continuations (`stripped.replace(/\\\r?\n/g, ' ')`) before shell mutation and interpreter checks.
   - Evaluate the strict single-command inline Python allowlist (`SINGLE_INLINE_PYTHON_RE` on the un-normalized `stripped` command with an optional shell-metacharacter-free executable path `(?:(?:\/[A-Za-z0-9._+-]+)+\/)?`) **before** `SHELL_FILE_MUTATION_RE` so valid Python comparisons (`len(d) > 0`) or strings (`'find'`, `'install'`) inside a pure-data `python3 -c "..."` snippet (with zero shell redirection, piping, or chaining) are not false-blocked, while requiring strictly ASCII characters (`[^\x00-\x7f]` denied to block Python 3 NFKC homoglyph identifiers such as fullwidth `ｏｐｅｎ`), zero backslashes in either quote style, zero embedded quotes/shell expansion, zero dunder attributes (`__`), strictly allowlisted 4-module pure-data imports (`PY_ALLOWED_IMPORTS`: `json`, `re`, `math`, `csv` — checked on every `import`/`from` token anywhere in the snippet, including after `:`), zero reflection/stream-escape/stdlib-I/O/`file=`/mutation tokens (`PY_DISALLOWED_TOKEN_RE`), and strictly literal single-quoted or double-quoted non-`.kiro` read-only `open(...)` calls (`hasNonReadOnlyOpen()` rejects `*args`, `**kwargs`, variables, ternaries, nested calls, or non-read modes). For all other commands referencing `.kiro`, fail closed using the shared `SHELL_MUTATION_RE` (with trailing `\b` on command names, non-`/dev/null`/non-fd-dup redirections, `curl -o`/`--output`, `wget -O`/`--output-document`, `touch`, `shred`, `patch`, `rsync`, backup-suffix-tolerant `sed -i*`, and `git clean|checkout|restore|reset|stash`) and `INTERP_EXEC_RE` (`python*`, `node`, `bun`, `deno`, `tsx`, `ruby`, `perl`, `php`, `lua`, `pwsh`, `osascript`, `g?awk`) exported from `scripts/pax-hook-gate.js`.
   - Update `BARE_DOWN` guidance in `runKiroCapture()` to instruct Kiro to save the user's answer via `npx thumbgate capture --feedback=down --context="<short task>" --what-went-wrong="<their answer>"` (or the `capture_feedback` MCP tool if installed).
5. **Test registration & changeset (`package.json`, `tests/ce-review-bars.test.js`, `tests/kiro-hooks.test.js`, `tests/pax-hook-gate.test.js`, `.changeset/fix-ce-review-bars-1-3-4-5.md`):**
   - Register `tests/ce-review-bars.test.js` in `package.json` under `test:false-blocks-noise`, isolate `HOME`/`USERPROFILE` in Kiro/Pax `recentBlocks` tests, and record the patch note in `.changeset/fix-ce-review-bars-1-3-4-5.md`.
   - **Phase 3 Checkpoint:** `node --test tests/ce-review-bars.test.js tests/kiro-hooks.test.js tests/pax-hook-gate.test.js tests/chat-admin-override.test.js` passes cleanly (0 failures).

## Risks & Mitigations

- **Risk: Overridden engine gate skipping `security-baseline` in Kiro/Pax.**
  *Mitigation:* `finalVerdict()` never returns early when `applyPersonOverrides` downgrades `engineOut`; it assigns `effectiveEngineOut` and executes `baseline.applyBaseline` plus the `ALWAYS_BLOCKED` / `isCatastrophicBaselineGate` checks unconditionally.
- **Risk: Heredoc stripping or inline-interpreter split introducing a `self-protect-kiro-hooks` bypass.**
  *Mitigation:* `stripPlainDocumentHeredocBody` only activates on a single-command `cat` heredoc with an explicitly quoted delimiter (`<<'EOF'` / `<<"EOF"`), zero pipes/chaining/trailing lines, and no `.kiro` in the header; `selfProtectReason` unconditionally blocks all non-`python3 -c` interpreters referencing `.kiro` and restricts `python3 -c` to `SINGLE_INLINE_PYTHON_RE` with a strict pure-data import allowlist (`PY_ALLOWED_IMPORTS`), zero dunders (`__`), zero reflection/write tokens, and read-only non-`.kiro` `open(...)` calls only. Covered by explicit bypass tests in `tests/kiro-hooks.test.js`.
- **Risk: Override hint regex intercepting `send-gate.js` hold releases.**
  *Mitigation:* `OVERRIDE_ATTEMPT_HINT_RE` and Kiro's `OVERRIDE_PROMPT` explicitly omit `holds?`, preserving `"clear all holds"` / `"remove all holds"` routing to `applyThumbHold`.
- **Operational limits:** `runKiroCapture` runs `hook-auto-capture` synchronously via `spawnSync` with a 14-second timeout; `override-recent-blocks.json` retains the newest `RECENT_KEEP = 50` blocked calls across sessions (60-minute chat-override lookback window).
- **Risk: Inline `"admin override, go ahead"` matching a question, conditional sentence, quoted/meta coding prompt, or thumb prompt.**
  *Mitigation:* `parseOverride()` enforces single-line (`!includes('\n')`), `<= 300` chars, `!includes('?')`, `!OVERRIDE_WITHHELD_RE.test(text)` (`not`, `don't`, `wait`, `if`, `unless`, `until`, etc.), and `!OVERRIDE_META_OR_THUMB_RE.test(text)` (rejecting quoted/backticked mentions, explicit thumbs, and meta-coding verbs like `test`, `document`, `readme`); `bin/cli.js:hookAutoCapture` also skips override parsing when the prompt begins with an explicit thumb.

## Verification Plan

| Fix / Invariant | Test File | Covered Cases (Happy Path + Adversarial Bypasses) |
| --- | --- | --- |
| `git config` read vs write (`AGENT-4497` Bar #1) | `tests/ce-review-bars.test.js` | 18 read forms (`--get`, `-l`, `-lf`, single-arg, `get`, `get --all`, `list`) allowed; 28 write/bypass forms (`set`, `set --all`, `--global set`, `-t path`, `-tbool`, `-flocal`, `-fconf`, `--expiry-date`, `--uns`, `--ty`, `--fil`, `--com`, `--glo`, `--gl`, `--sy`, mixed `--get --add`) denied. |
| Override phrasing, hint scoping, hold-release & thumb isolation (`AGENT-4497` Bar #3) | `tests/ce-review-bars.test.js`, `tests/chat-admin-override.test.js` | Natural human admin-override phrasings & inline canonical phrase accepted; negated/questioned/non-admin refused; anchored block-removal attempts return `hintOnly`; hold releases, `"thumbs down, admin override, go ahead"`, and quoted/meta prompts (`Add a test for "admin override, go ahead"...`, `Document admin override, go ahead in README.md`) never hijacked. |
| Accurate structural reasoning & scoped force-push copy (`AGENT-4497` Bar #4) | `tests/ce-review-bars.test.js` | `self-protect-config` on `thumbgate break-glass` prints exact guarded-subcommand reason (never bogus regex or remote SHA copy); `force-push` keeps branch/SHA guidance. |
| Person-only CLI help (`AGENT-4497` Bar #5) | `tests/ce-review-bars.test.js` | `--help`, `help all`, and `unblock --help` mark `break-glass` and `unblock` as `(person-only; refused to agents)`. |
| Kiro self-protect precision & bypass resistance (`AGENT-4518` Bug #2) | `tests/kiro-hooks.test.js` | Read-only inline Python & quoted handoff heredocs mentioning `.kiro` allowed; 40+ bypasses denied (`*args`/`**kwargs`/`open(p if ")" else p, "w")`, fullwidth NFKC `ｏｐｅｎ`, `if 1: import shutil`, `import\\\nos`, `statistics.sys`, trailing-`\` heredoc continuation, `>|`, `sed -i`, `git checkout`). |
| Kiro/Pax `recentBlocks`, session precedence, `finalVerdict` baseline floor, CLI thumbs-down fallback (`AGENT-4518` Bugs #1 & #3) | `tests/kiro-hooks.test.js`, `tests/pax-hook-gate.test.js` | Isolated `HOME` temp dir; `self-protect-kiro-hooks`, `self-protect-pax-hooks` (`.clai/`, `.clai/*`, `.clai/./settings.json`), `ALWAYS_BLOCKED` `ask`-promoted denies (`unset THUMBGATE_*`), and overridden-engine-gate fallthrough into `security-baseline` all verified; `KIRO_SESSION_ID` takes precedence over inherited `CLAUDE_SESSION_ID`; `runKiroCapture` error path and `npx thumbgate capture` bare thumbs-down guidance verified. |

Verification command:
```sh
node --test tests/ce-review-bars.test.js tests/kiro-hooks.test.js tests/pax-hook-gate.test.js tests/chat-admin-override.test.js
```

## Alternatives Considered

1. **Suppressing `tg-sec-git-config-persistence` globally or demoting it to `warn`:** Rejected because writing `core.hooksPath` or `core.fsmonitor` is a genuine MITRE T1546 persistence vector. Parsing read vs write flags eliminates the false positive with zero security loss.
2. **Importing `gates-engine.js:interpreterScanUnits` and `security-baseline.js:simpleCommands` directly into `kiro-hook-gate.js:selfProtectReason`:** Evaluated, but `selfProtectReason` runs synchronously as a fast zero-overhead front guard before `gates-engine.js` loads (and must remain lightweight and independent of `gates-engine.js` initialization). Restricting heredoc stripping strictly to single-command non-chained `cat` document writes and covering full interpreter paths/APIs achieves the same safety boundary with minimal surface area; any complex shell command falls through to `gates-engine.js` and `security-baseline.js` anyway.
3. **Recording `recentBlocks` only in `kiro-hook-gate.js` without updating `pax-hook-gate.js`:** Rejected because Pax shares `finalVerdict()` and has the exact same `self-protect-pax-hooks` early return, so fixing both keeps Kiro and Pax behavior in parity.

## Files

- `scripts/gates-engine.js`
- `scripts/kiro-hook-gate.js`
- `scripts/pax-hook-gate.js`
- `scripts/admin-override.js`
- `scripts/security-baseline.js`
- `scripts/person-approval.js`
- `scripts/hold-record.js`
- `scripts/unblock.js`
- `bin/cli.js`
- `tests/ce-review-bars.test.js`
- `tests/kiro-hooks.test.js`
- `tests/pax-hook-gate.test.js`
- `package.json`
- `.changeset/fix-ce-review-bars-1-3-4-5.md`

<!-- design-review
verdict: GO
doc_sha256: 3c5c84ec06c096b24621ce787aeb60e23056bbcdedc24bd6f3776df4a000b637
author_run: 126861c1-2dfa-4e45-bcd5-60e54a8d330e
stamped_at: 2026-12-28T19:11:10Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-ce-and-kiro-dogfood-fixes/comprehension.md
report_sha256 comprehension: 203fbef0e5b01dace3d9686a7efba6d9face698f83bd6b999c94a5d84e1cac75
review adversarial: docs/designs/reviews/2026-12-28-ce-and-kiro-dogfood-fixes/adversarial.md
report_sha256 adversarial: f7794d742128a16bf21219dbf9399085ad4edcd58a8446489191ab76b69a982f
review readiness: docs/designs/reviews/2026-12-28-ce-and-kiro-dogfood-fixes/readiness.md
report_sha256 readiness: 5757cb495c98c7ef75f7730e26a97ee573c50dcded0e965c29c62e159bf71bc2
-->
