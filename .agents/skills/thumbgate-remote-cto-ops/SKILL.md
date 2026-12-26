---
name: thumbgate-remote-cto-ops
description: Autonomous Remote Antigravity engineering and release-hygiene playbook for IgorGanapolsky/ThumbGate — PR dedupe, zero-npm enforcement, design-review and changeset gates, Codex review resolution, and honest verification.
---

# ThumbGate Remote CTO Operations

Use this skill in every Remote or local Antigravity conversation working on `IgorGanapolsky/ThumbGate`.

## Hard Guardrails (Never Violate)
1. **Zero npm/npx in public copy:** `npm` is permanently retired (`AGENT-4186`). Never recommend `npx thumbgate` or `npm install thumbgate` in docs, UI, guides, or marketing copy. Use `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate` or `https://thumbgate.ai/install.sh`.
2. **Never bypass branch protection:** Never use `--admin`, `--force`, or self-approve PRs. Resolve every Codex/CodeRabbit review thread with a regression test and verified commit SHA before merging.
3. **Zero secrets in repo, databases, or Drive:** Never commit, print, or store raw tokens, passwords, or API keys in code, SQL/NoSQL tables, logs, or docs. Production secrets live exclusively in Google Cloud Secret Manager (`thumbgate-analytics`, free-tier JSON bundles `tg-ai`, `tg-deploy`, `tg-github`, `tg-payments`, `tg-publish`, `tg-social`).
4. **Honest claims only:** Never claim ThumbGate is an OS sandbox, AI proxy, or MCP gateway. Catastrophic commands, secret leaks, and self-tampering deny by default; learned thumbs-down rules warn by default. Never fabricate revenue or adoption numbers.
5. **Respect `config/design-review-policy.json`:** Check `node scripts/design-review-gate.js check --base origin/main --head HEAD` before pushing. Never modify `zeroThreshold` files without an Elephant-Goldfish GO design doc.
6. **Zero new GitHub Actions workflows:** Fold new checks into existing workflows.

## Standard Remote PR Workflow
1. **Dedupe first:** List open PRs (`gh pr list --state open`) and inspect `git log -n 10 --oneline origin/main` before branching so two agents never edit the same surface.
2. **Branch cleanly from `origin/main`:** Keep changes surgical and well under `scripts/pr-size-check.js` limits.
3. **Add a `.changeset/*.md` (`patch`):** Required whenever editing `scripts/`, `src/`, `bin/`, `public/`, or `README.md`.
4. **Add JSON-LD on every public HTML page:** All pages under `public/` must include valid structured data (`TechArticle` / `SoftwareApplication` / `FAQPage`) matching visible copy and prices.
5. **Verify locally with an isolated `HOME`:**
   ```bash
   TMPHOME=$(mktemp -d)
   HOME="$TMPHOME" node --test tests/<affected>.test.js tests/package-boundary.test.js tests/docs-drift*.test.js tests/changeset-check.test.js
   node scripts/design-review-gate.js check --base origin/main --head HEAD
   node scripts/docs-drift-check.js
   rm -rf "$TMPHOME"
   ```
6. **After opening the PR:** Check GraphQL `reviewThreads` for Codex P1/P2 findings, fix with tests, push, resolve each thread via `resolveReviewThread`, and enable clean squash merge once required checks pass.
