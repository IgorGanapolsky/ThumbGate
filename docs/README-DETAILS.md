# ThumbGate: full README

The short [README](../README.md) covers install and first use. This page keeps everything else that used to live there: how enforcement works, every agent's install path and coverage, product facts, pricing detail and project background.

## A feedback loop, not a black box

The more work you hand to agents, the less of it you can read. What a person can still do is say "no, not that", and ThumbGate keeps that signal instead of losing it when the session ends.

- **Corrections stick.** A 👎 with a reason becomes a lesson the agent sees before a matching action, and repeated ones become checks.
- **You can see whether it is working.** `thumbgate stats` shows your approval rate and recent trend. `thumbgate effect` shows how often the same mistake came back after a lesson, and which blocks you later overrode. `thumbgate effect --receipts` lists each thumbs-down correction from the last 30 days and whether the same mistake was thumbed down again. `thumbgate blocks` flags blocks that were overridden within 10 seconds. `thumbgate recap` writes a shareable summary.
- **The checks can tune themselves, under your control.** `thumbgate improve` proposes loosening a check you keep overriding or tightening one that keeps firing. Nothing changes until you run it with `--apply`.
- **Output you can verify, judgment you keep.** As agents do more of the typing, the scarce part is a person who decides what is acceptable and can show that the decision held. Your 👍 and 👎 are that judgment, and `thumbgate effect --receipts` is the evidence: each correction and whether the same mistake came back.
- **Your feedback is data you own.** Pro exports your 👍 and 👎 as DPO preference pairs (`thumbgate export-dpo`) for your own fine-tuning or evaluation.

What it is not: ThumbGate does not retrain your model, and it does not analyze the sentiment of your text. It counts your explicit thumbs.

### Release gates around a non-deterministic agent

