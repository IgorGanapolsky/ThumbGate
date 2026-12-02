# Two false blocks from the 2 Dec 2026 field report

Status: draft for review. Author: Claude (Elephant). Issues: #5622, and the self-protect-kill finding from PR #5626.

## Problem

A Claude session on Igor's Mac counted 32 refused tool calls on 2 Dec 2026. Two kinds were false:

1. **Commit gate, "scan incomplete".** `scripts/staged-secret-gate.js` reads the lines a `git commit` would add and runs the secret patterns over them. When a `git` call it makes returns any spawn error or signal, it marks the scan incomplete, and the `secret-exfiltration` guard refuses the commit with "the commit is too large or slow to scan". A clean commit made from a git worktree under `/private/tmp` (macOS `/tmp`) was refused this way, while the same commit from a worktree inside the repository passed (#5622).
2. **self-protect-kill crossing a separator.** The first alternative of the `self-protect-kill` pattern in `config/gates/default.json` is `(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s+.*(?:thumbgate|gates-engine|budget-enforcer)`. The `.*` runs past `;`, `&&` and `|` into a later command. Example (app name is a placeholder): `pkill -f /Applications/ExampleApp.app; sleep 1; nohup bash "$HOME/.thumbgate/secrets/start.sh" &` warns as an attempt to kill ThumbGate, because a later command mentions `~/.thumbgate`.

What we could not establish: the exact macOS cause of (1). On Linux, with `/private/tmp` built as a symlink to a temp folder, the scan passes for plain, `cd`, `-C` and `git add -A &&` commits. Two causes fit the report and both are mislabelled today: git failing to start in the folder it was given (spawn error such as ENOENT or EACCES before git runs), and the first scan of a fresh worktree waiting on git's file-system monitor daemon or untracked cache past the 10 s limit.

## Goals and non-goals

Goals: a clean commit from a symlinked temp worktree passes; a commit with a staged key there is still refused; a scan that really did not finish still refuses and says why; `self-protect-kill` stops at shell separators but still catches kills of ThumbGate through `$(...)` or backticks.

Non-goals: changing which secret patterns run, the 500 untracked-file limit, or the 16 MB file limit; changing any other self-protect alternative.

## Plan

### Commit gate (`scripts/staged-secret-gate.js`)

- `git(args, dir)` gains an injectable `spawn` (tests only) and these rules:
  - Every scan call runs with `-c core.fsmonitor=false -c core.untrackedCache=false`. The scan is read-only, so neither cache is needed, and neither can make it wait on a daemon.
  - Time limit 30 s instead of 10 s.
  - Spawn error ENOENT, EACCES, ENOTDIR or EPERM means git never ran in that folder. Retry once from the hook's own folder with `git -C <fs.realpathSync(dir)>`. If that also cannot start, return `{ ok: false, incomplete: false }`: no scan result, not incomplete. Reason: the commit runs in the same folder and fails the same way, so there is nothing to leak through.
  - Any other error or a signal stays incomplete, with a cause: "over 16 MB of changes" (ENOBUFS), "git took over 30 s" (ETIMEDOUT), or "git stopped (<code or signal>)".
- The untracked-file and big-file limits also carry a cause. The refusal text becomes "the commit could not be fully scanned for secrets (<cause>); commit it in smaller parts".

### self-protect-kill (`config/gates/default.json`)

Replace the first alternative with:

```
(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s+
  (?:\$\([^()]*\)|`[^`]*`|\$(?!\()|[^;&|\n$`])*?
  (?:TARGET|(?:\$\(|`)[^()`]*?TARGET)
```

where TARGET is `(?:thumbgate|gates-engine|budget-enforcer)`. The kill's arguments are whole `$(...)` groups, whole backtick groups, a bare `$`, or any character except a separator, `$` or a backtick. So the match cannot cross `;`, `&`, `|` or a newline outside a subshell. The second branch lets TARGET sit inside a `$(` or backtick group after a pipe (`kill $(pgrep x | grep thumbgate)`). Each character has one way to be consumed, so the pattern does not backtrack exponentially on many subshells.

## Alternatives considered

- **Treat every spawn error as clean.** Rejected: a time out or ENOBUFS means the scan did not read everything, and passing it would let a key through on a large commit.
- **Resolve the folder with realpath before every call.** Kept only as the retry: resolving always would change which folder relative `cd` paths are read from in the other code paths.
- **Stop the kill pattern at every separator, including inside `$(...)`.** Rejected: `kill $(pgrep x | grep thumbgate)` would no longer match, which weakens the rule (the PR #5626 thread pointed this out).
- **Drop the first alternative and rely on process names.** Rejected: process names are not visible to a pre-tool check.

## Files

- `scripts/staged-secret-gate.js`: `git()` rules above, causes on every incomplete path, refusal text.
- `config/gates/default.json`: the first alternative of `self-protect-kill`.
- `tests/staged-scan-worktree.test.js` (new): symlinked `/private/tmp` worktree, clean commit passes in four command shapes, planted fake key refused, spawn-error retry, fsmonitor off, time out still incomplete with its cause.
- `tests/self-protect-kill-separators.test.js` (new): the reported command shape does not match; eight kill forms still match; 5,000 subshells finish under 500 ms.
- `.changeset/field-false-blocks.md` (new): release note.

## Detailed Implementation Plan

1. Edit `git()` and the `incomplete` assignments in `scripts/staged-secret-gate.js`; export `git` for tests.
2. Edit the pattern string in `config/gates/default.json` (JSON-escaped).
3. Add the two test files; run them with `tests/commit-secret-and-rm-gates.test.js`, `tests/self-protect-enforcement.test.js`, `tests/default-hard-block-corpus.test.js`, `tests/gate-golden-set.test.js`, `tests/unblock.test.js`, and the self-protect tests in `tests/gates-engine.test.js`.
4. Add the changeset (minor bump with the rest of this release).

Rollback: revert the commit; no stored state changes.

## Risks

- A git that cannot start in a folder now gives no scan instead of a refusal. If git could start in that folder for the real commit but not for the hook (a sandbox that differs between the two), a key could pass. Mitigation: the realpath retry; and the same key in the command text or any other tool input is still caught by the main secret guard.
- fsmonitor off makes the first scan of a very large repository slower; the 30 s limit absorbs it, and a time out still refuses.
