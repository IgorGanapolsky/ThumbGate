---
description: Audit this repository's agent guardrails and report what is guarded, what is advice only, and what to add first.
argument-hint: "[optional focus area]"
allowed-tools: Read, Grep, Glob, LS
---

Use the thumbgate-guardrail-audit skill to review this repository's agent guardrails. Only read files; do not run commands or change settings.

If a focus area was given, cover it first: $ARGUMENTS

Read the Claude Code settings, hook configuration, permission rules, project instructions, git protection, CI workflows and ignore files. For each risk area (force-push, recursive deletes, destructive SQL, publishing or deploying from the wrong branch, secret exposure, protected-file edits, runaway sessions), give a verdict of Guarded, Advice only, or Not guarded with the file and line as evidence. Finish with the top three fixes, smallest first.
