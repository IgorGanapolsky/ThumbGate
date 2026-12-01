---
name: egm-run
description: Run Google's Elephant-Goldfish design workflow (brainstorm, draft, fresh-context review, drift report) in any Claude Code session, including cloud threads where the egm plugin is not loaded. Use before a new feature, a schema or API change, a money, privacy or security path, work across components, or any change over 400 lines of code, and when asked to review a design doc.
---

# egm-run: Elephant-Goldfish in every session

This repo follows the Elephant-Goldfish Model (EGM) from
`github.com/google/elephant-goldfish-model` (Apache-2.0). The Elephant is the
long-context session that designs and writes the spec, with no code. Goldfish
are fresh subagents that read only the spec and the files it links, then try
to break it. Code starts only after the review passes.

This skill does not copy the plugin. It runs the official plugin's own skill
files at one pinned commit, so every review uses the same personas and
standards. This file is the single source of the rules below; `CLAUDE.md`,
`AGENTS.md` and the CI gate point here.

## 1. Find the plugin (pinned)

Pinned commit: `d306fb1fe813115d2ee5da11abb3fc949f4962ee`. The repo's
`.claude/settings.json` pins the `egm@egm` plugin to the same commit.

- If the `egm@egm` plugin is loaded, `${CLAUDE_PLUGIN_ROOT}` is the plugin
  root. Use the `/egm:egm-*` commands.
- Otherwise clone it read-only and use that folder as the plugin root:

  ```sh
  EGM_SHA=d306fb1fe813115d2ee5da11abb3fc949f4962ee
  EGM_ROOT="${TMPDIR:-/tmp}/egm-$EGM_SHA"
  [ -d "$EGM_ROOT" ] || { git clone -q https://github.com/google/elephant-goldfish-model "$EGM_ROOT" \
    && git -C "$EGM_ROOT" checkout -q "$EGM_SHA"; }
  ```

If the clone fails (for example, the network blocks github.com), stop and say
so. Do not run the reviews in this context instead: that is not a Goldfish
review.

In Codex, use the pinned clone above (do not install upstream's latest), read
`<plugin-root>/docs/codex.md` instead of `docs/claude.md`, and start Goldfish
reviewers with `spawn_agent`.

Do not search other plugin caches or versions. Read `<plugin-root>/docs/claude.md`
first, then the skill you need at `<plugin-root>/skills/<name>/SKILL.md`, and
follow it exactly, reading `${CLAUDE_PLUGIN_ROOT}` as `<plugin-root>`. The EGM
skills cannot be started with the Skill tool; read and follow them in this
thread.

## 2. Pick the track

| Change | Track |
|---|---|
| A new feature, a new data model or schema, a public API, money, privacy or security paths (including CI workflows), work across more than one component, or 400+ code lines | **Full**: `egm-brainstorm` → `egm-draft` → `egm-review` → `egm-resolve` |
| A bug fix or small change inside one component | **Lite**: `egm-lite` |
| A typo, copy, config value, dependency bump, or a fix for a failing check | **None** |

When unsure, use the full track. "Code lines" are additions plus deletions in
files that are not docs, tests, lockfiles or media; Markdown under `skills/`,
`agents/` or `prompts/` counts as code. The exact rule is `is_code()` in
`aplus-loop/scripts/egm_design_gate.py`.

## 3. Run the full track

Give each EGM skill this line in its prompt:
`EGM artifact directory: docs/designs/<YYYY-MM-DD-slug>`.

1. **Brainstorm** (`egm-brainstorm`): agree on the problem and direction.
   Output `concepts_brief.md`. No code.
2. **Draft** (`egm-draft`): write `design_draft.md` with the problem, plan,
   alternatives, and a detailed implementation plan that names every file,
   data structure and function signature to change.
3. **Review** (`egm-review`): Goldfish reviewers run in fresh `Agent`
   subagents, never in this context. In an unattended thread choose the
   "Consolidated report" preset. Keep the stage order 5 → 6 → 7 → 8 → 9.
4. **Resolve** (`egm-resolve`): fix blockers and majors in the draft, re-run
   a failing stage once, and record accepted trade-offs.
5. **Ready**: when stage 9 (implementation readiness) has no open blocker,
   after the last re-run, rename `design_draft.md` to `design.md`. Then
   create or update `consolidated_review_report.md` in every review mode.
   The interactive mode writes only stage reports and
   `goldfish_review_report.md`. In that case, write the consolidated report
   yourself: one line per stage with its counts and the action taken. A
   re-run of the consolidated flow overwrites the file, so add the verdict
   after the last run. Put these two lines at the top:

   ```text
   EGM verdict: GO (open blockers: 0)
   EGM plugin: google/elephant-goldfish-model@d306fb1
   ```

   The verdict must be exactly that text, among the first five non-empty
   lines. Only the Elephant session writes it, and only when stage 9 has no
   open blocker. With open blockers write
   `EGM verdict: NO-GO (open blockers: N)` and do not build.

A same-session self-grade is not a Goldfish review. If you cannot start
subagents, stop and say so.

## 4. Hand off and build

- The design folder is the hand-off. The builder (a new thread, Codex, or
  this session after `/clear`) starts from `design.md` alone. If it needs to
  ask the Elephant something, the spec is missing it: fix the spec first.
- Put one line in the PR description, outside any HTML comment:
  `Design: docs/designs/<YYYY-MM-DD-slug>/`
- Or, to skip on purpose: `EGM: skip - <category>: <reason>`, where category
  is `mechanical`, `revert`, `generated`, `hotfix`, `rollout` (the design
  lives in another repo; name it) or `other`. The weekly scoreboard counts
  skips by category.
- The `EGM design gate / gate` check enforces this for PRs with 400+ code
  lines and validates any `Design:` line on any PR. The line must be plain
  text: lines inside HTML comments, code blocks or quotes do not count.
- Never merge a PR while `EGM design gate / gate` is red, even though it is
  not a required check. Fix the PR description or the design instead.
- Goldfish reviewers are functional subagents with a fixed input (the spec
  and its linked files) and a fixed output (a report). They are not a peer
  persona swarm.
- Legacy single-file designs pass with `Design: docs/designs/<name>.md` when
  `<name>.review.md` or `<name>-review.md` sits beside it.
- Decisions that change price, product claims, privacy, or what gets sent
  outside still need the owner's OK under the project rules.

## 5. Keep specs true

Once a month, or after a large refactor, run `egm-drift-report` on
`docs/designs/`, at most 10 designs per run, most recently changed first, and
fix the doc or the code where they disagree.

Pins to check each month:

- **Plugin pin**: the commit in this file and in `.claude/settings.json`
  (bump both together after reading upstream's release notes).
- **Gate pin**: `EGM_GATE_COMMIT` and `EGM_GATE_SHA256` in
  `.github/workflows/egm-design-gate.yml` of `dayglass`, `dayglass-mac` and
  `ThumbGate`. They must match the newest `aplus-loop` main commit that
  changed `scripts/egm_design_gate.py`. The weekly scoreboard prints the gate
  commit it ran.
