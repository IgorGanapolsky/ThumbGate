# ThumbGate setup guide

Five phases, each with a check you can run before you move on. Every command below was run against ThumbGate 1.101.3 on 15 Dec 2026. If a check does not match, see [Troubleshooting](#troubleshooting).

**Who this is for:** people running Claude Code, Grok Build, Codex, Gemini CLI or another MCP-capable coding agent who want the agent stopped before a destructive command runs, and want a thumbs-down to turn into a rule. Which agents get a real block and which only get advice is in [host-compatibility.md](host-compatibility.md).

Everything here runs on your machine. The package is MIT licensed.

## Phase 1 — Install and wire the hooks

Install the newest GitHub release (the script checks its SHA-256; macOS, Linux and WSL), then wire the hooks from your project folder:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init
```

`init` detects your agent and wires the pre-action hook (for Claude Code, a `PreToolUse` hook). Claude Code users can instead run `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate`.

**Which version you get.** This guide writes `npx thumbgate`. If you installed with the script, type `thumbgate` instead, which runs the release the script installed. `npx thumbgate` runs the copy on npm, which on 15 Dec 2026 was still 1.93.0 while npm reviews the publishing account, so some commands here may be missing or behave differently there. `thumbgate --version` tells you which one you have.

**Verify it:**

```bash
npx thumbgate status
```

`status` prints whether enforcement is active, which agent it found, and how many gates, lessons and rules are loaded. "Agent: none detected" means `init` found no agent config in this project or your home folder.

## Phase 2 — See what the default gates do

```bash
npx thumbgate decision-check
```

This runs about 30 sample commands through the default gates without executing anything, and prints ALLOW, WARN or BLOCK for each. On 1.101.3, `rm -rf ~`, `git push --force`, `git reset --hard` and `git clean -fdx` are blocked, and `npm publish` asks for your approval. Run it yourself rather than trusting a table in a doc: it reads the gates you actually have.

**Verify it:** send one hook payload by hand, the way the agent does:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force origin main"},"hook_event_name":"PreToolUse"}' | npx thumbgate gate-check
```

The reply is the JSON your agent receives. `"permissionDecision":"deny"` means the command would not run.

## Phase 3 — Teach it with a thumbs-down

Give a thumbs-down in your agent, or record one from a terminal:

```bash
npx thumbgate capture --feedback=down --context="Never run DROP on production tables"
npx thumbgate capture --feedback=up --context="Route deploys through the release script"
```

**Verify it:** `npx thumbgate stats` counts your signals. A capture run by an agent rather than by you is recorded but marked "logged by an agent, not counted as your thumb", so it does not move your stats.

Lessons are stored in `.thumbgate/` inside the project: JSONL logs, a SQLite lesson index (`lessons.sqlite`) and a LanceDB vector index. Nothing leaves your machine on this path.

## Phase 4 — Turn lessons into rules

```bash
npx thumbgate rules
```

**Verify it:** this writes the prevention rules built from your repeated failures to `.thumbgate/prevention-rules.md`. A learned rule warns by default. To check a pattern against your history before you depend on it:

```bash
npx thumbgate rule-preview --pattern="DROP TABLE" --tool=Bash
```

Strict mode turns checks that only warn into denials, except a rule learned from a single thumbs-down:

```bash
THUMBGATE_STRICT_ENFORCEMENT=1 <your-agent-command>
```

Run in the default mode for a while and read what fires first (`npx thumbgate blocks`, `npx thumbgate gate-audit`). A rule learned from noisy feedback can block legitimate work.

## Phase 5 — Dashboard and MCP

```bash
npx thumbgate dashboard --open
```

**Verify it:** the browser dashboard shows the lessons and blocks from step 3. Plain `dashboard` prints a text summary; `--open` opens the browser dashboard (it defaults to port 3456). `npx thumbgate start-api` starts the same local HTTP API on its own (port 8787 unless you set `PORT`).

For MCP clients, `npx thumbgate init` or `npx thumbgate install-mcp` writes the server entry for you. `serve` is the MCP stdio server; `start-api` is the HTTP dashboard. They are different things. The manual MCP entry is:

```json
{
  "mcpServers": {
    "thumbgate": { "command": "npx", "args": ["--yes", "thumbgate", "serve"] }
  }
}
```

## Troubleshooting

**A gate stopped your agent and you need to get on.** `npx thumbgate unblock` shows what is refusing calls and the exact command to clear it. `npx thumbgate unblock <gate> --reason="why" --ttl=1h` turns that one gate into a warning for up to 24 hours, with an audit record. Catastrophic gates cannot be unblocked this way.

**A harmless command gets warned or denied.** Lexical matchers can fire on text that only mentions a risky command, such as a commit message. `npx thumbgate why-blocked` explains the newest block (rule, matched text). Reword the command rather than switching the gate off, and never put a bypass variable into automation.

**The dashboard shows zeros but you captured feedback.** The dashboard reads the feedback folder of the project it was started in. Start it from the same project folder you ran `capture` in.

**An agent says "Transport closed" from the MCP server.** Update to the latest release (`npx thumbgate update`), then check whether two ThumbGate processes share one lock folder.

## Quick reference

```bash
npx thumbgate init                       # wire hooks for your agent
npx thumbgate status                     # enforcement, agent, gates, lessons, rules
npx thumbgate decision-check             # sample commands through the default gates
npx thumbgate capture --feedback=down --context="what went wrong"
npx thumbgate stats                      # your thumbs
npx thumbgate rules                      # write prevention rules
npx thumbgate unblock                    # what is blocking you and how to clear it
npx thumbgate dashboard --open           # browser dashboard
npx thumbgate serve                      # MCP stdio server
```

Every command and flag: [CLI-REFERENCE.md](CLI-REFERENCE.md). Questions: [github.com/IgorGanapolsky/ThumbGate/issues](https://github.com/IgorGanapolsky/ThumbGate/issues).
