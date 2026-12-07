---
name: surface-parity-check
description: Make one change land on every ThumbGate surface at once (facts, README, site, CLI, MCP, plugin skills, listings, version) and prove nothing drifted. Use when adding a feature, gate, command, pricing or claim, or when docs-drift or congruence checks fail.
---

# Surface parity check

Idea borrowed from LeanUI's single source of truth plus its "parity across all
targets" rule: a feature is not done until every surface that mentions it agrees.
ThumbGate already has the source (`config/product-facts.json`, the `package.json`
version, `config/github-about.json`). This skill is the checklist and the proof.

## Steps

1. **Name the fact that changed** (a version, a command, a limit, a price, a claim)
   and find its source of truth. Edit the source first, never a downstream copy.
   Search the old value across the repo, for example
   `rg -n '<old value>' --glob '!node_modules' --glob '!CHANGELOG.md'`.
2. **Walk the surface list** and tick each one off or write why it does not apply:
   - `config/product-facts.json` and `scripts/commercial-offer.js` (pricing, claims)
   - `README.md`, `AGENTS.md`, `SKILL.md`, `docs/`
   - `public/` pages and the SEO page generator (`scripts/seo-gsd.js` output wins over hand edits)
   - CLI help and schema: usage text in `bin/cli.js`, `scripts/cli-schema.js`
   - MCP tool list and descriptions
   - plugin and skill copies: `skills/thumbgate`, `.claude/skills/thumbgate`, `.agents/skills/thumbgate`, `plugins/claude-skill/`
   - listings and distribution files under `docs/channels/` and `config/github-about.json`
   - `.changeset/<slug>.md` for release-relevant paths
3. **Prove parity with the checks the repo already has** (all run offline):
   - `node scripts/sync-version.js --check` (every release surface on one version)
   - `node scripts/check-congruence.js` (brand, tech stack, GitHub About)
   - `node scripts/docs-drift-check.js` (docs against live behaviour; add `--live` after a deploy)
   - `node --test tests/public-package-parity.test.js tests/skill-pricing-claims.test.js`
4. **Fix drift at the source**, rerun the same four commands, and show the final lines.
5. **Claims**: run the `claim-calibration` skill over any new customer-facing sentence.

## Output

A short table of surface, status (updated, not applicable, drift found), and the
command receipt. Never write "all surfaces updated" without the four command
summaries beside it.
