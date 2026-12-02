---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-02-field-false-blocks.md
doc_sha256: b411a3dc577e47e18ff6cfcf9a33fb02663de71341e02dde6e37d5324d326916
reviewer_run: subagent:a9d14845875a06c07
verdict: GO
blockers: 0
---

Round 2 (design critic, feature-spec standard, fresh reviewer) on the revised doc b411a3dc. Read the doc, the round-1 review, scripts/staged-secret-gate.js, the self-protect-kill pattern, both new tests and evaluateSecretGuard. The reviewer had no shell; the author confirmed each input below with node before acting.

Round-1 Blockers 1-3 and Majors 1-4 confirmed resolved (one nesting level for Major 1).

## Major A: lone-commit skip passes shell-expanded folders unscanned (pre-existing)
`git -C ~alice/repo commit`, `git -C ../wt-* commit`, `git -C {wt} commit`: the literal path does not exist, so the existing lone-commit skip let them through. Resolution: the skip now excludes `$ ~ * ? [ {`; doc Plan states it; test added.

## Major B: THUMBGATE_COMMIT_SCAN_MS up to 120 s reopens round-1 Blocker 2
Resolution: capped at 50 s, under Claude Code's 60 s hook default; Risks says to keep it under the host time-out; test added.

## Major C: the shared budget had no real test
Resolution: `git()` takes the deadline as an option; tests assert a later call gets only the time left, a spent budget is incomplete without starting git, and its refusal does not say "smaller parts".

## Major D: backslash-escaped separator (`pkill -f node\|thumbgate`) escaped the new pattern
Resolution: `\\[\s\S]` unit, backslash removed from the bare class; `\|`, `\;`, `\&` and a line continuation added to the match list.

## Nits
1. Quadratic whitespace: `\s+` became `\s`; 30,000-space timing case added.
2. Depth-3 nesting and 3. unbalanced `)` in a quote inside `$(...)`: listed in Risks as accepted misses.
4. Stray apostrophe across `;`: quote and backtick branches now need their closing character; added to the non-match list.
5. Test header updated.
6. Every incomplete cause is now named, not only the last.
7. Pre-existing undetected commit forms and the non-zero-exit pass listed in Risks as a follow-up.

# Round 1

Round 1 (design critic, feature-spec standard). Read the doc, scripts/staged-secret-gate.js, the self-protect-kill pattern, both new tests, evaluateSecretGuard, .claude/settings.json and scripts/auto-wire-hooks.js.

## Blocker 1: spawn error counted as clean lets secrets through
A folder created later in a chained command (`git worktree add ../wt2 && ... && cd ../wt2 && git add -A && git commit`), a `-C "$WT"` folder, or `cd $(...)` gets ENOENT at check time; the draft passed these unscanned, the old code refused them. Resolution (revised doc): removed; any spawn error stays incomplete.

## Blocker 2: no total time budget, so a slow git ends in a hook time-out and the commit runs
Up to five calls of 30 s each against Claude Code's ~60 s hook default. Resolution: one 20 s budget for the whole scan; each call gets the time left.

## Blocker 3: a quoted `|` stops the kill pattern
`pkill -f 'node .*(mcp-server|thumbgate)'`, `pkill -f "hook-pre-tool-use|gates-engine"`, `killall -r 'x|budget-enforcer'` no longer matched. Resolution: quoted strings are whole units and the target may sit inside a quote; all three are in the test.

## Major 1: nested `$(...)` escapes
`kill $(cat "$(npm root -g)/thumbgate/runtime/pid")`, `kill -9 $(pgrep -f "$(echo thumbgate)")`, `kill $(pgrep -f 'node (x|thumbgate)')`. Resolution: one level of nesting in units and in the target branch; all three tested.

## Major 2: ENOENT also means git missing from PATH, which would pass every commit
Resolution: moot after Blocker 1 (stays incomplete); the cause now says ENOENT and whether the folder exists.

## Major 3: cause unconfirmed, tests do not reproduce #5622, retry is dead code
Resolution: retry dropped; doc says plainly the macOS cause is unconfirmed; every refusal now records code, time and folder state.

## Major 4: Risks section incomplete
Resolution: Risks now lists the unconfirmed cause, the budget trade-off, Cursor's 10 s fail-open hook, and the pre-existing regex gaps.

## Nits
Quadratic cost on many `kill ` starts (pre-existing, listed); line continuation, target-first pipelines and the commit-message false positive (pre-existing, listed as follow-ups); index writes during scan (fixed with GIT_OPTIONAL_LOCKS=0); fsmonitor on git < 2.36 runs `false` (harmless); "commit it in smaller parts" wrong for time-outs (fixed: advice by cause).

Verdict: NO-GO. Blockers: 3. Re-review requested on the revised doc.
