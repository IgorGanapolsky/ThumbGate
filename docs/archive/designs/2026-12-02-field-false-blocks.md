# Two false blocks from the 2 Dec 2026 field report

Status: revised after round 3 of the Elephant-Goldfish design review (`.claude/skills/design-review/SKILL.md`: an author, the "Elephant", and fresh reviewers, the "Goldfish", who see only this doc and the code). Round 1: comprehension GO, adversarial NO-GO. Round 2: adversarial GO with 4 Majors, readiness NO-GO with 1 Blocker. Round 3: comprehension and readiness GO with Majors. All resolved below. Author: Claude (Elephant).
Sources: issue #5622 (https://github.com/IgorGanapolsky/ThumbGate/issues/5622) and PR #5626 (https://github.com/IgorGanapolsky/ThumbGate/pull/5626), whose `thumbgate prove-blocks --warn` run (it replays sample commands through every gate and lists the gates that would fire, warnings included) listed a `self-protect-kill` match stitched across two commands.

## Problem

A Claude session on Igor's Mac counted 32 refused tool calls on 2 Dec 2026. Two kinds were false.

### How the commit scan runs today

ThumbGate's PreToolUse hook (Claude Code's plugin hook, `thumbgate gate-check`, and Cursor's hooks) sees the agent's tool call before it runs. For a Bash call, `evaluateSecretGuard` in `scripts/gates-engine.js` (the `secret-exfiltration` gate) first scans the command text and other tool input for secrets. When that finds nothing and the command contains `git commit`, it calls `scanStagedForCommit` in `scripts/staged-secret-gate.js`. That function works out which folder each commit runs in (`cd`, `git -C`), runs a few `git diff` / `git ls-files` calls there, and checks the lines the commit would add. It is not a git pre-commit hook: it runs before the agent's command, so a folder the command creates later does not exist yet. For `git add -A && git commit` it also reads untracked files, since those become part of the commit.

If any of those git calls fails to start, times out, overflows its 16 MB output buffer or is killed, the scan is marked incomplete. The gate then refuses the call. The finding's reason (on `main` before this change, `scripts/staged-secret-gate.js`) is "the commit is too large or slow to scan for secrets; commit it in smaller parts" (separate limits: at most 500 untracked files, and no single file over 16 MB).

### The two false refusals

