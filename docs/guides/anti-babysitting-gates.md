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
| Three strikes, then change approach | `scripts/three-strikes-gate.js`, `PostToolUse` and `PostToolUseFailure` on Bash record results; `PreToolUse` on Bash | After the same command fails 3 times in a row (within 30 minutes), a fourth identical try is denied with the recent errors and a prompt to change the approach or report the attempts. Output plumbing (`2>&1`, `\| tail`, a leading `cd`) is ignored when comparing; read-only probes like `grep` and `ls` never count; a success clears the streak. Tune with `"threeStrikes": {"maxStrikes": 3, "strikeWindowMinutes": 30}` in `config/pr-discipline.json`. Same rule the Claude Code PR watch uses: three failed rounds means the approach is probably wrong. | <!-- docs-ref-ignore: a file you create in your own project -->
| TDD gate (Red before Green) | `scripts/tdd-gate.js`, `PostToolUse` (Edit, Write, MultiEdit, NotebookEdit, Bash) and `PostToolUseFailure` (Bash) record test writes and runs; `PreToolUse` (Edit, Write, MultiEdit, NotebookEdit) | Blocks edits to production source files in a git repo until the current session writes or runs a test within `windowMinutes` (default `120`). Docs, root configs, fixtures, and test helpers are unblocked; empty/no-op edits and out-of-repo `/tmp` test runs do not unlock source code. Tune with `"tddGate": {"windowMinutes": 120, "mode": "block"}` in `config/pr-discipline.json` or `.thumbgate/tdd-gate.json`. Caveats: requires explicit opt-in (`THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json`, or `tddGate.enabled: true`); inline `#[cfg(test)]` modules inside Rust `src/*.rs` remain treated as source; in workspace-parent cloud threads, run `cd <repo> && npm test` (or `npm --prefix <repo> test`) rather than bare `npm test`. Package advisory rules also install via the `tdd-gate` pack in `scripts/skill-packs.js`. | <!-- docs-ref-ignore: a file you create in your own project -->

Every gate fails open on an internal error.

## Turn it on

`scripts/pr-discipline-gates.js` and `scripts/three-strikes-gate.js` are off
unless `THUMBGATE_PR_DISCIPLINE=1` is set or the project has
`config/pr-discipline.json` with `{"enabled": true}`. `scripts/tdd-gate.js` is <!-- docs-ref-ignore: a file you create in your own project -->
**not** turned on by `THUMBGATE_PR_DISCIPLINE=1` alone: it requires
`THUMBGATE_TDD_GATE=1`, `.thumbgate/tdd-gate.json` with `{"enabled": true}`, or
`"tddGate": {"enabled": true}` inside an enabled `config/pr-discipline.json`. <!-- docs-ref-ignore: a file you create in your own project -->

Hook wiring (user or project `settings.json`). The PR gates read GitHub with
`GITHUB_TOKEN` or `GH_TOKEN` (not the `gh` login). Private repositories need one
of them set; without it the PR gates fail open:

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "mcp__hearthbot__post_message|mcp__hearthbot__request_decision|mcp__hearthbot__edit_message",
      "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/reply-discipline-gates.js pre" }] },
      { "matcher": "mcp__github__create_pull_request|Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/pr-discipline-gates.js pre" }] },
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js pre" }] },
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/tdd-gate.js pre" }] }],
    "PostToolUse": [{ "matcher": "mcp__github__create_pull_request|Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/pr-discipline-gates.js post" }] },
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js post" }] },
      { "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/tdd-gate.js post" }] }],
    "PostToolUseFailure": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/three-strikes-gate.js post" }] },
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "node /path/to/ThumbGate/scripts/tdd-gate.js post" }] }],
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
and sets `THUMBGATE_PR_DISCIPLINE=1` (plus `THUMBGATE_TDD_GATE=1` if you also want the TDD gate active in cloud threads).
