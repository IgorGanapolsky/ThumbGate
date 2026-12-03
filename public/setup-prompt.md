# You are setting up ThumbGate in this project

Paste this page into your coding agent (Claude Code, Cursor, Codex, Gemini CLI, Amp, OpenCode) and it will install
and check ThumbGate for you. Source: https://thumbgate.ai/setup-prompt.md

ThumbGate is a pre-action firewall for AI coding agents. When the person gives a thumbs-down on something the agent
did, ThumbGate stores the lesson and checks every later tool call (shell commands, file edits) against it before the
call runs. Known-bad calls are blocked or warned on. It runs locally, needs no API key, and is MIT-licensed on npm as
`thumbgate`.

Work through the steps in order. Stop where a step says to.

## Step 1: Install

Run in the project root:

```bash
npx thumbgate init
```

It detects the agent and wires its pre-tool hook. If it cannot tell which agent this is, run it again with
`--agent claude-code` (or `cursor`, `codex`, `gemini`, `amp`, `opencode`).

## Step 2: Check the wiring

```bash
npx thumbgate doctor
```

Fix anything it reports as broken before going on. Do not edit hook files by hand; re-run `init` instead.

## Step 3: Prove a block works

Capture one lesson, then show the person what is now guarded:

```bash
npx thumbgate capture --feedback=down --context "Ran a database reset without asking" \
  --what-to-change "Ask before running db:reset"
npx thumbgate lessons
```

Tell the person, in one or two sentences, what ThumbGate will now check and how they add more lessons
(a thumbs-down in the chat, or `capture`).

## Step 4: Show the person where things are

- `npx thumbgate dashboard --open`: local dashboard of lessons, checks and blocks.
- `npx thumbgate blocks`: every block and what happened next.
- `npx thumbgate log search <words>`: search the raw thumbs, lessons and gate decisions.
- `npx thumbgate wiki`: one page per lesson, exported as a skill the agent loads.

## Rules for you, the agent

- When ThumbGate blocks a call, read the reason and pick a different action. Do not route around the block.
- If a block is wrong, `npx thumbgate unblock <gate-id> --reason "<why>" --ttl 1h` gives a time-boxed, logged
  override. It refuses catastrophic and secret gates on purpose.
- Never commit `.thumbgate/` (local runtime state) or any secret.
- Building your own agent instead? See the Claude Agent SDK and Mastra adapters in the package's `adapters/` folder.

Docs: https://thumbgate.ai/llm-context.md
