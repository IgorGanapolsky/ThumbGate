---
description: "EGM: Run the five-stage Goldfish review (zoom out, comprehension, critic, zoom out, readiness) on a design doc (Google Elephant-Goldfish Model, vendored)"
argument-hint: "<design doc path>"
---

Run the Elephant-Goldfish Model `egm-review` skill from the vendored copy in this repository.

1. EGM root: `vendor/elephant-goldfish-model` at the repository root. Use its absolute path wherever the skill says `${CLAUDE_PLUGIN_ROOT}` or `<plugin-root>`.
2. Read `vendor/elephant-goldfish-model/docs/claude.md`, then `vendor/elephant-goldfish-model/skills/egm-review/SKILL.md`, and follow the skill exactly. Read the files with the Read tool; do not use the Skill tool for EGM skills.
3. Reviewer types are the project agents in `.claude/agents/` and have no plugin prefix: `egm-zoom-out`, not `egm:egm-zoom-out`. Every Goldfish runs in a new subagent with only the target, its persona, its standard and the listed context. Never pass this conversation, CLAUDE.md or lesson logs to a Goldfish.
4. ThumbGate layout: design docs go in `docs/designs/<yyyy-mm-dd>-<slug>.md`; briefs and review reports go in `docs/designs/reviews/<that doc's file name without .md>/`.
5. If the change touches gate logic, release or billing (`config/design-review-policy.json`), finish with `/design-review` so the doc gets the GO stamp CI checks for.

Arguments: $ARGUMENTS

Upstream: https://github.com/google/elephant-goldfish-model (Apache-2.0). See `vendor/elephant-goldfish-model/VENDORED.md`.