1. **Commit scan "incomplete" (#5622).** A clean commit made from a git worktree under `/private/tmp` (macOS `/tmp`) was refused as incomplete; the same commit from a worktree inside the repository passed.
2. **self-protect-kill crossing a separator (PR #5626).** This gate stops an agent from killing ThumbGate's own processes. Its configured action is block; since 1 Dec 2026 only catastrophic gates block by default and the rest warn (the call runs with a note), so on the reporting machine it showed as a warning. The first alternative of its pattern in `config/gates/default.json` is `(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s+.*(?:thumbgate|gates-engine|budget-enforcer)`. The `.*` runs past `;`, `&&` and `|` into a later command. Example (app name is a placeholder): `pkill -f /Applications/ExampleApp.app; sleep 1; nohup bash "$HOME/.thumbgate/secrets/start.sh" &` matched only because a later command mentions `~/.thumbgate`.

What we could not establish: the macOS cause of (1). On Linux, with `/private/tmp` built as a symlink to a temp folder, the scan passes for plain, `cd`, `-C` and `git add -A &&` commits. Likely causes: the first scan of a fresh worktree waiting on git's file-system monitor daemon, or on `index.lock` held by a parallel agent, past the 10 s per-call limit. Because the cause is a guess, the change must not loosen what counts as a finished scan.

## Goals and non-goals

Goals: remove the likely causes of (1) without letting any unscanned commit through; make every incomplete refusal name its cause so the next report pins it down; stop `self-protect-kill` at shell separators while still catching every kill of ThumbGate the old pattern caught through quotes, subshells and nested subshells.

Non-goals: which secret patterns run; the 500-file and 16 MB limits; other self-protect alternatives; the pre-existing gaps listed under Risks.

## Plan

### Commit scan (`scripts/staged-secret-gate.js`)

- Each scan git call runs with `-c core.fsmonitor=false` (no wait on the monitor daemon) and `GIT_OPTIONAL_LOCKS=0` in its environment. A read-only command such as `git diff` normally refreshes the index and so takes `index.lock`; with optional locks off it never takes or waits on that lock, and never writes the index. Fixes the "waiting on a daemon or a lock" cause.
- The repository-root lookup for the owner's allow list (`git rev-parse --show-toplevel`, before: `repoRootFor` in `scripts/secret-allow.js` with its own 5 s limit) now runs through the same scan `git()` call, so it has the same settings and budget.
- A time budget for all git calls of the scan, on top of the existing 10 s per call. Before, each call had 10 s and nothing capped the total: a commit makes up to 6 calls (root lookup, `rev-parse HEAD`, up to two diffs, and for a same-command `git add -A` another diff and `ls-files`), and a command may hold several commits, so a slow git could run past Claude Code's default 60 s hook time-out, which lets the call through unscanned. Now:
  - 20 s by default for all calls together; `THUMBGATE_COMMIT_SCAN_MS` changes it in milliseconds, for example `30000` (from `1000` to `50000`; under 1000 or not a number falls back to 20000, over 50000 is cut to 50000, which keeps any setting under the 60 s time-out).
  - Each call gets the smaller of 10 s and the time still left. Once it is spent, git is not started and the scan is incomplete with the cause "scan time budget of N s used up", N being the configured value (for example 1.5).
  - One call still stops at 10 s, as before, so Cursor (which allows a hook 10 s and lets the call through on time-out) is no worse than today.
  - The budget covers git calls only. Reading untracked files (at most 500, each at most 16 MB) and running the secret patterns over them are not timed; they are bounded by those limits, as before.
- The existing skip for a lone commit (no `;`, `&`, `|`, newline, backtick or `$(` in the command) into a folder that does not exist now applies only when the resolved folder path has no shell-expansion character (`$`, `~`, `*`, `?`, `[`, `{`). Before, only `$` was excluded, so `git -C ~alice/repo commit`, `git -C ../wt-* commit` or `git -C {wt} commit` ran unscanned because their literal path does not exist, even when the shell expanded them to a real repository. Now they are scanned; git cannot start in the literal path, so the call is refused as incomplete with advice to use the literal path. This is a new refusal, on purpose: the scan cannot see what the shell will expand, and letting it through is how a key would be committed unscanned. It is listed in Risks with its workaround.
- What the agent sees (`scripts/gates-engine.js`, `buildSecretGuardResult` and `buildSecretRemediation`): today, any refusal with a staged-commit finding reads "Blocked because the action appears to expose secret material: Commit scan incomplete. This commit would add secret material to git history ... Remove the value", even when the only finding is an unfinished scan; the cause is written only to the local diagnostic log (`appendDiagnosticRecord`). Now, when the unfinished scan is the only finding, the whole message is "Blocked because the commit could not be checked for secrets: Commit scan incomplete. ThumbGate could not finish checking this commit for secrets, so it was not run: <reason>." When a real secret was also found, the old message stays and that last sentence follows it.
- Unchanged: git that cannot start (any spawn error, including a folder the command creates later, a `$VAR` folder, or git missing from the hook's PATH), a time-out, a full buffer or a signal still makes the scan incomplete, and the call is refused. Also unchanged: a scan that throws an exception lets the call through (`evaluateSecretGuard`: a broken scan never blocks the agent).
- The reason names every cause found, joined with `;` (the main diffs and the same-command `git add` reads both collect all of theirs; the one exception, `rev-parse HEAD` in `baseTree()`, is in Risks). The cause shapes are:
  - a git call that did not finish: `<git ran out of time|git stopped|over 16 MB of changes>: <error code or signal>, <milliseconds> ms, git <subcommand>, folder exists|folder missing (<folder>)`;
  - `scan time budget of N s used up`;
  - `over 500 untracked files`;
  - `<file> is over 16 MB`.
- The advice follows the causes, one piece for each kind present: "folder missing" gets "give the commit its folder as a literal path that exists now (`cd /full/path && git commit`), or create the folder in an earlier tool call"; the two size causes get "commit it in smaller parts"; any other cause gets "retry it, and if it repeats, run `git status` in that folder to see why git is slow there".

### self-protect-kill (`config/gates/default.json`)

The gate has no inline flags, so `compileGatePattern` compiles it case-sensitive. Replace the first alternative. Shown here split across lines; the stored pattern is one string with no added whitespace:

```
(?:^|[^A-Za-z0-9_])(?:kill|pkill|killall)\s
(?:\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|'[^']*'|"(?:[^"\\]|\\.)*"|\\[\s\S]|\$(?!\()|[^;&|\n$`'"\\])*?
(?:TARGET
 |\$\((?:[^()\n]|\([^()\n]*\))*?(?:\$?\([^()\n]*?)?TARGET
 |`[^`\n]*?TARGET(?=[^`\n]*`)
 |'[^'\n]*?TARGET(?=[^'\n]*')
 |"[^"\n]*?TARGET(?=[^"\n]*"))
```

with TARGET = `(?:thumbgate|gates-engine|budget-enforcer)`.

- The kill's arguments are units: a whole `$(...)` group (one level of nesting allowed), a whole backtick group, a single-quoted or double-quoted string, a backslash with the character after it, a bare `$`, or one character that is not a separator, `$`, a backtick, a quote or a backslash. So the match cannot cross `;`, `&`, `|` or a newline outside a group or a quote, and a `|` inside `pkill -f 'a|thumbgate'`, `$(pgrep x | grep thumbgate)` or `pkill -f a\|thumbgate` (the shell passes `a|thumbgate`) stays part of the same kill. A backslash-newline continuation (`pkill -f \` then `thumbgate`) is now caught too.
- `kill` is followed by one whitespace character (`\s`, not `\s+`); the bare unit takes the rest, so a long run of spaces has only one reading.
- The target may also sit inside a group or quote: the other branches start at `$(`, a backtick or a quote and look for TARGET before that group's own closing character (or, for `$(`, inside one nested group, as in `kill $(cat "$(npm root -g)/thumbgate/pid")`). A quote or backtick branch also needs its closing character later on the line, so a stray apostrophe (`kill -9 1234 # don't restart; ls ~/.thumbgate`) cannot carry the match across `;`.
- Each unit starts with a different character (a bare `$` and a `$(` group both start with `$`, and the `(?!\()` lookahead tells them apart), so there is one way to read each argument, and the lazy loop does not backtrack exponentially. Tested: 5,000 subshells, 3,000 nested subshells, 5,000 quoted strings, 5,000 escapes and 30,000 spaces each finish under 500 ms.

## Alternatives considered

- **Treat "git could not start" as clean** (round 1 draft). Rejected after review: a chained command can create the folder after the check (`git worktree add ../wt && ... && cd ../wt && git commit`), a `-C "$WT"` folder is only known to the shell, and ENOENT also means git is not on the hook's PATH; all three would pass unscanned.
- **Retry from the folder's real path.** Dropped: if the folder cannot be entered, resolving it fails too, so the retry never helps.
- **Ship telemetry only.** Partly adopted: the cause is now in every refusal; the fsmonitor, lock and budget changes are kept because none of them can let an unscanned commit through.
- **Stop the kill pattern at every separator, inside groups and quotes too.** Rejected: `kill $(pgrep x | grep thumbgate)` and `pkill -f 'a|thumbgate'` would pass.

## Files

- `scripts/staged-secret-gate.js`: `git()` with fsmonitor off, no optional locks, the shared scan budget and the cause; `scanStagedForCommit` sets the budget; refusal text by cause; `git` exported for tests.
- `config/gates/default.json`: the first alternative of `self-protect-kill`.
- `scripts/gates-engine.js`: `buildSecretGuardResult` uses a summary that does not claim a secret when the only finding is an unfinished scan; `buildSecretRemediation` names its cause instead of "remove the value".
- `tests/commit-secret-and-rm-gates.test.js` (+1): `git -C ~nobody-tg-5622/repo commit -m x` through `thumbgate gate-check` is denied with "Blocked because the commit could not be checked for secrets", "could not finish checking", `ENOENT, <ms> ms, git <cmd>, folder missing` and the literal-path advice, and without "Remove the value" or "appears to expose secret material".
- `tests/staged-scan-worktree.test.js` (new; the definitive list of cases): symlinked `/private/tmp` worktree with a clean commit in four command shapes and a planted fake key refused; spawn error stays incomplete with its cause; fsmonitor off, no optional locks; a time-out names its cause; one call stops at 10 s; a later call gets only the time left and a spent budget is incomplete without "smaller parts"; `scanStagedForCommit` with a slow fake `git` on PATH and a 1 s budget ends near 1 s with "budget used up" (the shared budget is really wired in); every cause named; "folder missing" gets literal-path advice and no retry advice; the setting capped at 50 s; `~user`, glob and brace folders in a lone commit are scanned, a plain missing folder is not.
- `tests/self-protect-kill-separators.test.js` (new; the definitive list): five non-matching command shapes including the reported one and the stray apostrophe, eighteen kill forms (adding backslash-escaped `|`, `;`, `&` and a line continuation) that still match (quoted alternations, nested and plain subshells, backticks), and the timing cases.
- `.changeset/field-false-blocks.md` (new): release note.

## Detailed Implementation Plan

1. Edit `git()` and `scanStagedForCommit` in `scripts/staged-secret-gate.js` as above.
2. Edit `buildSecretRemediation` in `scripts/gates-engine.js`.
3. Edit the pattern string in `config/gates/default.json` (JSON-escaped).
4. Add the two test files and the gate-check test, list the new files in `test:feedback-reward` in `package.json` (tests/test-suite-parity.test.js requires every test file to be in some npm test script; that one runs the feedback and gate tests), then run:
   `node --test tests/staged-scan-worktree.test.js tests/self-protect-kill-separators.test.js tests/commit-secret-and-rm-gates.test.js tests/self-protect-enforcement.test.js tests/default-hard-block-corpus.test.js tests/gate-golden-set.test.js tests/unblock.test.js tests/budget-enforcer.test.js tests/test-suite-parity.test.js`
   and `node --test --test-name-pattern "self-protect" tests/gates-engine.test.js`.
5. Add the changeset.

Rollback: revert the commit; no stored state changes. Reverting `config/gates/default.json` brings back the PR #5626 false block.

## Risks

- The macOS cause of #5622 may be neither of the two removed here. Then the refusal still happens, but now names its error code, time and folder state, and the next fix targets that. The issue is closed with that stated; it is reopened if it recurs.
- A 20 s budget can refuse a very large repository's scan that took 25 s before (three calls of under 10 s each would have passed). `THUMBGATE_COMMIT_SCAN_MS` raises it to at most 50 s. A host whose hook time-out is shorter than the setting fails open on a hung git; keep the setting under the host's time-out.
- Cursor's preToolUse hook allows 10 s and lets the call through on time-out. One call still stops at 10 s, so a single hung git is no worse than today; a scan of several slow calls could already pass 10 s before this change and still can. Setting explicit hook time-outs in the installer is a follow-up.
- New refusal: a lone commit into a folder written with `~user`, a glob or braces (`git -C ../wt-* commit`) is refused even when clean. Workaround, given in the refusal: use the literal path. Also, if the session's own folder path contains `~`, `[` or `{`, a lone commit into a plainly missing folder is now refused instead of skipped (it would have failed by itself anyway).
- `baseTree()` drops the cause of a `rev-parse` that cannot finish and diffs against the empty tree instead. Nothing passes unscanned (the diff then finishes or is incomplete itself), but for `-a` or path commits the named cause can be "over 16 MB" when the real cause was time.
- Kills the new pattern misses that the old `.*` caught (rare; accepted to stop the false blocks): a third level of `$(...)` nesting (`kill $(cat $(dirname $(which thumbgate))/pid)`), and an unbalanced `)` inside a quote inside `$(...)` (`kill $(pgrep -f 'x)|thumbgate')`). An unclosed `$(` branch can still run across a separator to a later mention; that needs a malformed command.
- Pre-existing gaps in self-protect-kill, unchanged here: target-first pipelines (`pgrep -f thumbgate | xargs kill`), `git commit -m "kill stale thumbgate lock"` as a false positive, and quadratic time on one very long line of repeated `kill ` (about 0.4 s at 40 KB, same as before).
- Pre-existing paths where a commit is not scanned, unchanged here: commits the command parser does not detect (`git --no-pager commit`, `git -P commit`, `git --git-dir=... commit`, `git -C my\ repo commit`), and a non-zero git exit (for example git's "dubious ownership" refusal on a worktree owned by another user), which is treated as "not a repository, never block". Follow-up issue.

<!-- design-review
verdict: GO
doc_sha256: 97ee3be647f49bbc3f4c52f58cfe41757315fa3e9b4d3567f75431bc833f0656
author_run: session_01XTbxEach21ZttuHd5bSd3Z
stamped_at: 2026-12-02T22:26:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-02-field-false-blocks/comprehension.md
report_sha256 comprehension: 207d93c4d11503f3ab1e88234d596872229127b33cd9b314fe383bf91dcb97c4
review adversarial: docs/designs/reviews/2026-12-02-field-false-blocks/adversarial.md
report_sha256 adversarial: c4f1a69c8431d5014ad68128d53cbf9c6241b42111a05d4fbb8838f7945e6782
review readiness: docs/designs/reviews/2026-12-02-field-false-blocks/readiness.md
report_sha256 readiness: 7339cf39c6d5c392bb0a766d00659df78276fdea89d363e1bee663f2b3665e42
-->
