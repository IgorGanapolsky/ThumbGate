# Grok Build `beforeShellExecution` hook

Grok Build's shell guard hook speaks a different JSON contract than Claude Code PreToolUse hooks.

| Surface | stdin | stdout |
| --- | --- | --- |
| Grok Build `beforeShellExecution` | `{"command":"..."}` | `{"permission":"allow"\|"deny"}` |
| `thumbgate gate-check` | `{"tool_name":"Bash","tool_input":{"command":"..."}}` | `hookSpecificOutput.permissionDecision` |

Wire ThumbGate with `cursor-shell-gate`, which maps both directions and reuses the same `gates-engine` pipeline as `gate-check` (hard floor secret guard, security scan, learned rules). It does **not** turn on `THUMBGATE_STRICT_ENFORCEMENT`.

Add to `~/.cursor/hooks.json` under `beforeShellExecution` (`npx thumbgate init --agent cursor` does this for you). Don't point it at one install's `scripts/cursor-shell-gate.js`: with `failClosed`, a cleared npx cache or a deleted checkout then blocks every shell command.

```json
{
  "command": "npx --yes --package thumbgate@latest thumbgate cursor-gate",
  "timeout": 10,
  "failClosed": true
}
```

Or after install:

```json
{
  "command": "npx --yes --package thumbgate@latest thumbgate cursor-shell-gate",
  "timeout": 10,
  "failClosed": true
}
```

### What happens when the hook fails

- If ThumbGate's own script errors (unreadable input, engine failure) it answers `deny`, so the command does not run. `tests/cursor-fail-closed.test.js` runs this.
- The Grok Build plugin's `gate-check.sh` does the same: no output, a failed command or anything that is not an allow or deny decision is answered `deny` with exit code 2.
- If Grok Build itself cannot run the hook (a crash or a timeout), Grok Build's own rule applies: per Grok Build's hooks documentation a hook that fails that way is allowed through unless its entry sets `failClosed: true`. Every entry ThumbGate ships or writes sets it, and `thumbgate init` adds it to an older entry. We have not made Grok Build time out a hook in a test; this part rests on Grok Build's documentation, so check it on your Grok Build version.
- Dashboard-distributed (Enterprise) hooks do not accept `failClosed`, per the same documentation, so those hooks fail open.

Remove any entry that pipes Grok Build's payload directly to `thumbgate gate-check` — that hook expects Claude's PreToolUse shape and Grok Build will ignore its stdout.

## Thumbs-down holds, chat send rules and the claim gate

The marketplace plugin (`plugins/cursor-marketplace/hooks/hooks.json`) also wires:

| Grok Build hook | Command | What it does |
| --- | --- | --- |
| `beforeSubmitPrompt` | `scripts/prompt-capture.sh` | A typed thumbs-down is captured and holds the action that drew it before the next tool call |
| `beforeMCPExecution` | `scripts/cursor-hook.sh mcp-gate` | MCP calls (chat sends included) go through the gates: holds, raw URL, "I do not know", second new bubble |
| `afterShellExecution`, `afterMCPExecution`, `afterAgentResponse` | `scripts/cursor-hook.sh record` | Records the turn for the claim gate |
| `stop` | `scripts/cursor-hook.sh stop` | An unchecked status claim ("sign-in is refused", "the host is down") gets one follow-up message sending the agent back to check |

Grok Build runs plugin hooks from the plugin directory, so ThumbGate reads the project from `workspace_roots[0]`.
