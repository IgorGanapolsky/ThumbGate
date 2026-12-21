# Agent Change Inventory + Evidence Pack — Version: v1.0.0 — 2026-12-21

Patterns adapted from Earnie by SCANOSS public newsletter (2026-12-21), no copied copy/branding.

## Steals, truth-labeled
1. **Inventory first** (NSA post-quantum step 1): before any claim, know where agents touched cryptography, secrets, prod. `inventory(records)` counts by agent/tool/gate/decision, crypto-touching commands, overrides, unattributed, provenance %.
2. **SBOM -> CBOM, nothing stored**: `sbomToCbom(sbom)` pure function, CycloneDX/SPDX in, preliminary crypto-component list out. Name-matching only — **not** a CBOM certification.
3. **Evidence that holds up months later**: `buildEvidencePack()` = inventory + CBOM + ordered remediation + sha256 fingerprint + retention note. A reviewer can verify the pack was not edited after generation.
4. **AI provenance as evidence**: every record needs agent + timestamp + gate + decision, whoever or whatever wrote it. Gaps are ranked in remediation, never hidden.
5. **Code stays local, only fingerprints leave**: pure local functions, no upload, secret redaction via canonical `secret-redaction.js` when present.

## Guardrails
- Inventory != certification. No CNSA 2.0, EU AI Act, Cyber Resilience Act, or EN 18286 compliance claim.
- Post-quantum status is `unknown` until a human verifies algorithm + version.
- Library surface; CLI/MCP wiring is follow-up, not marketed as a shipped command.
- Canonical pricing: Free / Pro $19/mo ($149/yr) / Team $24/seat, pilot request-only.
