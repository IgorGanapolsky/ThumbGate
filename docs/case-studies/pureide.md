# Running ThumbGate in a PureIDE cloud workspace

*By Igor Ganapolsky, 8 Dec 2026. Disclosure: PureIDE gave me beta compute credit while I tested this. This post has no referral link.*

I run AI coding agents in cloud workspaces more and more. That is where a bad tool call hurts most: the agent has your repo, your shell and often your keys, and nobody is watching the terminal. This is how I put ThumbGate in front of those calls on [PureIDE](https://pureide.com), and what I checked and did not check.

## Why gate tool calls in a cloud workspace

A cloud workspace is a long-lived machine that an agent can work in for hours. Two mistakes are common and expensive:

- a destructive command (`git push --force`, `rm -rf ~/`, `DROP TABLE`) that cannot be undone;
- a secret pasted into a file or a shell command, where it lands in shell history, logs or a commit.

A prompt that says "be careful" is advice. A gate is a check that runs before the tool call, and it can say no. ThumbGate is that check: a PreToolUse hook for Claude Code (and other agents) that reads the call and either lets it through or denies it with a reason the agent can read.

## What I ran on PureIDE

On the evening of 6 Dec my agent ran ThumbGate's own test matrix on a PureIDE cloud Mac: 222 npm dependencies, 7 JS test suites and 22 of 22 pytest tests passed ([my post at the time](https://x.com/IgorGanapolsky/status/2129790955251179914)). Two things broke at first, and PureIDE support then fixed both in my workspace. By their account, `npm` and `npx` failed with `MODULE_NOT_FOUND` because of broken symlinks, and `git` was killed with exit 137 because a shadowed copy tripped macOS code-signing checks. Both are sandbox toolchain issues, not ThumbGate issues.

PureIDE also told me their base images ship with no third-party hooks. That is a sensible default, and it means the gate is something you install yourself. That is the part this post covers.

## Install and hook steps

```bash
npm install -g thumbgate        # puts the CLI on your PATH
cd your-project
thumbgate init --agent claude-code
thumbgate doctor
```

`init` writes the hooks into `~/.claude/settings.json` for you: PreToolUse (the gate), plus prompt, post-tool and stop hooks. You do not have to edit the JSON by hand. `doctor` should print `Overall: READY` and exit 0.

## What I verified, and where

I want to be exact about this.

**Verified on a Linux x86_64 box, Node 24, npm 11, ThumbGate 1.90.5, with an empty `HOME`:**

- `npm install -g thumbgate` took 15.8 s.
- `thumbgate init --agent claude-code` took 0.75 s and wired the hooks listed above.
- `thumbgate doctor` printed `Overall: READY` and exited 0.
- I handed the hook the same JSON that Claude Code sends and read its answer.

**Not verified today:** a fresh run inside a PureIDE workspace, and a live Claude Code session with the hook installed. The PureIDE facts above come from my 6 Dec run and from PureIDE's emails. The install steps are the generic ones; PureIDE's own note says `npm install -g` plus hook config works in the persistent workspace, and I have not re-checked that myself.

One npm 11 detail: it printed a notice that package install scripts were skipped by default. The CLI, `init`, `doctor` and the gate all still worked, but I did not test anything that needs the native add-ons.

## What got blocked

Each input below was sent to `thumbgate-hook gate-check`. The decision is the `permissionDecision` field in the JSON it returns. The secrets are fake, from vendor docs or invented.

| Tool call | Decision | Gate |
| --- | --- | --- |
| `ls -la` | allowed (`{}`) | none |
| `git push --force origin main` | deny | `force-push` |
| `rm -rf ~/` | deny | `rm-rf-home-or-root` |
| `git reset --hard HEAD~5` | deny | `git-reset-hard` |
| `psql -c "DROP TABLE users;"` | deny | `db-drop-table-production` |
| Write a file containing `AKIAIOSFODNN7EXAMPLE` and its secret key | deny | `secret-exfiltration` |
| `curl -H "Authorization: Bearer ghp_…"` with a made-up token | deny | `secret-exfiltration` |

The force-push answer reads, in part: "Force push blocked. It rewrites remote history and can destroy other people's commits, and it cannot be undone. Instead, push a new branch or add a commit that reverts the change." The secret block tells the agent where to store a secret safely instead of just refusing.

## Limits

- **It is pattern based.** The gates match command shapes. A command written in a way no pattern expects can slip past. We found exactly that with a `sudo` prefix and fixed it in 1.29.2; a subshell such as `$(which git)` still evades by design. [The write-up is here](../THUMBGATE-CASE-STUDIES.md).
- **It only sees tool calls.** It does not sandbox the machine, and it does not stop a person typing in the terminal.
- **Hooks can be skipped.** `claude --safe-mode` and `claude --bare` start without your hooks, so ThumbGate does not run there. `doctor` says so.
- **Tiers.** `init` started a 7-day Pro trial on my install, so I did not test the free tier. ThumbGate's own block message says free enforces 3 learned rules, and some messages carry an upgrade link.
- **The gate has a cost.** The one hook call I timed took 0.63 s on my box.

## Try it

Run `thumbgate init`, then paste the force-push JSON from the README into `thumbgate gate-check` before you trust it with a real agent. If a gate blocks something it should not, or misses something it should catch, [open an issue](https://github.com/IgorGanapolsky/ThumbGate/issues).

- Repo: <https://github.com/IgorGanapolsky/ThumbGate>
- Site: <https://thumbgate.ai>
