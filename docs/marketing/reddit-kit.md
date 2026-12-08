# Reddit post kit: two value-first posts (not posted)

Status: drafts only. Nothing is posted. Do not post until the rules check below is done by whoever posts.

## Rules check (must be done before posting)

Rules could not be read from this environment (Reddit is blocked for the tools that prepared this kit), so the "what the rules allow" column is **UNVERIFIED**. Open each rules page, confirm, and edit the row.

| Subreddit | Rules page | What the rules allow |
|-----------|------------|----------------------|
| r/ClaudeAI | https://www.reddit.com/r/ClaudeAI/about/rules | UNVERIFIED. Check for a project or self-promotion flair or thread, and any limit on links to your own project. |
| r/ClaudeCode | https://www.reddit.com/r/ClaudeCode/about/rules | UNVERIFIED. Check the same two points. If it has no self-promotion allowance, post only as a comment where someone asks for this exact problem. |

Posting rules that apply in either case: disclose that it is your project in the first line, lead with the problem and the example, no sales pitch in the title, answer comments, and do not post both on the same day.

## Draft 1: r/ClaudeAI

**Title:** I made my coding agent refuse a command after I thumbs-down it once (open source, feedback welcome)

**Body:**

Disclosure: I built this, it is called ThumbGate.

The problem: an agent runs a command I did not want, I tell it, and a few sessions later it does it again.

What I tried: a pre-action hook. After a thumbs-down, the same command is refused before it runs. Example from the README, run from the published package on 27 Nov 2026 (the `echo` lines send the hook what Claude Code sends it, so nothing is deployed):

```console
$ echo '{"prompt":"thumbs down: that deployed to the wrong environment","session_id":"demo"}' | npx thumbgate hook-auto-capture
ThumbGate hold: thumbs-down received. `npm run deploy:staging …` is refused until the person says "go ahead". …

$ echo '{"tool_name":"Bash","tool_input":{"command":"npm run deploy:staging"},"session_id":"demo"}' | npx thumbgate gate-check
{"hookSpecificOutput":{…"permissionDecision":"deny","permissionDecisionReason":"[GATE:thumbs-down-hold] …"}}
```

Try it with `npx thumbgate init`. Repo and docs: https://github.com/IgorGanapolsky/ThumbGate

What I would like to know: does a hold on the exact command match how you would want this to work, or should it generalize to similar commands?

## Draft 2: r/ClaudeCode

**Title:** Thumbs-down a command once, get it blocked next time: a PreToolUse hook walkthrough

**Body:**

Disclosure: this is my project (ThumbGate).

This is a walkthrough of one PreToolUse hook flow, not a launch post. Steps: install the hook, run a command that is allowed, give a thumbs-down, run the same command again and see the denial, then run the doctor check.

```console
$ npx thumbgate init --agent claude-code
  Claude Code: wired PreToolUse hook
$ npx thumbgate doctor
Overall: READY
```

The full transcript with the real output is in the README under "Your first gate, start to finish (Claude Code)": https://github.com/IgorGanapolsky/ThumbGate

Questions I have for people who write hooks: how do you handle a block that was wrong, and what is your override flow?

## Claims check

Every concrete claim in the drafts and its source:

| Claim | Source |
|-------|--------|
| Thumbs-down creates a hold, the same command is refused | `README.md`, "Your first gate, start to finish", steps 3 and 4 |
| Output lines and flags shown in the examples | `README.md`, same section (copied, `…` marks cuts) |
| Run from the published package on 27 Nov 2026 | `README.md`, same section, first paragraph |
| `init --agent claude-code` wires a PreToolUse hook | `README.md`, step 1 |
| `doctor` reports `Overall: READY` | `README.md`, step 5 |

The drafts state no install counts, revenue, user numbers or performance figures.
