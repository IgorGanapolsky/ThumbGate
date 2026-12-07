---
name: gate-precision-proof
description: Prove a new or changed gate, prevention rule or pattern blocks what it should and passes what it should not, before merge. Use when editing config/gates/*.json, scripts/gates-engine.js, a learned rule, or when a field report says a gate blocked something safe.
---

# Gate precision proof

Idea borrowed from LeanUI's "prove it, don't eyeball it" loop: every rule ships with
machine-checked obligations, and a counterexample search runs before merge. For
ThumbGate the obligation is precision, since false blocks (the 2 Dec 2026 field
report, `db-read-precision`, the Dec 1 hard-block cut) cost more trust than a miss.

## Steps

1. **State the obligation in one line each.**
   `MUST block: <command class>` and `MUST pass: <nearest safe neighbour>`.
   No rule change without at least one of each.
2. **Build the case table (bounded counterexample search).** For the rule's
   pattern, write cases for each axis below. Real blocked commands come from
   `npx thumbgate prove-blocks --warn --json` and the audit trail, not invention.
   - separators: `;`, `&&`, `||`, `|`, newline (does `.*` run into a second command?)
   - quoting: single, double, `$(...)`, nested subshell, heredoc body
   - paths: `/tmp`, `/private/tmp`, worktrees, `~`, `$HOME`, relative
   - read vs write: the same command with and without a destructive flag
   - the word appearing as data (a commit message, a filename, a grep argument)
3. **Run the existing nets first.**
   - `node --test tests/gate-golden-set.test.js tests/eval-holdout.test.js` (drift vs recorded real decisions)
   - `node scripts/gate-eval.js run` (suites in `config/evals/`)
   - the nearest `tests/*precision*.test.js` or `tests/gate-false-positives.test.js`
   - `node scripts/gate-verdict-diff.js` when the change touches warm or cold gate state
4. **Add the new cases as a regression test** next to the closest existing precision
   test. One case per row of your table. Never loosen an existing case to go green.
5. **Replay real history.** `npx thumbgate prove-blocks --warn` lists blocks that
   cannot be re-derived and matches that run across two separate commands. Any new
   entry caused by your change is a failure.
6. **Report a table**, not prose:

   | Case | Expected | Got | Source |
   |---|---|---|---|

   End with the exact commands run and their pass/fail summary lines.

## Rules

- Gate logic edits of 20+ lines need `/design-review` first (CLAUDE.md). This skill
  is the proof step inside that design, not a substitute for it.
- A catastrophic, secret or self-protect gate is never loosened to make a case pass.
  Change the pattern's scope, then re-prove.
- If a MUST-pass case fails, narrow the pattern. If a MUST-block case fails after
  narrowing, the rule is the wrong tool; say so rather than shipping a half rule.
- Do not claim a rule is "precise" without the table. Use `receipts-or-blocked`.
