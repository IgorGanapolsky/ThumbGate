# Anti-babysitting gates

These hook gates turn the owner's anti-babysitting laws into blocks on the
action, instead of rules that live only as memory text.

| Law | Script and hook | What happens |
| --- | --- | --- |
| No manual steps for the person | `scripts/reply-discipline-gates.js`, `PreToolUse` on `mcp__hearthbot__post_message`, `request_decision`, `edit_message`; `Stop` for plain replies | Denies "please paste", "you need to", "sign in and", "can you run" and similar. 2FA, verification codes and passkeys are exempt. `Stop` blocks once, never in a loop. |
| Proof before claim | same `PreToolUse` | Denies "done", "deployed", "verified" and similar when nothing since the person's last message proves it (same patterns as `hook-stop-anti-claim.js`, which only sees plain assistant text, not thread replies sent through a tool). |
| Don't stop while your PR is red | `scripts/pr-discipline-gates.js`, `PostToolUse` records PRs the session opens; `Stop` | Stop is blocked while a PR the session opened has a failed check, a `needs-fix` or `needs-rebase` label, or a merge conflict. `needs-igor` and `do-not-merge` are not the agent's to fix. Gives up after 3 blocks and leaves a warning. |
| No duplicate PRs | same script, `PreToolUse` on `mcp__github__create_pull_request` and Bash `gh pr create` or `npm run ship` | Denied when an open PR has a near-identical title or touches at least half the same files (changesets, CHANGELOG and package files ignored). The PR for the same branch is not its own duplicate. |
| Keep PRs small | same `PreToolUse` | Denied over 40 files or 1,000 changed lines (from the local diff for a Bash create, so an unpushed branch is still checked); lockfiles, `dist/`, snapshots and source maps don't count. |
| Three strikes, then change approach | `scripts/three-strikes-gate.js`, `PostToolUse` and `PostToolUseFailure` on `Bash\|Edit\|Write\|MultiEdit\|NotebookEdit`; `PreToolUse` on the same matcher | After the same command fails 3 times in a row (within 30 minutes), a fourth identical try is denied with the recent errors and a prompt to change the approach or report the attempts. After 2 failed edit-then-test fix attempts on the same failing command (`maxFixAttempts: 2`), the next edit is held (`rule: 'debugging-nudge'`) until post-hold assistant output states an explicit root cause (e.g. `Root cause: ...`) or the command passes. Output plumbing (`2>&1`, `\| tail`, a leading `cd`) is ignored when comparing; read-only probes like `grep` and `ls`, failed no-op edits, and initial test-only TDD failures never count; passing unrelated commands (`npm run build`) preserve the pending edit; a passing run of the held command clears the streak. Tune with `"threeStrikes": {"maxStrikes": 3, "strikeWindowMinutes": 30, "maxFixAttempts": 2}` in `config/pr-discipline.json`. Same rule the Claude Code PR watch uses: three failed rounds means the approach is probably wrong. | <!-- docs-ref-ignore: a file you create in your own project -->
| Plan before 3+ file edits | `scripts/plan-gate.js`, `PreToolUse` via `scripts/gate-check-core.js` (`thumbgate gate-check`, enabled by default; warn-only) | Warns (never denies) via `additionalContext` when a task touches 3+ distinct files (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`) with no stated plan in `PLAN.md`, edited plan artifacts, planning tool calls (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`), or assistant text since the latest human prompt, and asks for a short 2–5 step plan before continuing. Re-warns every +3 unplanned files; opt out with `THUMBGATE_PLAN_THEN_EXECUTE=off` or adjust threshold (`>= 2`) with `THUMBGATE_PLAN_MIN_FILES`. | <!-- docs-ref-ignore: a file you create in your own project -->

Every gate fails open on an internal error.

## Turn it on

Off unless `THUMBGATE_PR_DISCIPLINE=1` is set or the project has
`config/pr-discipline.json` with `{"enabled": true}`. <!-- docs-ref-ignore: a file you create in your own project -->

Hook wiring (user or project `settings.json`). The PR gates read GitHub with
`GITHUB_TOKEN` or `GH_TOKEN` (not the `gh` login). Private repositories need one
of them set; without it the PR gates fail open:

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "mcp__hearthbot__post_message|mcp__hearthbot__request_decision|mcp__hearthbot__edit_message",
      "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/reply-discipline-gates.js pre" }] },
      { "matcher": "mcp__github__create_pull_request|Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/pr-discipline-gates.js pre" }] },
      { "matcher": "Bash|Edit|Write|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js pre" }] }],
    "PostToolUse": [{ "matcher": "mcp__github__create_pull_request|Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/pr-discipline-gates.js post" }] },
      { "matcher": "Bash|Edit|Write|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js post" }] }],
    "PostToolUseFailure": [{ "matcher": "Bash|Edit|Write|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js post" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/reply-discipline-gates.js stop" },
      { "type": "command", "command": "node /path/to/ThumbGate/scripts/pr-discipline-gates.js stop" }] }]
  }
}
```

## Cloud project threads

Claude project threads start in the parent of the cloned repository, so a
repository's `.claude/settings.json` hooks never load there. To run these gates
in every thread, the cloud environment's setup script writes the wiring above
into the user-level `~/.claude/settings.json`, pointing at the cloned checkout,
and sets `THUMBGATE_PR_DISCIPLINE=1`.
