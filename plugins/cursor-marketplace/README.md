# ThumbGate — for Cursor

`ThumbGate` is the human-facing plugin name in Cursor listings.
`thumbgate` stays the plugin slug, npm package, and launcher target.

The canonical short description is:

> ThumbGate checks shell commands before they run. Give a command a thumbs-down to flag matching retries. Learned rules warn by default.

How it works:

- 👎 **Thumbs down** a command to warn the agent before a matching retry.
- 👍 **Thumbs up** good work — the agent remembers the pattern
- **History-aware lesson distillation** — vague thumbs-down signals can be grounded in up to 8 prior recorded entries and the failed tool call
- **Cross-session memory** — lessons persist between conversations
- **Automatic enforcement** — repeated failures become prevention rules
- **Zero config** — install and start giving feedback

## What's included

### Rules

| File | Always on | Description |
|------|-----------|-------------|
| `rules/pre-action-gates.mdc` | Yes | Before risky tool calls (git push, rm -rf, npm publish, deploy), check prevention rules via the thumbgate MCP server. Blocks and explains if a rule matches. |
| `rules/feedback-capture.mdc` | No | After any mistake or unexpected behavior, prompt to capture structured feedback with context and tags. |
| `rules/session-continuity.mdc` | No | At session start, recall past context; at session end, hand off state for next session. |

### Skills

| Skill | Description |
|-------|-------------|
| `recall-context` | Recall relevant past failures, prevention rules, and context packs before starting a coding task. |
| `capture-feedback` | Capture structured thumbs up/down feedback with context, tags, and optional rubric scores. |
| `search-lessons` | Search promoted lessons for corrective actions, lifecycle state, linked rules, and linked gates. |
| `prevention-rules` | Generate and review prevention rules auto-promoted from repeated failure patterns. |

### Agent

| Agent | Description |
|-------|-------------|
| `reliability-reviewer` | A reliability-focused reviewer that checks code changes against known failure patterns from the project's ThumbGate memory. |

### Commands

| Command | Description |
|---------|-------------|
| `/check-gates` | Run a Pre-Action Gate check against prevention rules before executing a risky action. |
| `/show-lessons` | Display promoted lessons and their corrective actions. |
| `/capture-feedback` | Quick feedback capture with structured signals. |

### Hooks

| Hook | Trigger | Description |
|------|---------|-------------|
| `beforeShellExecution` | `git push`, `rm -rf`, `npm publish`, `deploy` | Runs `scripts/gate-check.sh` to evaluate the command through ThumbGate `gate-check` before execution. |
| `beforeShellExecution` | `swarm-claim.py`, `az repos pr update`, `git commit`, `but commit`, `but push` | Runs `scripts/gate-check.sh` before a losing agent's next commit or push, a second-risk draft publish, and the claim script itself. |
| `afterShellExecution` | `swarm-claim.py` | Runs after the command finishes, including a non-zero exit. Exit 3 ends the turn and arms the next edit, commit, or push deny for that session only. |

### MCP Server

| Server | Command |
|--------|---------|
| `thumbgate` | `bash -c` runs the embedded `scripts/mcp-launch.sh`, which starts `scripts/mcp-serve.sh`; the plugin root is passed as `${CLAUDE_PLUGIN_ROOT}` |

The MCP server runs from the full ThumbGate repository that Grok Build installs with the plugin. It requires Node.js, but not a separately installed `thumbgate` command.

Both MCP configurations start `scripts/mcp-launch.sh` through `bash -c`. The desktop app replaces `${CLAUDE_PLUGIN_ROOT}` with the installed plugin directory. Self-hosted workers and cloud agents can pass that placeholder through unchanged; the launcher then uses a plugin root exported by the host, or the newest verified ThumbGate copy in the plugin cache under the home directory. If none is found, it runs an installed `thumbgate` command when one exists, and otherwise exits without downloading anything.

## Install

### Cursor Marketplace Status

ThumbGate has a Cursor plugin bundle in this repo, but do not claim public Cursor Marketplace availability until the Cursor dashboard shows the listing live. As of 2026-06-24, `npm run cursor:marketplace:doctor:json` reports `publicStatus: not_live`; the public listing page title is `Marketplace Plugin Not Found | Cursor Plugins`.

Use this path when publishing or refreshing the public listing:

1. Open `https://cursor.com/dashboard/plugins`.
2. Click **Add Plugin** or **Browse Marketplace**.
3. Submit/import `plugins/cursor-marketplace/`.
4. Use `ThumbGate` as the display name and `thumbgate` as the slug.
5. Verify the listing appears in the dashboard before saying "available in the Cursor Marketplace."

### Team Marketplace

Cursor Teams and Enterprise can import this repository through `Dashboard -> Settings -> Plugins -> Team Marketplaces`. If Cursor exposes `Enable Auto Refresh`, turn it on so repo-backed plugin updates refresh automatically.

This is the most honest install path for a buyer before public marketplace approval: repo-backed, controlled by the team admin, and easy to refresh after ThumbGate releases.

### Cursor Directory

Treat Cursor Directory as a discoverability surface, not the runtime distribution channel. It helps people find the plugin, but npm releases do not rewrite directory copy on their own. The Cursor Directory does not auto-refresh from npm.

If a manual submission form asks for `Name`, use `ThumbGate` instead of the slug.

### Manual setup

Use the existing project bootstrap:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent cursor
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows, install with the same script inside WSL, then run `thumbgate init --agent cursor`.

Or copy the plugin MCP config into `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "thumbgate": {
      "command": "thumbgate",
      "args": ["serve"]
    }
  }
}
```

Full setup guide: https://thumbgate.ai/guide

## Update behavior

- Runtime updates: the Grok Build plugin runs ThumbGate from its own repository checkout; update that plugin with `grok plugin update thumbgate`. The manual setup above runs an installed `thumbgate serve`; update that runtime with `thumbgate update`.
- Metadata updates: `npm publish` does not refresh the marketplace description, screenshots, README, or directory listing copy. Republish the plugin bundle when those assets change.
- Guaranteed rollouts: if you need deterministic behavior for a specific release, pin a version manually in local config instead of relying on `@latest`.

## Feedback

Use the `/capture-feedback` command or the `capture_feedback` MCP tool to send structured feedback directly to the ThumbGate memory system. Feedback drives prevention rule generation — repeated failure patterns are auto-promoted into enforceable gates.

When the user only gives a quick `thumbs_down`, `wrong`, or `correct`, the Cursor plugin should include up to 8 prior recorded entries and the failed tool call in `chatHistory` so ThumbGate can propose the lesson automatically. If the explanation comes later, reuse the earlier event with `relatedFeedbackId` so the linked 60-second follow-up session refines the same feedback record instead of creating an isolated duplicate.

## What makes this useful in Cursor

ThumbGate gives Cursor agents a practical guardrail layer:

- **Pre-Action Gates** block known-bad actions before tool use
- **Prevention rules** auto-generated from repeated failures
- **Context packs** keep relevant project history in scope
- **Feedback capture** with structured up/down signals and history-aware lesson proposals
- **Reliability reviewer** checks changes against known failure patterns

Verification evidence for shipped behavior lives in `docs/VERIFICATION_EVIDENCE.md`.
Release and promotion rules live in `docs/CURSOR_PLUGIN_OPERATIONS.md`.
Proof-backed setup path: https://thumbgate.ai/guide