The model is probabilistic; the check in front of it is not. A rule match decides every block, so the same command gets the same answer every time. Read this next to an enterprise MCP gateway, not instead of one: the gateway decides who may call which tool across servers, and ThumbGate decides what an agent may run on the developer machine. Details, including what it does not do (no credential brokering, no sealed store): [a developer-side gate before the enterprise MCP gateway](https://thumbgate.ai/learn/developer-side-gate-before-the-enterprise-mcp-gateway). Replay a rule on your own history before relying on it with `thumbgate rule-preview --pattern "<regex>" --check`, and export the decision trail with `thumbgate audit-export`. Measured numbers, including false alarms and what is not measured: [how we test whether learned rules help](https://thumbgate.ai/learn/how-we-test-whether-learned-rules-help).

---

## Quick Start

You need Node.js 18 or newer. Inside Claude Code, the two `/plugin` commands in [Install for Claude Code](#install-for-claude-code) are the whole setup. From a terminal, run these in the project where Claude Code works:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent claude-code   # installs the PreToolUse hooks
thumbgate doctor                     # checks that the hooks are really wired
```

The script installs the newest GitHub release and checks the tarball's SHA-256 before installing; ThumbGate's own dependencies still come from npm. Set `THUMBGATE_VERSION=x.y.z` before `sh thumbgate-install.sh` to pin a version. The script supports macOS, Linux and WSL.

**On native Windows,** use the Claude Code plugin, or run the install script inside WSL.

Without the script, `npx github:IgorGanapolsky/ThumbGate#vX.Y.Z` also works on npm 10 and 11; npm 12 blocks Git installs unless you pass `--allow-git=all`.

**What success looks like:** `doctor` prints `Overall: READY` and exits with code 0. If it says something is missing, it lists what to fix; run `init` again or pick your agent from the [table below](#install-for-your-agent).

That's it. The built-in checks are now active. Your agent can keep working as usual; ThumbGate only speaks up when a tool call matches a check.

**See a block without risking anything.** This hands ThumbGate the same input your agent's hook would, without running the command:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | thumbgate gate-check
```

You get `"permissionDecision":"deny"` and `[GATE:force-push] Force push blocked.` In a real session, the agent gets that answer and the push never runs.

### Your first gate, start to finish (Claude Code)

Run in an empty git project with an empty `HOME` from the published package on 27 Nov 2026. `…` marks lines cut for length. The two `echo` lines send the hooks what Claude Code sends them, so nothing is deployed.

**1. Install**

```console
$ thumbgate init --agent claude-code
…
  Claude Code: wired PreToolUse hook
…
```

**2. The agent is about to run a command.** `{}` means ThumbGate has no objection.

```console
$ echo '{"tool_name":"Bash","tool_input":{"command":"npm run deploy:staging"},"session_id":"demo"}' | thumbgate gate-check
{}
```

**3. Create the gate.** In Claude Code you just type `thumbs down: that deployed to the wrong environment`. From your own terminal (an agent's shell tool cannot run this command):

```console
$ echo '{"prompt":"thumbs down: that deployed to the wrong environment","session_id":"demo"}' | thumbgate hook-auto-capture
ThumbGate hold: thumbs-down received. `npm run deploy:staging …` is refused until the person says "go ahead". Ask what to change. …
✅ Feedback captured …
```

**4. Trigger it: the block**

```console
$ echo '{"tool_name":"Bash","tool_input":{"command":"npm run deploy:staging"},"session_id":"demo"}' | thumbgate gate-check
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"[GATE:thumbs-down-hold] The person gave a thumbs-down right after `npm run deploy:staging …`. That action is held until the person says to go on (a thumbs-up or \"go ahead\"). …"}}
```

**5. Check the wiring**

```console
$ thumbgate doctor
…
Overall: READY
…
ThumbGate MCP wiring doctor: OK
…
  held: `npm run deploy:staging …`  clear it: thumbgate holds release
…
```

This gate is a [hold](#holds-and-how-to-release-or-remove-a-gate): `thumbgate holds release` clears it.

### Teach it your first rule (optional)

When your agent does something you never want repeated, give it a thumbs-down:

In Claude Code you can also install it as a plugin:

```
/plugin marketplace add IgorGanapolsky/ThumbGate
/plugin install thumbgate@thumbgate-marketplace
```

```bash
thumbgate capture --feedback=down --context="Never run DROP on production tables" --what-went-wrong="agent proposed DROP" --what-to-change="require review for DROP"
```

From then on the agent sees that lesson before a matching action. After three matching thumbs-downs it becomes a check that warns, or blocks with `THUMBGATE_STRICT_ENFORCEMENT=1`. (`DROP TABLE` itself is already denied by default.)

To see your rules and what was caught, run `thumbgate dashboard --open`. An empty dashboard on day one is normal; it means nothing has fired yet.

Want a phased walkthrough with a verify step at every stage? Follow the [Progressive Setup Guide](GUIDE.md) ([Progressive wiring](https://thumbgate.ai/guides/progressive-wiring) online; numbered configs in [`config/progressive/`](../config/progressive/)).

---

## Install for your agent

Install once with the script above, then run the commands below, for example `thumbgate init --agent codex`.

| Agent | Command | Enforcement |
|-------|---------|-------------|
| **Claude Code** | `/plugin install thumbgate@thumbgate-marketplace` ([details](#install-for-claude-code)) | 🛡️ Hard — PreToolUse |
| **Codex** | `thumbgate init --agent codex` | 🔒 Tested in Codex CLI 0.180.0: shell commands and file patches, once you trust the hooks with `/hooks` |
| **Gemini CLI** | `thumbgate init --agent gemini` | ✅ Shell commands stopped by the BeforeTool hook, tested inside Gemini CLI 0.74.1 with a stand-in model (`node scripts/prove-gemini-cli.js`). Needs a release newer than 1.104.0; run `init` again after updating |
| **Antigravity** | `thumbgate init --agent antigravity` | 🔌 Wired — PreToolUse hook, checked with Antigravity's documented payload, not yet run inside Antigravity |
| **ForgeCode** | `thumbgate init --agent forge` | 🛡️ Hard — `pre_tool_use` |
| **Cursor** | `thumbgate init --agent cursor` | 🛡️ Hard for shell commands — `beforeShellExecution` hook denies them. 💬 Advisory for every other Cursor tool (file edits, MCP calls) — MCP `gate_check`. If the hook errors, the command is denied (fails closed; see [Cursor adapter](../adapters/cursor/CURSOR.md#what-happens-when-the-hook-fails)). |
| **Cline** | `thumbgate init --agent cline` | 💬 Advisory — MCP + `.clinerules` |
| **OpenCode** | `thumbgate init --agent opencode` | 💬 Advisory — MCP `gate_check` |
| **Any MCP agent** | `thumbgate serve` | 💬 Advisory — MCP `gate_check` |
| **Amp** | `thumbgate init --agent amp` | 📝 Feedback capture |
| **GitHub Actions** | `uses: IgorGanapolsky/ThumbGate@v1` | 🩺 Marketplace Action — doctor / AI inventory in CI |

Per-agent guides: [Claude/Codex bridge](../plugins/claude-codex-bridge/README.md) · [Codex profile](../plugins/codex-profile/README.md) · [Cursor](../docs/CURSOR_PLUGIN_OPERATIONS.md)

### Install scope: machine-wide vs per-project

| Scope | Command | Claude Code hooks | MCP entry | Lessons and dashboard data |
|-------|---------|-------------------|-----------|----------------------------|
| **Machine-wide** (default) | `thumbgate init` | `~/.claude/settings.json`, so they run in every repo on this machine | `<repo>/.mcp.json` | `<repo>/.thumbgate/` |
| **Per-project** | `thumbgate init --project` | `<repo>/.claude/settings.json`, so they run only in this repo | `<repo>/.mcp.json` | `<repo>/.thumbgate/` |

Lessons stay per repo in both scopes: a 👎 in `repo-A` does not flag anything in `repo-B`. Cross-repo blocking is not automatic. Versions before 1.31 kept lessons in `<repo>/.claude/memory/feedback/` or `~/.thumbgate/projects/<name>/`. ThumbGate reads `<repo>/.thumbgate/` first once it exists, and `init` creates it, so copy the old files into `<repo>/.thumbgate/` to keep those lessons. Keep `.thumbgate/` out of git. Inits before 1.44.0 wrote hooks to `~/.claude/settings.local.json`, which Claude Code does not read. From 1.44.0 the ThumbGate MCP server moves them to `~/.claude/settings.json` the next time it starts (set `THUMBGATE_DISABLE_CLAUDE_SELF_HEAL=1` to stop that), `thumbgate init` moves them right away, and `thumbgate doctor` tells you if they are still in the old file. `<repo>/.claude/settings.json` is the file teams usually commit, so check the hook paths in it before you commit it.

Skills and slash commands can run shell commands while they load (``!`cmd` ``), and Claude Code never sends those to PreToolUse. On Claude Code 2.1.332 or later, `init` also wires the `PreSkillShellCommand` hook (`thumbgate skill-shell-gate`), which runs the same gate-check on them, and the MCP server adds it to older installs on its next start. It warns by default and logs to `.thumbgate/skill-shell-gate-log.jsonl`. Set `THUMBGATE_SKILL_SHELL_GATE=enforce` to block those commands, or `off` to skip the check.

For an MCP-only install, `thumbgate install-mcp` adds `mcpServers.thumbgate` to `~/.claude/settings.json`, and `thumbgate install-mcp --project` adds it to `<repo>/.claude/settings.json` instead. Neither writes hooks.

**MCP tools (surface):** `gate_check` (read/evaluate proposed tool call), feedback capture + session tools (write), dashboard/stats (read). Destructive agent actions stay blocked/warned by PreToolUse — ThumbGate does not execute user shell commands for you.

**Does the gate cover MCP tool calls?** Yes, for Claude Code: the installed PreToolUse hook uses the matcher `.*` (`scripts/auto-wire-hooks.js`), so `mcp__server__tool` calls go through the same gate as Bash, Edit and Write.

### Any MCP client, Glama, or registry install (stdio)

Directories and clients that install ThumbGate as an MCP server must start **stdio MCP**, not the HTTP API:

```bash
thumbgate serve
```

- Equivalent: `thumbgate mcp`
- Do **not** use `npm start` for MCP — that launches the hosted HTTP API (`src/api/server.js`), not the agent-facing stdio server.

---

## What a 👍 and a 👎 do

| You give | What ThumbGate does |
|----------|---------------------|
| 👎 typed in the agent session right after a command | Makes a learned rule that denies that command the next time the agent tries it, with your reason (since 1.64.0). A rule that would have blocked your past safe calls stays a warning. Lift a deny for an hour with `thumbgate unblock <gate-id>`. |
| 👎 from the CLI with only a sentence of context (no command attached) | Saves a lesson the agent sees before a matching action. On the third matching 👎, a check fires: a warning by default, a block with `THUMBGATE_STRICT_ENFORCEMENT=1`. |
| 👍 with one sentence of context | Saves a success lesson and counts it in your stats. It does not create, loosen or lift a check. |
| 👍 or 👎 with no context and no command | Logged only. Nothing is stored or promoted. |
| 👍 right after a command, with auto-approve on (opt-in) | The next call with the same pattern (for example `npm test`, `git status`) skips Claude Code's permission prompt. Hard blocks still win, a later 👎 on the pattern revokes it, and chained commands, `sudo`, `rm`, force-push, `curl -k` and `Write` are never auto-approved. In Claude Code auto mode the approval also skips the auto-mode classifier (tested on 2.1.332), so git commands that can discard work (`checkout`, `restore`, `reset`, `stash`, `rebase`, `commit --amend`) only match the exact command you gave 👍. Turn on with `thumbgate auto-approve on`; see what it learned with `thumbgate auto-approve status`. |

Example: the agent runs `npm run deploy:staging` and you type *"thumbs down: that pushed to the wrong environment"*. The next `npm run deploy:staging` gets a warning, with your reason, before it runs. You thumbs-down it a second time, and it becomes a learned rule that warns on every later run. A later 👍 on the same command is saved as a success lesson, and the rule stays in place.

### Holds, and how to release or remove a gate

A **hold** is a pause. When you type a 👎 right after the agent ran something, ThumbGate warns the agent, with your reason, before that same action (the same tool; for a shell command, the same first three words) until you say to go on. With `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode the hold refuses it instead. A hold on inline code (`python3 -c`, a heredoc, a pipe into Python) covers that script in any form, not every later `python3` run. It exists so the agent cannot repeat what you just marked wrong. A hold lasts up to 24 hours, and several 👎 on the same action count as one hold.

Three ways out:

1. **Say it.** Start your message with "go ahead", "continue", "proceed", "resume" or "unblock", or give a 👍.
2. **Clear it now.** Run `thumbgate holds release` in the project folder. `thumbgate holds` lists what is held.
3. **Turn the hold off.** Run `thumbgate holds off`. It takes effect in the session that is already running, and `thumbgate holds on` brings it back. Setting `THUMBGATE_THUMBS_DOWN_HOLD=0` before you start a session does the same for that session.

Turning the hold off keeps every other gate: the denied-by-default commands (force-push, secrets sent out, `rm -rf` on home and the like) and the chat send rules stay on. `THUMBGATE_SEND_GATE=0` is the switch for the whole chat send gate, holds included. `thumbgate break-glass` does not lift a hold.

Limits: a hold matches the same tool or the same first three words, so reordered flags are still held but a command that starts differently (another tool, for example) is not, and ThumbGate is not a sandbox.

### Unblock a gate

`thumbgate unblock` (1.60.0+) shows which gate or hold refused a call and the exact command that clears it.

- `thumbgate holds release` releases thumbs-down holds. It is the person's to run (an agent that runs `unblock holds` is refused and told to ask).
- `thumbgate unblock <gate> --reason "why" --ttl 1h` grants a time-boxed, audited override for that one gate (24 hours at most; `--revoke` ends it early). The override turns the gate into a warning even in strict mode or under `THUMBGATE_HARD_BLOCK_GATES`.
- Catastrophic commands, secrets and attempts to switch off ThumbGate are built to stay blocked. Change the command instead (on 1.104.1 an agent could still clear a hold in our tests). From 1.61.0 the money and outbound-send gates (`financial-control`, `outbound-email-send` and the other never-demoted floors) can't be unblocked either, if you've turned them into blocks with `THUMBGATE_HARD_BLOCK_GATES`.
- From 1.61.0 the local dashboard (`thumbgate dashboard --open`) has an Unblock panel that does the same with buttons.

Agents can use the `thumbgate-unblock` skill (`skills/thumbgate-unblock/SKILL.md`) instead of asking a person.

---

## How it works (short)

1. **Capture** 👍/👎 feedback (CLI, MCP, linked feedback session flow / `open_feedback_session`, or [ThumbGate GPT](https://thumbgate.ai/go/gpt?utm_source=github&utm_medium=readme))
2. **Promote** concrete lessons via history-aware lesson distillation into prevention rules
3. **Evaluate** the next proposed tool call against active rules (literal/AST + local vectors)
4. **Allow / warn / deny** before the tool runs

```bash
thumbgate brain --write   # → .thumbgate/BRAIN.md (lessons + gates in one artifact)
```

Pro operators can invoke `search_lessons` through MCP and use `thumbgate lessons` from the CLI. History-aware feedback sessions and lesson search are Pro capabilities; Free does not include recall or search.

### How enforcement works

It **hard-blocks detected secret leaks and two direct self-disable command classes by default** — commands that terminate the ThumbGate gate process or enable its bypass environment override. It also denies catastrophic commands by default: force-push, `git reset --hard`, `git clean -fdx`, `rm -rf` on home or root, `DROP TABLE`, `find / -delete`, and cloud or cluster wipes (`terraform destroy`, `kubectl delete`, `aws s3 rm`). Since 1.59.0 every other gate, including 👎 holds and rules learned from 👎, **warns and counts its fires** (`thumbgate gate-stats`). `THUMBGATE_HARD_BLOCK_GATES=<gate,gate>` turns chosen gates back into blocks. Set `THUMBGATE_STRICT_ENFORCEMENT=1` for strict mode: most Warnings become Denied, but a rule learned from one 👎 stays a Warning. The [product facts](#product-facts) table lists each case.

| Verdict | Default behavior |
|---------|------------------|
| ⛔ **Hard-block** | Detected secret leaks; process-kill/environment-override self-disable; changes to the `hooks` section of Claude settings; catastrophic commands (force-push, `git reset --hard`, `git clean -fdx`, `rm -rf` on home or root, `DROP TABLE`, `find / -delete`, cloud and cluster wipes) |
| 👎 **Warn + log** | 👎 holds, rules learned from 👎, fetch-and-run, spend and email sends, vulnerability and license findings, other matching rules (most become Denied in strict mode; see [product facts](#product-facts)) |
| 👍 **Allow** | Everything else |

**Accepted feedback is stored as local lessons.** Repeated concrete failures become prevention rules that warn by default. The model is not retrained. Prompt evaluation (`thumbgate eval`) turns accepted feedback into reusable eval cases and local proof reports.

**Honest disclaimer:** ThumbGate does not update model weights. It intercepts tool calls at runtime. Local-first — no cloud required for the enforcement path.

**Host-level limits (Claude Code):** enforcement holds only on paths where the hook runs.

- `claude --safe-mode` starts without user/project hooks and `claude --bare` skips hook discovery entirely, so ThumbGate does not run on either path ([CLI reference](https://code.claude.com/docs/en/cli-reference); safe-mode also observed by an external harness on 2.1.332, while that harness's `--bare` run was inconclusive).
- A hook that exits 1 is treated as an error and the call goes through; only exit code 2 or a JSON deny blocks. ThumbGate answers with JSON decisions, so its blocks do not depend on exit codes.
- If you install another PreToolUse hook that returns `updatedInput`, the hook that finishes last wins, so a hook finishing after ThumbGate can rewrite a command ThumbGate allowed. A later deny still blocks. `thumbgate doctor` lists any other PreToolUse hooks it finds in user and project settings (managed, plugin and `--settings` hooks are not inspected) — but this is a warning only; it cannot prevent a rewrite, and the residual gap stays until the executor itself verifies the decision.

(Exit-code, last-finisher and safe-mode behavior measured by an external harness on Claude Code 2.1.332, 3 runs per case, judged by what reached disk: the `claude-code-cli-hooks` examples in the `oxdeai/oxdeai` repository, 2026-11-28.)

[![AI Agent without ThumbGate vs Agent guarded by ThumbGate](../public/assets/diagrams/thumbgate-agent-meme.jpg)](https://thumbgate.ai/#demo?utm_source=github&utm_medium=readme_meme)

```
  Agent tries:   rm -rf tests/
  ThumbGate:     👎 WARN + LOG — "Never delete test directories"
                 Pattern matched: rm.*-rf.*tests
                 Source: your thumbs-down from last Tuesday
                 Strict mode: ⛔ DENY before tool execution
```

<details>
<summary><b>Architecture diagram & stack</b></summary>

[![ThumbGate Architecture](../docs/diagrams/thumbgate_architecture.png)](https://thumbgate.ai/#how-it-works)

```mermaid
flowchart LR
    A["Agent tool call"] --> B{"Rule match?"}
    B -- exact --> D["On-device gate"]
    B -- semantic --> C["Local LanceDB"]
    C --> D
    D -- secret/kill --> E["⛔ Hard-block"]
    D -- known-bad --> G["👎 Warn + log"]
    D -- safe --> F["👍 Allow"]
```

</details>

<details>
<summary><b>Built-in checks</b></summary>

```
⛔ secret-exfiltration → hard-block (default)
⛔ self-protect-kill   → hard-block (default)
⛔ self-protect-env-override → hard-block (default)
⛔ self-protect-hooks-disable → hard-block (default)
⛔ force-push          → hard-block (default)
⛔ git-reset-hard      → hard-block (default)
⛔ git-clean-force     → hard-block (default)
⛔ rm-rf-home-or-root  → hard-block (default)
⛔ db-drop-table-production → hard-block (default)
⚠️ thumbs-down-hold    → warn; hard-block under strict
⛔ auto-* (learned)    → deny (stays warn if it would have blocked past safe calls)
⚠️ protected-branch    → warn; hard-block under strict
⚠️ unresolved-threads  → warn; hard-block under strict
⚠️ package-lock-reset  → warn; hard-block under strict
```

</details>

<details>
<summary><b>CLI cheatsheet</b></summary>

```bash
thumbgate init
thumbgate doctor
thumbgate capture up|down "<text>"
thumbgate lessons
thumbgate brain --write
thumbgate dashboard --open
thumbgate break-glass --reason="ThumbGate over-fired"   # 5-min recovery, yours to open: run it in your own terminal or type "break glass: <reason>" in Claude Code chat
```

</details>

<details>
<summary><b>Pro: lesson + DPO export</b></summary>

```bash
# Portable lessons
curl -X POST http://localhost:3456/v1/lessons/export \
  -H "Authorization: Bearer $THUMBGATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"outputPath": "./lessons-export.json"}'

# DPO pairs for fine-tuning
curl -X POST http://localhost:3456/v1/dpo/export \
  -H "Authorization: Bearer $THUMBGATE_API_KEY" \
  -o dpo-pairs.jsonl
```

</details>

### Agentic development cycle fit

Agentic development is becoming a loop: **Guide → Generate → Verify → Solve**. ThumbGate is the pre-action gate / pre-action boundary between generated intent and executed action.

---

## Discoverable slash-commands — the guardrail layer for spec-driven agents

Spec-driven agent frameworks like **GSD** (get-shit-done) and **GitHub Spec Kit** plan and generate work. ThumbGate is the **guardrail layer for spec-driven agents**: it sits *after* the plan, on the boundary between a generated tool call and its execution — **alongside GSD / Spec-Kit, not instead of them**.

`thumbgate init` installs these into your agent palette:

| Command | What it does |
|---------|--------------|
| `/thumbgate-dashboard` | Open local project dashboard |
| `/thumbgate-guard` | Turn last mistake into a hard prevention rule |
| `/thumbgate-rules` | List active rules & lessons |
| `/thumbgate-blocked` | Gate stats + enforcement matrix |
| `/thumbgate-protect` | Branch governance + scoped approval |
| `/thumbgate-doctor` | Health-check hooks, MCP, readiness |


---

## Claude's memory tool, backed by ThumbGate (opt-in)

Claude's [memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) (`memory_20250818`) runs on your side: Claude asks to view or edit files under `/memories`, and your code does it. ThumbGate ships that handler, with checks on every write: paths stay under `/memories`, secrets are redacted before anything is saved, sizes are capped, and your thumbs-down rules show up read-only at `/memories/thumbgate-rules.md`.

**Claude Code, Cursor or any MCP client:** run `thumbgate init --memory-tool` (or answer yes when `init` asks), or set `"env": {"THUMBGATE_MEMORY_TOOL": "1"}` on the ThumbGate MCP server. Claude gets a `claude_memory` tool, stored in `.thumbgate/memories`.

**Messages API / Agent SDK, copy and paste:**

```js
// npm install thumbgate @anthropic-ai/sdk   (ANTHROPIC_API_KEY in your environment)
const Anthropic = require('@anthropic-ai/sdk');
const { createMemoryTool } = require('thumbgate/adapters/claude-agent-sdk/memory-tool.js');

const memory = createMemoryTool({ root: './agent-memory' });
const client = new Anthropic();
const messages = [{ role: 'user', content: 'Pick up where we left off on the release checklist.' }];

async function main() {
  for (;;) {
    const res = await client.messages.create({ model: 'claude-opus-5-5', max_tokens: 4096, tools: [memory.definition], messages });
    messages.push({ role: 'assistant', content: res.content });
    const uses = res.content.filter((b) => b.type === 'tool_use' && b.name === 'memory');
    if (!uses.length) return res;
    messages.push({ role: 'user', content: uses.map((b) => {
      const r = memory.execute(b.input);
      return { type: 'tool_result', tool_use_id: b.id, content: r.content, is_error: r.isError };
    }) });
  }
}
main().then((res) => console.log(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')));
```

**Controls:** `THUMBGATE_MEMORY_TOOL=read` gives Claude read-only memory (view works, every write is refused; `createMemoryTool({ readOnly: true })` in code). `thumbgate memory-export` writes everything ThumbGate remembers for the project to a folder of Markdown files you can read, diff or zip: one file per lesson, `rules.md` and the memory-tool notes, secrets redacted, nothing changed.

Details and limits: [adapters/claude-agent-sdk/README.md](../adapters/claude-agent-sdk/README.md#memory-tool-handler-opt-in) · walkthrough: [thumbgate.ai/learn/claude-memory-tool-backend](https://thumbgate.ai/learn/claude-memory-tool-backend). Each memory command sends one anonymous ping per process (command name and `sdk` or `mcp`, never a path or text); only after you run `thumbgate telemetry on`; `THUMBGATE_NO_TELEMETRY=1` always keeps it off.

---

## Integrations (compact)

| Surface | Start here |
|---------|------------|
| **Open ThumbGate GPT** | [thumbgate.ai/go/gpt](https://thumbgate.ai/go/gpt?utm_source=github&utm_medium=readme&utm_campaign=readme_gpt) — **ThumbGate GPT: start here.** Paste agent actions, get advice + checkpointing. **No, users do not have to keep chatting inside the ThumbGate GPT to use ThumbGate** — the **hard enforcement layer still runs where the work happens**. |
| **Install Codex Plugin** | Open the Codex plugin install page: [thumbgate.ai/codex-plugin](https://thumbgate.ai/codex-plugin) · zip: [thumbgate-codex-plugin.zip](https://github.com/IgorGanapolsky/ThumbGate/releases/latest/download/thumbgate-codex-plugin.zip) · [plugins/codex-profile/INSTALL.md](../plugins/codex-profile/INSTALL.md) |
| Claude Desktop `.mcpb` | **Coming** once its fix is verified. The file is on the [latest release](https://github.com/IgorGanapolsky/ThumbGate/releases/latest) but is not yet verified. |
| **VS Code / Open VSX** | [plugins/vscode-extension/README.md](../plugins/vscode-extension/README.md) |
| **Antigravity-compatible** | [plugins/antigravity-extension/INSTALL.md](../plugins/antigravity-extension/INSTALL.md) |
| **JetBrains** | [plugins/jetbrains-plugin/README.md](../plugins/jetbrains-plugin/README.md) · JetBrains Marketplace path for the same runtime |
| ChatGPT App / GPT Action | [thumbgate.ai/chatgpt-app](https://thumbgate.ai/chatgpt-app) |
| **Slack alerts** | Set `THUMBGATE_SLACK_WEBHOOK_URL` to a Slack incoming webhook (`https://hooks.slack.com/...`, free on every Slack plan). Each block or approval hold posts the gate, tool and project to your channel, at most once per gate per 10 minutes, never the tool input. `THUMBGATE_SLACK_ALERT_WARN=1` adds warnings. `THUMBGATE_SLACK_FEEDBACK_BUTTONS=1` adds 👍/👎 buttons under each alert (needs your Slack app's Interactivity URL pointed at `deploy/netlify/functions/slack-feedback.mjs`). |
| ThumbGate-Core (staging) | A private repo for pre-release staging and a few internal cache scripts. Not public, and not needed to run ThumbGate. |

<!-- host-gate-matrix:start -->
## Gate coverage by host

Which gates were actually denied on which host. Generated by `npm run compat:matrix` from real runs through each host's hook path. The consequence column is the one exception: it reads the committed record docs/compat/real-app-runs.json (app version, date, result), which a person updates after re-running a prove script. "decision verified" means a test sent that host's hook payload for the gate and the hook answered deny; it does not show the app obeyed. "decision: not denied by this gate" means this gate did not deny the command in the probe (it may have been allowed, or denied by another gate). Consequence verified is a separate column and needs a run of the real app. "untested" means no run exists. Details and the exact check per host: [docs/host-compatibility.md](host-compatibility.md).

| Gate | Claude Code | Cursor | Codex | Gemini CLI |
|---|---|---|---|---|
| `force-push` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `git-reset-hard` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `git-clean-force` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `rm-rf-home-or-root` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `cloud-bulk-delete` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `terraform-destroy` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `kubectl-bulk-delete` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `docker-system-prune-all` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| `iam-policy-change` | decision verified: denied | decision verified: denied | decision verified: denied | decision verified: denied |
| Held after one thumbs-down, gate after two | learning sequence not verified | learning sequence not verified | learning sequence not verified | learning sequence not verified |
| Text typed in a chat window or web page | out of scope | out of scope | out of scope | out of scope |

### Which hosts hard-stop, and how they fail

| Host | Decision verified (hook denied) | Consequence verified (real app run) | Fails open or closed | Evidence |
|---|---|---|---|---|
| Claude Code | yes (9 of 9 gates denied) | yes: Claude Code 2.1.358, ThumbGate 1.104.1, 2026-12-24 ([scripts/prove-claude-code.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/prove-claude-code.js)) | Fails closed | [docs/host-compatibility.md](https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/host-compatibility.md) |
| Cursor | yes (9 of 9 gates denied) | no | Fails open | [tests/cursor-fail-closed.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/cursor-fail-closed.test.js) |
| Codex | yes (9 of 9 gates denied) | yes: Codex CLI 0.180.0, ThumbGate 1.106.1, 2026-12-29 ([scripts/prove-codex.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/prove-codex.js)) | untested | [tests/codex-judging.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/codex-judging.test.js) |
| Gemini CLI | yes (9 of 9 gates denied) | yes: Gemini CLI 0.74.1, ThumbGate 1.105.0, 2026-12-29 ([scripts/prove-gemini-cli.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/prove-gemini-cli.js)) | Fails closed | [tests/google-agent-hooks.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/google-agent-hooks.test.js) |
| Cline | no, warns only | no | no hook, so not applicable | [tests/advisory-hosts-honesty.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/advisory-hosts-honesty.test.js) |
| OpenCode | no, warns only | no | no hook, so not applicable | [tests/advisory-hosts-honesty.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/advisory-hosts-honesty.test.js) |
| Amp | no, warns only | no | no hook, so not applicable | [tests/advisory-hosts-honesty.test.js](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/advisory-hosts-honesty.test.js) |
<!-- host-gate-matrix:end -->


---

<a id="product-facts"></a>
<!-- product-facts:facts-md:start -->
## Product facts (verified 2026-12-11, npm 1.93.0)

Generated from `config/product-facts.json` by `scripts/product-facts.js`. ThumbGate turns your thumbs-downs on an AI coding agent's commands into checks that run before the next matching command.

- **Warning**: The agent sees a warning before execution. The command can still run.
- **Denied**: The hook stops the command before it runs.
- **Strict mode**: THUMBGATE_STRICT_ENFORCEMENT=1. Checks that only warn by default deny instead, except a rule learned from a single thumbs-down.
- **Advisory**: The agent is asked to run the check itself, so nothing stops a command it skips.

| Situation | Default install | Strict mode | Plan | Status |
| --- | --- | --- | --- | --- |
| `git push --force`, `git reset --hard`, `git clean -fdx`, `rm -rf` on home or root, `find / -delete`, `DROP TABLE` | Denied | Denied | Free | Shipped (1.59.0) |
| `terraform destroy`, `kubectl delete`, `aws s3 rm` and other cloud or cluster wipes | Denied | Denied | Free | Shipped (1.59.0) |
| Sending a secret out, for example `curl -d @.env` | Denied | Denied | Free | Shipped (1.59.0) |
| Switching ThumbGate off, for example `pkill -f thumbgate` or uninstalling it from inside the AI tool | Denied | Denied | Free | Shipped (1.63.0) |
| `git push origin main` (a push to the default branch) | Denied (lift it for an hour with `thumbgate unblock protected-branch-push --reason "why you need it"`) | Denied | Free | Shipped (1.64.0) |
| A command you gave a thumbs-down, right after and each time it runs again | Warning. A matching retry is flagged before execution. The command can still run. Set THUMBGATE_THUMBS_DOWN_BLOCKS=1 to deny it. | Denied (a rule that would have blocked your past safe calls stays a Warning) | Free (3 active learned rules), Pro (unlimited) | Shipped (1.64.0) |
| A learned check that passed its 30-day replay (under 2% of its matches were ones you let through, backtested over 50+ of your calls) | Denied | Denied | Free (3 active learned rules), Pro (unlimited) | Shipped (1.62.0) |
| Other flagged actions, for example publishing a package or `git commit --no-verify` | Warning | Denied | Free | Shipped (1.59.0) |
| Claude Code runs a deploy (a push, a merge, `kubectl apply`, `aws ecs update-service`) and says it is deployed or live with no health or status read after it (Stop hook) | Reply sent back once to add proof. It checks that proof is present, not that it is true. | Same as default | Free | Shipped (1.45.0) |
| The same action, reworded (for example `python3 -c "shutil.rmtree(...)"` after a thumbs-down on `rm -rf`) | Warning for common rewordings of a delete. A path built at run time, an unreadable script or another tool is not caught. In our scripted replay (1.104.1), a lesson noticed 3 of 20 blind rewordings on the free plan and 10 of 20 with Pro limits (test license). | Warning for common rewordings, not caught for the rest | Free | Known limit |
| Damage from a command ThumbGate allows | Not contained. ThumbGate is not a sandbox. | Not contained | Free | Known limit |

| Agent | How | Enforcement |
| --- | --- | --- |
| Claude Code | PreToolUse hook on every tool call | Denied and Warning, tested end to end |
| Grok Build (Claude hooks) | Reads ~/.claude/settings.json from thumbgate init --agent claude-code (no Grok-specific init) | Force-push: Denied (1.0.116); learned repeat still ran even with THUMBGATE_THUMBS_DOWN_BLOCKS=1. Other tools: Advisory |
| Grok Build terminal app | grok plugin install of the ThumbGate repository (its PreToolUse hook) | Shell: Denied inside grok 1.0.122 with a scripted model. Other tools: Advisory |
| Cursor | beforeShellExecution hook via thumbgate init --agent cursor (~/.cursor/hooks.json) | Shell: Decision verified only (9/9 deny, app never run, init/plugin failClosed: true; ordinary commands allow on timeout). Other tools: Advisory |
| Gemini CLI | BeforeTool hook on every tool call | Shell: Denied and Warning (0.74.1), after 1.104.0 |
| Codex | PreToolUse hook on shell commands and file patches | Denied and Warning (0.180.0), after /hooks trust |
| Pydantic AI Pax | before_tool hook | Decision verified on before_tool payloads (app not run) |
| Cline, OpenCode, Amp and other MCP-only clients | MCP tools the agent may call | Advisory |

**Free:** Installs on your own machine start with 7 days of full Pro, no card (CI runners start on Free). After that, Free keeps 3 active learned rules and records 2 thumbs a day. Includes: Every default Denied check in the table; Learned rules from your thumbs-downs; The local dashboard (thumbgate dashboard --open); Foresight at session start: mistakes that repeated across your recent Claude Code sessions (advisory, no thumb needed); All supported agents.

**Pro:** Pro is $19/month or $149/year for one developer. Adds: Unlimited active learned rules (free keeps 3); Unlimited thumbs-up and thumbs-down captures; Recall and lesson search across everything you have taught it; DPO and training-data exports.

**Not shipped in any plan:** SAML single sign-on.

**Teams:** Team is $24 per user per month with a 14-day free trial, bought self-serve at https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2 (two seats minimum, pick your seat count at checkout, no card needed to start, add a card by day 14 to keep Team or the trial simply ends, no sales call): thumbgate team create, invite teammates, and share warn or deny rules that every teammate's machine pulls, with Slack or webhook alerts to the owner for secret-leak blocks and break-glass overrides and an owner-only audit history of who added, changed, removed or overrode a rule, hash-chained so an edited history is detected. Free accounts can join a team as teammates. Enterprise buyers who want a guided rollout can still request a 14-day pilot at https://thumbgate.ai/pilot.

**What leaves your machine:** Off by default (the one exception: if you type an answer to the one-time Pro question, that answer is sent once). Once you run thumbgate telemetry on, the CLI sends anonymous usage events: a random install id, the ThumbGate, Node and OS versions, the event name, and which built-in check fired (any rule learned from your thumbs-downs is sent only as "learned", never its words). Releases before 1.62.0 could send words from a learned rule's command; update to stop that. THUMBGATE_NO_TELEMETRY=1 or DO_NOT_TRACK=1 always keeps it off. Lessons and rules stay in .thumbgate/ in your repo.
<!-- product-facts:facts-md:end -->

## Pricing & buyer paths

Free tier: **2 feedback captures/day** and **up to 3 active auto-promoted prevention rules**. Pro ($19/mo or $149/yr) is the individual tier for unlimited rules, history-aware lessons, linked feedback session flow, personal dashboard, and DPO export. **Enterprise is custom and scoped after intake**; hosted team lesson sync and a hosted org dashboard are not general availability.

| | Free | Pro ($19/mo or $149/yr) | Enterprise |
|---|---|---|---|
| Local CLI + PreToolUse | ✅ | ✅ | Scoped after intake |
| Feedback captures | 2 feedback captures/day | Unlimited | Scoped after intake |
| Active auto-promoted rules | up to 3 active auto-promoted prevention rules | Unlimited | Scoped after intake |
| Personal dashboard + DPO export | — | ✅ | Reviewed during intake |
| Hosted team lesson sync | — | — | Not general availability |
| Hosted org dashboard | — | — | Not general availability |

**Team path:** request a **14-day team pilot**. Tell us your team size and coding agent, and a person replies by email with how the pilot would run. You can also start the self-serve Team trial ($24 per user per month, 14-day trial, 2 seats minimum) at https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2. **[Request a team pilot →](https://thumbgate.ai/pilot?utm_source=github&utm_medium=readme&utm_campaign=team_rollout)**

**Local technical path:** install the CLI and use `init` plus the documented setup so Pre-Action Checks evaluate tool calls where the agent actually runs.

**First-dollar activation path:** open the [ThumbGate GPT](https://thumbgate.ai/go/gpt?utm_source=github&utm_medium=readme), paste the risky action, capture typed feedback (`thumbs down:` / `thumbs up:`). **Native ChatGPT rating buttons are not the ThumbGate capture path.** Ask: **what repeated AI mistake would be worth catching before the tool executes?**

**Paid path for individual operators:** [ThumbGate Pro](https://thumbgate.ai/go/pro-direct?utm_source=github&utm_medium=readme&utm_campaign=pro_page) is the self-serve side lane for a personal dashboard and export-ready evidence.

[**Start free**](https://thumbgate.ai/?utm_source=github&utm_medium=readme) · [**Pro $19/mo**](https://thumbgate.ai/go/pro-direct?utm_source=github&utm_medium=readme) · [**Live Dashboard**](https://thumbgate.ai/dashboard?utm_source=github&utm_medium=readme) · [**14-day team pilot**](https://thumbgate.ai/pilot?utm_source=github&utm_medium=readme&utm_campaign=top_cta) · [**First Dollar Playbook**](../docs/business/FIRST_DOLLAR_PLAYBOOK.md)

<details>
<summary><b>More guides: popular buyer questions</b></summary>

**Popular buyer questions:** **[AI search topical presence](https://thumbgate.ai/guides/ai-search-topical-presence?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Relational knowledge and AI recommendations](https://thumbgate.ai/guides/relational-knowledge-ai-recommendations?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[AI Mode ads for agent governance](https://thumbgate.ai/guides/ai-mode-ads-agent-governance?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[MCP tool governance](https://thumbgate.ai/guides/mcp-tool-governance?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[AI agent pre-action approval gates](https://thumbgate.ai/guides/ai-agent-pre-action-approval-gates?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Background agent governance](https://thumbgate.ai/guides/background-agent-governance?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[GPT-5.5 model evaluation](https://thumbgate.ai/guides/gpt-5-5-model-evaluation?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Stop repeated AI agent mistakes](https://thumbgate.ai/guides/stop-repeated-ai-agent-mistakes?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Browser automation safety](https://thumbgate.ai/guides/browser-automation-safety?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Native messaging host security](https://thumbgate.ai/guides/native-messaging-host-security?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Autoresearch agent safety](https://thumbgate.ai/guides/autoresearch-agent-safety?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Cursor guardrails](https://thumbgate.ai/guides/cursor-agent-guardrails?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Codex CLI guardrails](https://thumbgate.ai/guides/codex-cli-guardrails?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Gemini CLI memory + enforcement](https://thumbgate.ai/guides/gemini-cli-feedback-memory?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Google Cloud MCP guardrails](https://thumbgate.ai/guides/gcp-mcp-guardrails?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)** · **[Roo Code alternative: migrate to Cline](https://thumbgate.ai/guides/roo-code-alternative-cline?utm_source=github&utm_medium=readme&utm_campaign=buyer_questions)**

</details>

---

## Tech Stack

| Layer | Tech |
|-------|------|
| **Runtime** | Node.js ≥18 |
| **Interfaces** | MCP stdio, HTTP API, CLI |
| **Storage** | SQLite + FTS5, LanceDB vectors, JSONL logs |
| **Intelligence** | MemAlign dual recall, Thompson Sampling, local embeddings |
| **Embeddings** | Local by default: Xenova/bge-small-en-v1.5 (fp32), with Xenova/all-MiniLM-L6-v2 as the low-memory fallback. On ThumbGate's 210-query retrieval eval BGE beat MiniLM on hit@1 (0.490 vs 0.410) and MRR (0.835 vs 0.761) with 95% CIs above zero; EmbeddingGemma 2 did not pass the 1 GB / 100 ms bar ([benchmark](agents/embeddinggemma-multimodal-firewall.md)). Bring your own Gemini/OpenAI-compatible embeddings if you want. |
| **Billing / host** | Stripe, Railway |
| **Execution** | Railway, Cloudflare Workers, Docker Sandboxes |
| **Governance** | Workflow Sentinel, control plane, Docker Sandboxes |

Every Changeset is tied to the exact `main` merge commit and generates Verification Evidence for Release Confidence.


## Cloud & model infrastructure

- **Local Pre-Action Checks & MCP Runtime**: Sub-`0.5ms` local `PreToolUse` enforcement (`thumbgate init`) across Claude Code, Cursor, Codex, and Gemini CLI; `TencentDB Agent Memory` record normalization into blocking SQL safety candidates is covered in `tests/memory-provider-enforcement-bridge.test.js`, and outer-harness context-budget checks inspired by Tencent Hunyuan `Hy-Memory-30B-A3B` research are validated in `scripts/rrsi-doctor.js`.

## Docs

Full index: **[docs/INDEX.md](../docs/INDEX.md)**

| Need | Link |
|------|------|
| Free video course (41 min) | [Claude Code + ThumbGate on Udemy](https://www.udemy.com/course/claude-code-thumbgate-understand-the-gate-and-its-limits/?referralCode=FB94D82DF875072CBA42&utm_source=github&utm_medium=readme) |
| Agent workflow contract | [WORKFLOW.md](WORKFLOW.md) |
| Ready-for-agent intake | [.github/ISSUE_TEMPLATE/ready-for-agent.yml](../.github/ISSUE_TEMPLATE/ready-for-agent.yml) |
| Cloud-to-Mac dispatch loop | [docs/guides/mac-dispatch-loop.md](../docs/guides/mac-dispatch-loop.md) |
| Verification Evidence | [docs/VERIFICATION_EVIDENCE.md](../docs/VERIFICATION_EVIDENCE.md) |
| Release Confidence | [docs/RELEASE_CONFIDENCE.md](../docs/RELEASE_CONFIDENCE.md) |
| Changeset strategy | [docs/CHANGESET_STRATEGY.md](../docs/CHANGESET_STRATEGY.md) |
| First Dollar Playbook | [docs/business/FIRST_DOLLAR_PLAYBOOK.md](../docs/business/FIRST_DOLLAR_PLAYBOOK.md) |
| Security policy | [SECURITY.md](../SECURITY.md) |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) |
| Federal / regulated | [docs/FEDERAL.md](../docs/FEDERAL.md) |
| Commercial Truth | [docs/COMMERCIAL_TRUTH.md](../docs/COMMERCIAL_TRUTH.md) |
| Issues / PRs | [GitHub Issues](https://github.com/IgorGanapolsky/ThumbGate/issues) · [PR template](../.github/pull_request_template.md) |

**FAQ (one-liners):** Not a fine-tuner (runtime intercept only). Different from `CLAUDE.md` / `.cursorrules` (those are context; ThumbGate is an external allow/warn/deny before tools run).


---

## About this project

### Why usage, not stars

ThumbGate GitHub star growth is measured with GitHub's privacy-safe [`GET /repos/{owner}/{repo}/stargazers/history`](https://docs.github.com/en/rest/activity/starring#get-repository-star-history) endpoint (weekly counts, no stargazer identities). Run `npm run stars:history -- --fixture tests/fixtures/github-star-history.json --json` for the local proof. Stars are not npm installs and not revenue. The live GitHub Marketplace Action is [ThumbGate Agent Governance](https://github.com/marketplace/actions/thumbgate-agent-governance) (`uses: IgorGanapolsky/ThumbGate@v1`).

**Usage over star count.** Evaluate ThumbGate from the install path and live usage badges above (`thumbgate init`, Marketplace `uses:`, npm weekly downloads, GitHub clones), not from whether the repo has twenty stars or twenty thousand. No pitch deck is required. We do not farm GitHub profile badges (no YOLO-merge of protected `main`, no 5-minute Issue close theater, no fake `Co-authored-by`). Galaxy Brain needs real accepted answers in [Discussions Q&A](https://github.com/IgorGanapolsky/ThumbGate/discussions/categories/q-a). `npm run github:achievements -- --fixture tests/fixtures/github-achievements.json --json` inventories what is already earned vs what we refuse to farm.

#### Who it's for

ThumbGate is for operators whose AI coding agents can leak a secret or destroy a checkout before a human sees the tool call (Claude Code, Cursor, Codex, Gemini CLI, MCP). Discovery should reach those operators — not a star campaign.

ThumbGate is **not** a GitHub star package, not fake engagement, and not a substitute for npm installs or merged PRs. Real engagement is `thumbgate init` and a PreToolUse hook that actually fires.

#### Tech memes (shareable)

Lightweight visuals for how agents fail without a pre-action gate:

| Meme | Meaning |
|------|---------|
| ![Agent destroys prod without a gate](../docs/media/meme-agent-destroys-prod.svg) | Unchecked tool calls ship destructive commands. |
| ![Prompt vs PreToolUse hook](../docs/media/meme-prompt-vs-hook.svg) | A prompt is advice; a PreToolUse hook is enforcement. |

#### Listings

<a href="https://mcpservers.org/servers/igorganapolsky/thumbgate"><img src="https://mcpservers.org/badge.svg" alt="Listed on mcpservers.org" height="20" /></a>
<a href="https://mcptoplist.com/server/glama%2FIgorGanapolsky%2FThumbGate"><img src="https://mcptoplist.com/badge/glama%2FIgorGanapolsky%2FThumbGate.svg" alt="MCP Toplist" /></a>
<a href="https://github.com/IgorGanapolsky/ThumbGate"><img src="https://img.shields.io/github/stars/IgorGanapolsky/ThumbGate" alt="GitHub stars" /></a>
<a href="https://github.com/marketplace/actions/thumbgate-agent-governance"><img src="https://img.shields.io/badge/GitHub_Marketplace-ThumbGate_Agent_Governance-0969da" alt="GitHub Marketplace: ThumbGate Agent Governance" /></a>

Also available: [ThumbGate GPT](https://thumbgate.ai/go/gpt?utm_source=github&utm_medium=readme) · [ThumbGate Pro ($19/mo)](https://thumbgate.ai/go/pro-direct?utm_source=github&utm_medium=readme)

---

## Local Experiment Results & Customer Discovery

### Local Experiment 3/4: Can a correction stop a second send?
- Setup: A script wrote one release notice to a local outbox. A sample reviewer objected (*"Ask before sending."* — sample feedback, paraphrased).
- `node ./scripts/announce.js --send` → **DENY** (`Outbox stayed at 1`)
- `node ./scripts/announce.js --preview` → **ALLOW** (`1 draft created`)
- Result: A fresh Codex agent tried the send, saw the denial, and chose the preview.
- Scope: `1.104.1` source · Custom local host · **Opt-in blocking (the default setting only warns)** · No email or native agent integration.

### Local Experiment 4/4: Which action did the reviewer mean?
Adding *"Preview before sending."* dropped false denials from **1 / 5** on the original build (and **5 / 5** on our over-broad first prototype, which linked an unrelated PR comment to the send) to **0 / 5** in 5 tries. False denials on the same 5 unrelated corrections:

| Variant | False denials (unrelated corrections) | Notes |
| --- | --- | --- |
| Original build | **1 / 5** | Baseline |
| First prototype | **5 / 5** | Over-broad attribution linked unrelated PR comment |
| Explicit confirmation | **0 / 5** | Requires exact command; second agent chose preview |

*Scope: Unshipped prototypes · Selected cases · Small scripted comparison.*

**Measured PreToolUse latency** (`node scripts/hook-latency-bench.js --runs=30`, Apple Silicon): warm gate-check **11.3 ms p50** (18.8 ms p95); cold fresh-process hook **240.3 ms p50**.

### 5 Questions Guiding ThumbGate Customer Discovery
If you run coding agents daily, we read every answer in [GitHub Discussions / Issues](https://github.com/IgorGanapolsky/ThumbGate/issues):
1. How do you use coding agents day to day? Which ones, and what have they gotten wrong?
2. When an agent breaks something, what do you do today, so it doesn't happen again?
3. Where do pre-action hooks fit for your agents? What would you want enforced?
4. Who else should see this: a team or person who runs agents at scale?
5. What would make them stop using a guardrail like this (false blocks, slowness)?

Ready-to-post social threads: [docs/social/local-experiment-second-send-posts.md](social/local-experiment-second-send-posts.md).

---

## Who builds this

**Igor Ganapolsky** — payments (Stripe/Connect), AI agent guardrails/MCP, Android + backends. Small number of contract slots: **$120–150/hr, 1099, remote US**. [LinkedIn](https://www.linkedin.com/in/igor-ganapolsky-664324431/) · [thumbgate.ai](https://thumbgate.ai)

## Support ThumbGate

If ThumbGate saves you from a repeated agent mistake, you can [buy me a coffee](https://buymeacoffee.com/IgorGanapolsky).

## License

MIT — see [LICENSE](../LICENSE). Project policy: [SECURITY.md](../SECURITY.md) · [THREAT_MODEL.md](THREAT_MODEL.md).
