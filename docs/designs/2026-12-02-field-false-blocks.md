# Two false blocks from the 2 Dec 2026 field report

Status: revised after review round 1 (comprehension GO, adversarial NO-GO with 3 Blockers). Author: Claude (Elephant).
Sources: issue #5622 (https://github.com/IgorGanapolsky/ThumbGate/issues/5622) and PR #5626 (https://github.com/IgorGanapolsky/ThumbGate/pull/5626), whose `thumbgate prove-blocks --warn` run listed a `self-protect-kill` match stitched across two commands.

## Problem

A Claude session on Igor's Mac counted 32 refused tool calls on 2 Dec 2026. Two kinds were false.

### How the commit scan runs today

ThumbGate's PreToolUse hook (Claude Code's plugin hook, `thumbgate gate-check`, and Cursor's hooks) sees the agent's tool call before it runs. For a Bash call, `evaluateSecretGuard` in `scripts/gates-engine.js` (the `secret-exfiltration` gate) first scans the command text and other tool input for secrets. When that finds nothing and the command contains `git commit`, it calls `scanStagedForCommit` in `scripts/staged-secret-gate.js`. That function works out which folder each commit runs in (`cd`, `git -C`), runs a few `git diff` / `git ls-files` calls there, and checks the lines the commit would add. It is not a git pre-commit hook: it runs before the agent's command, so a folder the command creates later does not exist yet. For `git add -A && git commit` it also reads untracked files, since those become part of the commit.

If any of those git calls fails to start, times out, overflows its 16 MB output buffer or is killed, the scan is marked incomplete. The gate then refuses the call with "the commit is too large or slow to scan for secrets; commit it in smaller parts" (separate limits: at most 500 untracked files, and no single file over 16 MB).

### The two false refusals

