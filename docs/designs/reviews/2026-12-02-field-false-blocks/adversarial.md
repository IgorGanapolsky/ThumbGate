---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-02-field-false-blocks.md
doc_sha256: 170dd427ce642324cb909e464db196a1af5960357a2cb71f9b19f0e0509beb26
reviewer_run: subagent:a9e7dbd73a7add69b
verdict: NO-GO
blockers: 3
---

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
