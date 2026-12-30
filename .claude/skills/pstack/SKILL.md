---
name: pstack
description: "Extra rigor from pstack. Use when a small diff could break something elsewhere, when two fixes on one premise failed, before reporting a measured number or eval result, when the same mistake happens twice, when writing or judging tests, when asked why code is this way, or before publishing prose."
---

# pstack (selected skills)

Read only the file that matches the job, then follow it.

| When | Read |
|---|---|
| A diff looks small but could break something elsewhere | `references/blast-radius.md` |
| Two or more fixes built on one premise failed the same check | `references/attack-the-premise.md` |
| About to report or act on a measured number or eval score | `references/explain-the-number.md`, and `references/benchmark-checklist.md` for speed |
| The same mistake happened twice, or Igor corrected an agent | `references/correct.md` |
| Debugging, and tempted to add a guard or retry | `references/fix-root-causes.md` |
| Writing, changing or keeping a test | `references/test-behavior-not-implementation.md` |
| "Why is it built this way?" | `references/why.md` |
| Before publishing a post, email, doc or PR body | `references/unslop.md` |

## Repo rules win

- Where a file says `arena`, `interrogate` or "spawn a subagent", do the work yourself unless the task already calls for subagents (cost rules in `docs/agents/superpowers-and-cost-rules.md`).
- `correct` never loosens a gate, permission or branch rule. Its "human's approval" for a check exception stays a human's.
- "the **x** skill" means `references/x.md` if present; otherwise skip that step.
- Debugging, TDD and verification still start from the `superpowers:*` skills and `verify`; these files add to them.

## Source

Copied from [backnotprop/pstack](https://github.com/backnotprop/pstack) at `dc8edf6` (mirror of `cursor/plugins/pstack`, by Lauren Tan), MIT, see `LICENSE`. Left out: `poteto-mode` and `setup-pstack` (multi-model subagents at `xhigh`, writes user-level rules, "external actions proceed without asking"), and the Cursor automations.