1. **Commit scan "incomplete" (#5622).** A clean commit made from a git worktree under `/private/tmp` (macOS `/tmp`) was refused as incomplete; the same commit from a worktree inside the repository passed.
2. **self-protect-kill crossing a separator (PR #5626).** The gate's action is block (on the reporting machine it ran in warn mode, so it showed as a warning). The first alternative of its pattern in `config/gates/default.json` is `(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s+.*(?:thumbgate|gates-engine|budget-enforcer)`. The `.*` runs past `;`, `&&` and `|` into a later command. Example (app name is a placeholder): `pkill -f /Applications/ExampleApp.app; sleep 1; nohup bash "$HOME/.thumbgate/secrets/start.sh" &` matched only because a later command mentions `~/.thumbgate`.

What we could not establish: the macOS cause of (1). On Linux, with `/private/tmp` built as a symlink to a temp folder, the scan passes for plain, `cd`, `-C` and `git add -A &&` commits. Likely causes: the first scan of a fresh worktree waiting on git's file-system monitor daemon, or on `index.lock` held by a parallel agent, past the 10 s per-call limit. Because the cause is a guess, the change must not loosen what counts as a finished scan.

## Goals and non-goals

Goals: remove the likely causes of (1) without letting any unscanned commit through; make every incomplete refusal name its cause so the next report pins it down; stop `self-protect-kill` at shell separators while still catching every kill of ThumbGate the old pattern caught through quotes, subshells and nested subshells.

Non-goals: which secret patterns run; the 500-file and 16 MB limits; other self-protect alternatives; the pre-existing gaps listed under Risks.

## Plan

### Commit scan (`scripts/staged-secret-gate.js`)

- Each scan git call runs with `-c core.fsmonitor=false` (no wait on the monitor daemon) and `GIT_OPTIONAL_LOCKS=0` in its environment (a read never takes or waits on `index.lock`, and never writes the index). Fixes the "waiting on a daemon or a lock" cause.
- One time budget for the whole scan instead of 10 s per call: 20 s by default, `THUMBGATE_COMMIT_SCAN_MS` (1 s to 120 s) to change it. Each call gets the time still left; once it is spent, the scan is incomplete with the cause "scan time budget of 20 s used up". The first call now has up to 20 s, and the worst case drops from 5 x 10 s = 50 s to 20 s, which keeps the scan under Claude Code's default hook time-out of 60 s, so a hung git cannot turn into a time-out that lets the commit run unscanned. Fixes the "slow first scan" cause.
- Unchanged: git that cannot start (any spawn error, including a folder the command creates later, a `$VAR` folder, or git missing from the hook's PATH), a time-out, a full buffer or a signal still makes the scan incomplete, and the call is refused.
- The refusal now names the cause: `<what>: <error code or signal>, <milliseconds> ms, git <subcommand>, folder exists|folder missing`. Size causes keep "commit it in smaller parts"; time and start causes say "retry it, and if it repeats, run `git status` in that folder to see why git is slow there".

### self-protect-kill (`config/gates/default.json`)

Replace the first alternative. Shown here split across lines; the stored pattern is one string with no added whitespace:

```
(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s+
(?:\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|'[^']*'|"(?:[^"\\]|\\.)*"|\$(?!\()|[^;&|\n$`'"])*?
(?:TARGET|(?:\$\((?:[^()\n]|\([^()\n]*\))*?(?:\$?\([^()\n]*?)?|`[^`\n]*?|'[^'\n]*?|"[^"\n]*?)TARGET)
```

with TARGET = `(?:thumbgate|gates-engine|budget-enforcer)`.

- The kill's arguments are units: a whole `$(...)` group (one level of nesting allowed), a whole backtick group, a single-quoted or double-quoted string, a bare `$`, or one character that is not a separator, `$`, a backtick or a quote. So the match cannot cross `;`, `&`, `|` or a newline outside a group or a quote, and a `|` inside `pkill -f 'a|thumbgate'` or `$(pgrep x | grep thumbgate)` stays part of the same kill.
- The target may also sit inside a group or quote: the second branch starts at `$(`, a backtick or a quote and looks for TARGET before that group's own closing character (or, for `$(`, inside one nested group), so it cannot run on into a later command.
- Each unit starts with a different character, so there is one way to read each argument, and the lazy loop does not backtrack exponentially. Tested: 5,000 subshells, 3,000 nested subshells, and 5,000 quoted strings each finish under 500 ms.

## Alternatives considered

- **Treat "git could not start" as clean** (round 1 draft). Rejected after review: a chained command can create the folder after the check (`git worktree add ../wt && ... && cd ../wt && git commit`), a `-C "$WT"` folder is only known to the shell, and ENOENT also means git is not on the hook's PATH; all three would pass unscanned.
- **Retry from the folder's real path.** Dropped: if the folder cannot be entered, resolving it fails too, so the retry never helps.
- **Ship telemetry only.** Partly adopted: the cause is now in every refusal; the fsmonitor, lock and budget changes are kept because none of them can let an unscanned commit through.
- **Stop the kill pattern at every separator, inside groups and quotes too.** Rejected: `kill $(pgrep x | grep thumbgate)` and `pkill -f 'a|thumbgate'` would pass.

## Files

- `scripts/staged-secret-gate.js`: `git()` with fsmonitor off, no optional locks, the shared scan budget and the cause; `scanStagedForCommit` sets the budget; refusal text by cause; `git` exported for tests.
- `config/gates/default.json`: the first alternative of `self-protect-kill`.
- `tests/staged-scan-worktree.test.js` (new; the definitive list of cases): symlinked `/private/tmp` worktree with a clean commit in four command shapes and a planted fake key refused; spawn error stays incomplete with its cause; fsmonitor off, no optional locks, timeout within the budget; a time-out names its cause.
- `tests/self-protect-kill-separators.test.js` (new; the definitive list): four non-matching command shapes including the reported one, fourteen kill forms that still match (quoted alternations, nested and plain subshells, backticks), and the timing cases.
- `.changeset/field-false-blocks.md` (new): release note.

## Detailed Implementation Plan

1. Edit `git()` and `scanStagedForCommit` in `scripts/staged-secret-gate.js` as above.
2. Edit the pattern string in `config/gates/default.json` (JSON-escaped).
3. Add the two test files and run them with `tests/commit-secret-and-rm-gates.test.js`, `tests/self-protect-enforcement.test.js`, `tests/default-hard-block-corpus.test.js`, `tests/gate-golden-set.test.js`, `tests/unblock.test.js`, and the self-protect tests in `tests/gates-engine.test.js`.
4. Add the changeset.

Rollback: revert the commit; no stored state changes.

## Risks

- The macOS cause of #5622 may be neither of the two removed here. Then the refusal still happens, but now names its error code, time and folder state, and the next fix targets that. The issue is closed with that stated; it is reopened if it recurs.
- A 20 s budget can refuse a very large repository's first scan that took 25 s before (two calls of 10 s each would have passed). `THUMBGATE_COMMIT_SCAN_MS` raises it.
- Cursor's preToolUse hook allows 10 s and fails open on time-out; that was already true with 10 s per call and is not made worse (20 s total is under the old 50 s). Setting explicit hook time-outs in the installer is a follow-up.
- Pre-existing gaps in self-protect-kill, unchanged here: a line continuation (`pkill -f \` then newline `thumbgate`), target-first pipelines (`pgrep -f thumbgate | xargs kill`), `git commit -m "kill stale thumbgate lock"` as a false positive, and quadratic time on one very long line of repeated `kill ` (about 0.4 s at 40 KB, same as before).
