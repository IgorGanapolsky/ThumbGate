
Run the Elephant-Goldfish Model `egm-drift-report` skill from the vendored copy in this repository.

1. EGM root: `vendor/elephant-goldfish-model` at the repository root. Use its absolute path wherever the skill says `${CLAUDE_PLUGIN_ROOT}` or `<plugin-root>`.
2. Read `vendor/elephant-goldfish-model/docs/cursor.md`, then `vendor/elephant-goldfish-model/skills/egm-drift-report/SKILL.md`, and follow the skill exactly. Apply `.cursor/rules/egm.mdc`: EGM_ROOT is the absolute path of `vendor/elephant-goldfish-model`.
3. Reviewer types are the Cursor subagents in `.cursor/agents/` and have no plugin prefix: `egm-zoom-out`, not `egm:egm-zoom-out`. Every Goldfish runs in a new subagent with only the target, its persona, its standard and the listed context. Never pass this conversation, CLAUDE.md or lesson logs to a Goldfish.
4. ThumbGate layout: design docs go in `docs/designs/<yyyy-mm-dd>-<slug>.md`; briefs and review reports go in `docs/designs/reviews/<that doc's file name without .md>/`.
5. If the change touches gate logic, release or billing (`config/design-review-policy.json`), finish with `/design-review` (`.cursor/commands/design-review.md`) so the doc gets the GO stamp CI checks for.

The text after the command is the argument.

Upstream: https://github.com/google/elephant-goldfish-model (Apache-2.0). See `vendor/elephant-goldfish-model/VENDORED.md`.
