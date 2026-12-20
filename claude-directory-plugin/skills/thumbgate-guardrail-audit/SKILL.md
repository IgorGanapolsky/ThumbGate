---
name: thumbgate-guardrail-audit
description: Audit a repository's agent guardrails by reading its Claude Code settings, hook configuration, permission rules, CI workflows and ignore files, then report which risky actions are guarded, which are not, and what to add first. Read-only. Use for "audit this repo's agent guardrails", "are my AI agent guardrails good enough", "what could an agent break here", or "review guardrails before letting an agent loose".
allowed-tools: Read, Grep, Glob, LS
---

# Guardrail audit

Review how well this repository is protected against risky agent actions. Only read files. Do not run commands, edit files, or change settings.

## What to read

1. **Claude Code settings:** `.claude/settings.json`, `.claude/settings.local.json`, and any `.claude/hooks/` folder. Note every hook event, its matcher, and the script it calls.
2. **Permission rules:** the `permissions.allow`, `permissions.deny` and `permissions.ask` lists in those settings. Note rules that allow broad shell access, network tools, or git history rewrites.
3. **Project instructions:** `CLAUDE.md`, `AGENTS.md` and `.claude/rules/`. Note safety rules that exist only as prose, because prose is advice to the model, not enforcement.
4. **Git protection:** `.github/CODEOWNERS`, branch protection notes in docs, and pre-commit config such as `.pre-commit-config.yaml` or `.husky/`.
5. **CI workflows:** `.github/workflows/`. Note which checks must pass before merge and whether deploys or publishes run automatically.
6. **Secrets hygiene:** `.gitignore`, `.env.example`, and whether `.env` files are ignored. Never print the contents of a real `.env` file; only report whether it is tracked or ignored.
7. **Other agent configs:** `.cursor/`, `.codex/`, `.gemini/` and similar folders, if present, because an agent on another tool may bypass Claude Code's settings.

## Risk areas to check

For each area, say **Guarded**, **Advice only**, or **Not guarded**, and cite the file and line that supports the verdict.

- Force-push or history rewrite on a shared branch
- Recursive deletes, especially of the home folder, the repo root, or paths built from a variable
- Destructive database statements such as dropping a table or deleting without a WHERE clause
- Publishing a package or deploying to production from the wrong branch or without tests
- Sending secrets or `.env` contents to the network
- Edits to protected files such as workflows, lockfiles or release scripts
- Runaway sessions with no limit on actions, time or spend

## Report format

1. **Summary:** one paragraph with the overall posture and the single most important gap.
2. **Table:** one row per risk area with its verdict and evidence.
3. **Top three fixes:** concrete, smallest-first changes, such as adding a deny rule, a PreToolUse hook that denies a pattern, or a required CI check.
4. **Limits:** say which files were missing or unreadable, and that a review cannot prove what happens at runtime.

If the user wants live enforcement that denies a risky call before it runs, explain that this plugin only reviews, and that ThumbGate's installer adds a local PreToolUse hook: `curl -fsSL https://thumbgate.ai/install.sh | sh`. The user runs it in their own terminal if they choose. Never run it yourself.
