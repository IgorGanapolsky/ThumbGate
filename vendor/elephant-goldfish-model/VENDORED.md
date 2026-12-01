# Vendored: Elephant-Goldfish Model (EGM)

- Upstream: https://github.com/google/elephant-goldfish-model
- Commit: `d306fb1fe813115d2ee5da11abb3fc949f4962ee` (2026-11-30), plugin version 0.1.1
- License: Apache License 2.0, copyright Google LLC. The full text is in [LICENSE](LICENSE).
- Pin: [`config/design-review-policy.json`](../../config/design-review-policy.json) `upstream` block; `tests/design-review-gate.test.js` fails if the files below go missing.

## What is here

An unmodified subset of the upstream tree, so the EGM skills run from this repository in Claude Code and Cursor without installing the plugin:

- `agents/` canonical reviewer personas (Goldfish and synthesizer).
- `skills/egm-*/SKILL.md` and their `references/`.
- `resources/` document standards and shared execution instructions.
- `docs/claude.md`, `docs/cursor.md`, `docs/codex.md`, `docs/harnesses.md`, `docs/getting_started.md`.
- `.claude-plugin/` and `.cursor-plugin/` manifests and adapters (the icon PNG is left out).
- `README.md`, `AI_POLICY.md`, `LICENSE`.

Left out: the website (`site/`), tests and test scenarios, icons, the Copilot, Windsurf and Gemini adapters, and CI files.

## How ThumbGate uses it

The files here are not edited. ThumbGate's own adapters live outside this folder and point into it:

- Claude Code: `.claude/agents/egm-*.md` (adapted from `.claude-plugin/agents/`, with `${CLAUDE_PLUGIN_ROOT}` replaced by this folder) and `.claude/commands/egm-*.md`.
- Cursor: `.cursor/agents/egm-*.md` (copied from `.cursor-plugin/agents/`), `.cursor/rules/egm.mdc`, `.cursor/commands/egm-*.md`.
- The design-review gate (`scripts/design-review-gate.js`, `.github/workflows/design-review.yml`) is ThumbGate's own code. It is not part of EGM.

To update: copy the same paths from a newer upstream commit, update the commit here and in `config/design-review-policy.json`, and run `node --test tests/design-review-gate.test.js`.

"Elephant-Goldfish Model" and EGM are Google's names for their project. Using them here describes where the workflow comes from and implies no endorsement by Google.
