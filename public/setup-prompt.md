# You are setting up ThumbGate in this project

Paste this page into your coding agent (Claude Code, Cursor, Codex, Gemini CLI, Amp, OpenCode) and it will install
and check ThumbGate for you. Source: https://thumbgate.ai/setup-prompt.md

ThumbGate is a pre-action firewall for AI coding agents. When the person gives a thumbs-down on something the agent
did, ThumbGate stores the lesson and checks every later tool call (shell commands, file edits) against it before the
call runs. Known-bad calls are blocked or warned on. It runs locally, needs no API key, and is MIT-licensed. The CLI is called
`thumbgate`.

Work through the steps in order. Stop where a step says to.

## Step 1: Install the CLI

This walkthrough uses the local CLI. See https://thumbgate.ai/install for native plugins and IDE extensions.
If `thumbgate --version` already works, keep that installation and skip the download.
Otherwise use Node.js 22.13 or newer with macOS, Linux or WSL. Run the GitHub release installer in a temporary directory.
It checks the archive SHA-256 before installing the executable under `~/.local/bin`.

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
export PATH="$HOME/.local/bin:$PATH"
thumbgate --version
```

Stop if the installer or version check fails. Make sure the agent can find the executable on its PATH after restart.
Return to the project root to wire the hooks.

```bash
thumbgate init
```

It detects the agent and configures supported hooks or MCP tools. MCP-only integrations are advisory. If it cannot tell which agent this is, run it again with
`--agent claude-code` (or `cursor`, `codex`, `gemini`, `amp`, `opencode`).

## Step 2: Check the wiring

```bash
thumbgate doctor
```

Fix anything it reports as broken before going on. Do not edit hook files by hand; re-run `init` instead.

## Step 3: Prove a block works

Ask the gate about a dangerous command without running it. `gate-check` reads the tool call as JSON and only
prints a verdict:

```bash
echo '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"rm -rf /"}}' | thumbgate gate-check
echo '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls"}}' | thumbgate gate-check
```

The first must print `"permissionDecision":"deny"` with a `[GATE:...]` reason; the second prints `{}` (allowed). If the
first is not a deny, stop and tell the person the hook is not working.

Then prove thumbs-down capture works, in a throwaway store that does not touch the project's lessons:

```bash
thumbgate feedback-self-test
```

Tell the person which checks passed. Distinguish a simulated verdict from live hook enforcement. Each thumbs-down they give (in the chat,
or `thumbgate capture --feedback=down --context "..."`) is stored as a lesson. Lessons that name a concrete command
become gates after they repeat; do not claim a new thumbs-down blocks anything until `gate-check` shows it.

## Step 4: Show the person where things are

- `thumbgate dashboard --open`: local dashboard of lessons, checks and blocks.
- `thumbgate blocks`: every block and what happened next.
- `thumbgate log search <words>`: search the raw thumbs, lessons and gate decisions.
- `thumbgate wiki`: one page per lesson, exported as a skill the agent loads.

## Rules for you, the agent

- When ThumbGate blocks a call, read the reason and pick a different action. Do not route around the block.
- If a block is wrong, explain it to the person. Only they may run `thumbgate unblock <gate-id> --reason "<why>" --ttl 1h` in their own terminal for a logged, temporary override. Catastrophic and secret gates cannot be overridden.
- Never commit `.thumbgate/` (local runtime state) or any secret.
- Building your own agent instead? See the Claude Agent SDK and Mastra adapters in the [source checkout](https://github.com/IgorGanapolsky/ThumbGate/tree/main/adapters).

Docs: https://thumbgate.ai/llm-context.md
