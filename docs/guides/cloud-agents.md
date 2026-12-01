# ThumbGate in cloud agents

Cloud agents (Claude Code on the web, Claude project threads, Cursor cloud agents) start in a fresh container.
Nothing from your laptop install is there: no hooks, no rules, no feedback store. `thumbgate cloud-setup` fixes that.

## Claude Code cloud sessions and Claude project threads

Add one line to the cloud environment's setup script (it runs after the repositories are cloned):

```bash
if [ -d ThumbGate ]; then node ThumbGate/bin/cli.js cloud-setup || true; fi   # inside the ThumbGate repo
# any other repo:
npx --yes thumbgate cloud-setup || true
```

It writes the user-level `~/.claude/settings.json` hooks, so they load even when the session starts outside the
repository (project threads do). It keeps every hook it did not write, and a second run changes nothing.

## Cursor cloud agents

```bash
npx thumbgate cloud-setup --cursor --no-claude
git add .cursor/hooks.json .cursor/mcp.json && git commit -m "ThumbGate gates for Cursor cloud agents"
```

Cursor cloud agents run project-level `.cursor/hooks.json` and load project-level `.cursor/mcp.json`, so the agent
gets the ThumbGate tools as well as the gates; your laptop's `~/.cursor` files never reach a cloud agent.
`preToolUse` denies a catastrophic Shell call before it runs, as Claude Code's PreToolUse does. The entries call `npx --yes thumbgate@<version>`
(or `node bin/cli.js` inside the ThumbGate repo itself). `npx` needs npm registry access the first time, or a
copy already in the npm cache. Without registry access, install the package in the environment's install step
(`npm install -g thumbgate@<version>`) and pass `--runner=thumbgate`. Hosted (HTTP) MCP tools in cloud agents skip
`beforeMCPExecution`, so a `preToolUse` entry gates `MCP:<tool>` calls too.

## Thumbs feedback from a cloud chat

A thumbs-down typed in the cloud chat is captured in that session by the prompt hook and holds the action that
drew it right away. The container is thrown away afterwards, so to keep it set `THUMBGATE_API_KEY` in the cloud
environment (as a secret): the thumb is then forwarded to the hosted store (tagged `cloud-origin`), and your
laptop pulls it into its own rules at the next session start (`thumbgate sync-hosted`). Forwarding is best effort:
a detached process retries a network error, 429 or 5xx three times with backoff, then gives up, and the local
copy goes away with the container. To check, run `npx thumbgate sync-hosted --dry-run` on the laptop and look for
the `cloud-origin` entry. Outside a cloud session forwarding is off unless `THUMBGATE_FORWARD_FEEDBACK=1` (with a
key set); `THUMBGATE_FORWARD_FEEDBACK=0` turns it off everywhere.

## What blocks and what warns

Same as everywhere: catastrophic commands (rm -rf on home or root, force-push, reset --hard, clean -fdx, DROP
TABLE, killing the guard) and secrets block. Everything else warns and counts how often it fires, including the
social post check (no hashtags or no link). Escape hatch: `npx thumbgate unblock <gate-id> --reason "..." --ttl 1h`.
