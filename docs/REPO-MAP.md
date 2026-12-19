# Repo map

Use this quick guide to find common starting points. The [repository layout](REPOSITORY_LAYOUT.md) lists every root entry and explains why it lives there.

## Product runtime
- `src/` core gate engine · `bin/` CLI entry · `hooks/` PreToolUse hooks
- `adapters/` host adapters (Claude Code, Cursor, Codex, Gemini) · `plugins/` plugin packaging
- `commands/` slash commands · `skills/` shipped skills · `config/` defaults
- `scripts/` checks and maintenance · `integrations/` external tools · `vendor/` bundled dependencies
- `workers/` Cloudflare Workers · `deploy/` + `infra/` deployment · `public/` thumbgate.ai site

## Proof
- `tests/` regression suite · `evals/` golden datasets · `conformance/` host conformance
- Lean 4 proofs and Rust fast-path live with their modules; see `formal-verification` / `rust` labels.

## Docs & marketing
- `docs/` guides and media · `marketing/` campaign assets · `CHANGELOG.md` releases
- Site: https://thumbgate.ai · Free tool: https://thumbgate.ai/tools/agent-rule-linter
- YouTube: https://www.youtube.com/@thumbgateai · Udemy: course linked in README

## Agent configuration (dot-dirs)
`.claude/ .codex/ .cursor/ .grok/ .hermes/ .opencode/ .agents/ .thumbgate/ .entire/ .vscode/`
— per-host agent settings. Do not rename: hosts load these exact paths.

## Governance
`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` agent instructions · `SECURITY.md` disclosure ·
`CONTRIBUTING.md` · `.github/` templates, CODEOWNERS, workflows · `LICENSE` MIT.

## Labels
See the [current labels and descriptions](https://github.com/IgorGanapolsky/ThumbGate/labels).

Ship gates include `needs-fix`, `needs-igor`, `routine`, `automerge`.
Money: `revenue`. Proof: `formal-verification`, `lean4`, `rust`.
