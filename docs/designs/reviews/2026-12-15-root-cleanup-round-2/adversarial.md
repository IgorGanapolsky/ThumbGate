---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-15-root-cleanup-round-2.md
doc_sha256: c0cea6e8c8a2ec56343322985245a1a2806bb2cfc9782344cec0310ae202d2bb
reviewer_run: afab343596b70d345
verdict: GO
blockers: 0
---

# Adversarial review (round 2 of the Goldfish pass)

## Round 1 (reviewer run a04d163f55d80cdd7, hash 55230fdcfc3de213fb23c047badb6f7d86a8a9ca40859c5ea79df39c62647efc): NO-GO, 2 Blockers

- B1: `demo/scale-the-vibe-demo.sh` resolves its repo root as `..`; moving it to `scripts/demo/` breaks `$ROOT/bin/cli.js` and the test fixture. Resolution: `demo/` dropped from scope.
- B2: `infra/cloud-browser/README.md:8` says it is a Railway service root set in the dashboard; a rename breaks its next deploy. Resolution: `infra/` dropped from scope.
- M1: deleting the two gate scripts overrides a recorded owner decision (`docs/designs/tech-debt-audit-20261113.md:54-56`). Resolution: deletion dropped from scope.
- M2: `integrations/` and `demo/` under `scripts/` enter the Docker image (`COPY scripts/`) and Sonar (`sonar.sources`). Resolution: both dropped from scope.
- M3: `sync-version.js` guards the agensi paths with `fs.existsSync`, so a missed path passes `--check`. Resolution: existence and write-mode no-diff checks added to Risks and the plan.
- M4: the rule-packs page link 404s until the next deploy, and external deep links break. Resolution: added to Risks.
- M5: Risks and Goals sections missing. Resolution: added.
- Nits: orphan ratchet slack (moot after dropping the deletion); `packs/TW-*/server.json:9` hard-codes the old path (added to Files).

## Round 2 (this reviewer run afab343596b70d345, hash c0cea6e8...): GO, 0 Blockers

Verified: every reference claim for `CODE_OF_CONDUCT.md`, `.sonar-hotspot-reviews.json`, `distribution/` and `packs/` holds across `src`, `bin`, `config`, `.github`, `Dockerfile`, `.dockerignore`, `sonar-project.properties`, `package.json` `files`, `public/` and path-segment forms. Nothing reads `packs/TW-*/server.json` at runtime; `marketing/` is outside Sonar, the Docker image and the npm package.

Majors:
1. `packs/TW-*/server.json:6` holds `../../../bin/cli.js` as well as the `packs/TW-...` string at line 9; the doc did not say which one is edited. Resolution: Risks now states line 6 resolves outside the repo today and to the repo root after the move, and is left unchanged on purpose.
2. No changeset or release plan for the `scripts/sync-version.js` edit. Resolution: `.changeset/move-distribution-folder.md` and the line-622 comment added to Files.
3. External-listing risk accepted without evidence. Resolution: Risks now records that `git grep` found no absolute GitHub URL to the old path inside the moved files and that GitHub does not redirect moved folders.

Nits: the standards-presets design proposes a pack in `distribution/rule-packs/` (dependency noted in the plan); the npm file count cannot change by construction (stated); `tests/no-real-estate-outbound.test.js` does not scan `marketing/` (stated as accepted); the 86 to 82 count is correct.
