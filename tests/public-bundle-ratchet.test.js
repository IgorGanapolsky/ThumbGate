'use strict';

/**
 * public-bundle-ratchet.test.js — moat boundary ratchet.
 *
 * Background. The 2026-05-18 strict-assessment audit found that 212 of the
 * 216 scripts in private `ThumbGate-Core/scripts/` are also in this public
 * repo's `scripts/`, and all of them ship via npm. The "private intelligence"
 * boundary in CLAUDE.md is aspirational; in practice the public bundle ships
 * 412 scripts including Thompson Sampling, lesson DB internals, reward
 * functions, RLAIF audit, and the auto-promotion algorithm.
 *
 * The moat decision (Option A, 2026-05-18) is to **stop pretending Core is
 * the moat**. Instead, the moat is hosted infrastructure + support + the
 * dashboard. Public code is permissive on purpose.
 *
 * What this test does: it freezes the npm bundle file count at the audit
 * baseline (254 files) and refuses to let it grow. Every PR that adds a
 * new file to `package.json:files` must justify it OR remove an equal
 * number of files. The ratchet is one-way — the count can decrease over
 * time as we remove obsolete scripts, but never increase past the baseline
 * without an explicit override.
 *
 * Override: set `THUMBGATE_BUNDLE_RATCHET_BASELINE` in the environment to
 * a higher number to ratchet the ceiling up after a deliberate change.
 *
 * Updating the baseline: run `npm pack --dry-run | tail -3 | head -1`,
 * confirm the count is the intended new baseline, then update BASELINE
 * below and add a CHANGELOG entry explaining what was added.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const path = require('node:path');

// 2026-05-19 bump (was 254 from 2026-05-18 audit). Three additive files
// landing concurrently:
//   • scripts/verify-marketing-pages-deployed.js (post-deploy probe)
//   • config/post-deploy-marketing-pages.json    (sentinel manifest)
//   • public/agent-manager.html                  (ICP landing page after
//                                                  Anthropic named the role)
// This number is allowed to DECREASE; another bump up requires a
// deliberate changeset entry.
// 257 → 258: scripts/cli-demo.js added in broker-audit-conversion-fix branch
// 258 → 259: scripts/audit.js added — the AI Bill Auditor command
//            (changeset: ai-bill-auditor.md)
// 259 → 260: public/codex-enterprise.html added — landing page riding the
//            2026-05-20 OpenAI×Dell Codex Enterprise partnership announcement
//            (changeset: codex-enterprise-dell-landing.md)
// 260 → 261: public/agents-cost-savings.html added — FinOps-for-AI positioning
//            page that pairs with the `thumbgate cost` CLI (#2281).
//            (changeset: agents-cost-savings-landing.md)
// 261 → 262: public/ai-malpractice-prevention.html added — legal-vertical
//            landing page built for the warm Greenberg Traurig lead
//            (Matt Beekhuizen demo 2026-05-28).
//            (changeset: ai-malpractice-prevention-landing.md)
// 262 → 263: scripts/silent-failure-cluster.js added so the experimental
//            THUMBGATE_SILENT_FAILURE_CLUSTERING=1 lane works from npm, not
//            only from source checkouts.
// 263 → 264: scripts/self-healing-check.js added so `thumbgate self-heal`
//            works from npm installs instead of failing before self-heal.js.
// 264 → 265: scripts/visitor-journey.js added so hosted telemetry export can
//            produce session-level path/dropoff summaries in packaged runtime.
// 265 → 268: scripts/install-shim.js, scripts/plan-gate.js, scripts/trajectory-scorer.js
//            added for CodeRabbit high-ROI orchestration and install hooks.
// 268 → 271: scripts/action-receipts.js, scripts/noop-detect.js, scripts/repeat-metric.js
//            added for the action-loop instrumentation feature set
//            (repeat-metric, no-op detection, outcome-paired action receipts).
//            (changeset: action-loop-instrumentation.md). Keep in lockstep with
//            CEILING in tests/public-core-boundary.test.js.
// 271 → 277: 2026-06-03 features.
// 277 → 278: 2026-06-03 features.
// 278 → 280: 2026-06-03 features.
// 280 → 285: 2026-06-03 features.
// 285 → 290: 2026-06-04 scripts/upstream-contribution-engine.js added for dependency contributions.
// 290 → 292: 2026-06-06 scripts/feedback-aggregate-stats.js and
// scripts/statusline-cache-read.js added so packaged statusline installs can
// aggregate cross-store feedback and per-folder caches.
// 292 → 293: 2026-06-06 scripts/activation-quickstart.js added so the
// `thumbgate quickstart` guided first-rule activation walkthrough works from
// npm installs (changeset: activation-first-rule-onboarding.md).
// 293 → 310: 2026-06-08 brand assets, icons, SVGs, and buyer intent scripts added for dashboard and local parity.
// 310 → 315: 2026-06-10 five discoverable /thumbgate-* slash-commands added to .claude/commands/ and scripts/secret-redaction.js.
// 315 → 316: 2026-06-11 scripts/sync-telemetry-from-prod.js added.
// 316 → 317: 2026-06-11 scripts/tool-contract-validator.js added.
// 317 → 321: 2026-06-11 Letta adapter, async-eval-observability, eval-rag, agent-memory-lifecycle, and stripe-checkout-diagnostic added.
// 321 → 324: 2026-06-16 Guardian/Ethicore policy-engine adapter and
// commercial-truth claim gate added as public runtime enforcement.
// 324 → 326: 2026-06-22 ship new transparent brand logo SVG.
// 326 → 327: 2026-06-29 ship public/diagnostic.html, the focused Workflow
// Hardening Diagnostic conversion page for warm traffic.
// 327 → 328: 2026-07-02 ship public/install.html, the install-intent buyer
// path linked from marketplace/distribution traffic.
// 328 → 330: 2026-07-09 ship scripts/entitlement.js and
// config/entitlement-public-keys.json for signed-entitlement verification in
// the public runtime. Public keys only; no private key material or Core subtree.
// 2026-07-09 bump 330 -> 332: two additive runtime modules landing concurrently:
//   • scripts/rule-clustering.js      (leverage-point clustering in the rules report)
//   • scripts/imperative-detector.js  (never/always directive -> force-gate offer)
// 2026-07-11: hooks/hooks.json added to the bundle so a plugin /
// desktop-extension install of "thumbgate" actually wires the PreToolUse /
// UserPromptSubmit / SessionStart enforcement lifecycle (without it an install
// got skills+commands+mcpServers but ZERO enforcement). It replaced headroom
// under the ceiling, so the count stays at 332 — no baseline bump required.
// 332 -> 333: public/partner-intake.html adds the form-only partner handoff
// used by attributed marketplace listings before a scoped offer is accepted.
// 333 -> 338: scripts/feedback-history-distiller.js powers context inference
// for bare thumbs, while lesson-retrieval.js, lesson-reranker.js,
// cross-encoder-reranker.js, and lesson-embedding-index.js make the advertised
// retrieve_lessons tool executable in the packed npm runtime.
// 338 -> 339: scripts/buyer-paths.js centralizes first-party intent URLs used
// by packaged CLI conversion receipts and rate-limit messages.
// 339 -> 340: scripts/revenue-offer-system.js ships the bounded public offer,
// qualification, zero-spend, proof, and target-math contract used by the CLI.
// 340 -> 344: sales-pipeline.js, provider-payment-reconciler.js, and the two
// provider-evidence dependencies close the manual paid-claim path in the
// packaged public CLI without adding ThumbGate-Core code.
// 344 -> 346: revenue-action-eligibility.js and
// revenue-evidence-remediation.js keep the advertised remediation command
// executable after npm install without importing ThumbGate-Core.
// 346 -> 349: the claim-safe Grafana revenue-evidence exporter, operator guide,
// and aggregate dashboard now ship to npm customers instead of remaining repo-only.
// 349 -> 350: the aggregate-first hosted intake queue operator client ships
// without buyer records, private Core code, or implicit outbound authority.
// 350 -> 352: package the read-only Stripe product-attribution audit and its
// credential resolver so the payment reconciler can prove Stripe charges in
// the same fail-closed pipeline contract as PayPal.
// 352 -> 354: package the exact Stripe offer catalog and its read-only live
// price/Payment-Link drift audit. Both are public evidence controls with no
// buyer state, credential material, mutation path, or ThumbGate-Core import.
// 354 -> 357: observability env loader, setup CLI, and bounded JSONL window
// reader for hosted telemetry export / revenue doctor (no buyer state).
// 357 -> 359: Poolside-style blog essays under public/blog/ (hosted marketing
// surface only; no new scripts, secrets, or buyer state).
// 359 -> 368: verified task outcomes ship four public runtime modules plus
// five schemas/evaluation artifacts required by the API, MCP tools, CI gate,
// and production monitor. No buyer state, credentials, or private modules.
// 368 -> 369: ship the existing local schedule manager required by the public
// daily outcome-monitor installer and the already-advertised agent:schedule.
// 369 -> 370: ship tool-kpi-tracker so every packaged MCP attempt feeds the
// public production-observability contract instead of silently dropping KPIs.
// 370 -> 371: ship scripts/model-eval.js. The packaged risk-scorer.js require()s it
// at module load, so omitting it makes the published package throw on require. Pure
// evaluation arithmetic (classification metrics + deterministic group-aware
// splitting); no Core imports, no filesystem, network, credentials, or buyer state.
// model-calibration.js and eval-risk-model.js are development-only and stay out.
// 392 -> 395 (2026-07-30): ship server.json + glama.json + smithery.yaml so
// Glama/MCP registry installs receive explicit stdio start metadata
// (`npx -y thumbgate serve`) instead of guessing `npm start` (HTTP API).
// 395 -> 400 (2026-07-30): local embedding maintenance + hybrid ablation
// runtime/fixture plus document chunker + skill-pack dependencies now reachable
// from packaged document search; public retrieval proof, no private Core code.
// 400 -> 401 (2026-07-30): scripts/harness-tool-names.js. adapters/mcp/server-stdio.js require()s it during gate_check, so the published package throws without it. Pure lookup table mapping harness tool vocabularies to canonical gate names; no I/O, no Core imports.
// 401 -> 405 (2026-07-31): keep lockstep with package-boundary / public-core-boundary.
// CI pack measured 403 during secret-exfil coverage PR; headroom for security/runtime
// scripts already on the enforcement path (no intentional new private-Core surface).
// 408 -> 416 (2026-08-01): the measured package adds ten public runtime files
// for bounded evals, reranking, request budgets/quality tiers, and the fail-closed
// A+ evidence scorecard, including the npm-reachable slow feedback loop. Main
// packed 406 files; this branch packs exactly 416.
// Bumped 416 -> 418 (2026-08-02): universal claim evaluator runtime + claim
// verifier example config so agents can recheck factual claims against SQLite/FS/JSON.
// Bumped 418 -> 419 (2026-08-02): ship default config/gates/claim-verifiers.json
// so package-version factual claims recheck without a local override.
// Bumped 419 -> 421 (2026-08-02): ship scripts/financial-control-plane.js plus
// its crash-recoverable cross-process ledger lock so zero-budget, approval,
// reservation, settlement, and reconciliation controls execute from the public
// npm package instead of existing only in the repository. Both are runtime
// dependencies, contain no buyer state, and leave no package-count headroom.
// Bumped 421 -> 423 (2026-08-05): scripts/cli-progress.js + scripts/dashboard-limits.js
// for hosted-dashboard string-limit resilience and CLI progress UX. Public shell
// only; keep lockstep with package-boundary + public-core-boundary.
// Bumped 423 -> 424 (2026-08-09): public/founders.html Oceans-inspired $499 cash-path landing.
// Bumped 424 -> 431 (2026-08-10): WorkOS + Herdr + /peter partner landing + packaged prove scripts.
// 2026-08-10: +1 scripts/stealth-memory-injection-gate.js (MemGhost/WhisperBench
// durable-carrier pre-action defense — paper 2607.05189).
// 2026-08-11: +scripts/remote-feedback-capture.js (+ mcp-wiring-doctor if newly packed)
// for unattended RAG loop (hosted capture fallback + loud wiring doctor).
// 2026-08-11: +scripts/matryoshka-embedding.js hierarchical embedding tiers used by
// packaged RAG precision guardrails. Keep lockstep with package-boundary (435).
// 434 -> 436 (2026-08-11): Matryoshka embedding tiers support packaged RAG
// guardrails, and temporal decay supports packaged lesson retrieval.
// Exact measured artifact, no spare headroom.
// 436 -> 437 (2026-08-11): session-lease ships checkout collision protection
// in the installed Reliability Gateway. Exact measured artifact, no headroom.
// 442 -> 449
    // 449 -> 450 (2026-08-12): scripts/rag-embedding-identity.js — embedding identity ROI gate (Pete Johnson / SDS #1017)
// (terms/privacy/support/third-party-notices + CONTRIBUTING/THIRD_PARTY_NOTICES).
// 450 -> 452 (2026-08-12): Gurobi Optimization Engine (gurobi-optimizer.js +
// gurobi_optimizer.py) for MILP model routing and rule knapsack.
// 452 -> 453: mcp-session-handles
// 453 -> 454: agent-egress-policy
// 454 -> 455 (2026-08-13): scripts/budget-aware-gates-proof.js sales-safe Gurobi knapsack demo
// 455 -> 458: edotenv-rl-gateway + rsi-safety-hillclimb + research-agent-harness
// 458 -> 459: governance-difficulty-curriculum (EdotEnv harder-next-round transfer)
// 459 -> 460: provider-receipt-contract packaging on rebased receipt PR
// 471 -> 474 (2026-08-19): scripts/solver-parity.js + blog posts (keep-both)
// 474 -> 475 (2026-08-19): public/blog/no-llm-in-the-gate.html (+1 measured npm pack)
// 475 -> 476 (2026-08-19): scripts/rule-sprawl.js (+1 measured npm pack)
// 494 -> 495 (2026-08-20): scripts/hidden-entry-points.js (+1 measured npm pack)
// 495 -> 496 (2026-08-20): scripts/git-at-scale.js (+1 measured npm pack)
// 496 -> 497 (2026-08-20): config/gates/actor-critic-audit.json (+1 measured npm pack)
// 497 -> 499 (2026-08-20): config/gates/hermes-platform.json + config/gates/hermes-sync.json
// 499 -> 506 (2026-08-21): Future AGI adapter, evaluator, CLI bridge, guardrails gate, and learn article (+7)
// 506 -> 507 (2026-08-21): Five Walls governance gate, index-and-leaf engine, attribution summary, and learn article (+1)
// 507 -> 508 (2026-08-21): scripts/agent-action-inventory.js, the `thumbgate inventory` module (+1 measured npm pack).
//   Required: package.json#files enumerates scripts individually, so without the
//   entry `npx thumbgate inventory` throws MODULE_NOT_FOUND for npm installs.
// 508 -> 510 (2026-08-21): scripts/simatree-data-governance.js + the
//   simatree-data-governance.json gate manifest (+2 measured npm pack).
//   Lockstep with package-boundary + public-core-boundary.
// 510 -> 511 (2026-08-22): scripts/governance-conflict-audit.js, the
//   `thumbgate conflict-audit` module (+1 measured via npm pack --dry-run --json
//   entryCount). Required: package.json#files enumerates scripts individually,
//   so without the entry the subcommand throws MODULE_NOT_FOUND for npm installs.
//   Lockstep with package-boundary + public-core-boundary.
// 511 -> 512 (2026-08-25): public/yt.html, dedicated YouTube/CPC landing that
//   maps six business functions onto existing gates (FORMAT steal, not a SKU).
//   public-package-parity requires every public/*.html on the files allowlist.
// 512 -> 513 (2026-08-25): src/alert-noise-ledger.js (+1 measured npm pack).
// 513 -> 515 (2026-08-28): scripts/graphrag-retrieval.js + scripts/workflow-notebook.js.
// 517 -> 519 (2026-09-02): scripts/double-blind-eval-protocol.js (missing from files array since PR #3712).
// Public-shell runtime, not a Core feature: the packaged
// scripts/gates-engine.js requires it to suppress reminder lines it has
// already emitted this session.
// 519 -> 522 (2026-09-04): scripts/radware-threat-defense.js + learn page + config/gates/radware-threat-defense-2026.json (Bot Manager detect→challenge→block).
// 522 -> 521: unbundle public/learn/* (forbidden npm prefix).
// 521 → 522: scripts/nvidia-specdecode-al-doctor.js — NVIDIA AL/D
//            speculative-decoding doctor (speedup ≤ AL/(1+ρD)).
// 522 → 523: scripts/package-manager-honesty-doctor.js — InfoQ pnpm 12
//            lockfile/CI parity + switch checkpoint (stay on npm).
// 523 → 525: jit-harness-compose (#3768)
// 525 → 527: workspace-search-route (#3770)
// 527 → 529: intent-governed-execution CyberStrike FORMAT (#3771)
// 530 → 532: test-all.js + find-dormant-requires.js (#3703 successor)
// 532 → 534: allowlist-bridge-honesty.js + gitlab-sandbox-allowlist-not-trust skill
//            (GitLab 2026-09 allowlist-as-bridge FORMAT steal).
// 534 → 536: openui-catalog-compose-honesty.js + skill — OpenUI FORMAT steal
//            (catalog-compose-only, root-first, repair-before-claim; not @openuidev).
// 536 → 538: cobble-hot-store-split.js + skill — CobbleDB three-plane FORMAT
//            steal onto existing lesson rails (not RocksDB/YTsaurus).
// 538 → 540: token-shunt-honesty.js + skill — Spotify Portal/shunt FORMAT
//            (untargeted Read intercept; not shunt@portal).
// 540 → 542: a typed-questions script + skill (removed 2026-12-11, AGENT-3852)
//            noul/choice/score questions over PreToolUse state.
// 542 → 544: colab-compute-honesty.js + skill — Colab /signup CU honesty
//            (subscribe≠receipt; not a GPU SKU).
// 544 → 546: deeppattern-discipline-honesty.js + skill — DeepPattern
//            layer-check + evidence-closeout FORMAT (not AQG/DE).
// 546 → 548: ci-gha-buildkite-patterns.js + skill — Buildkite pipeline
//            FORMAT on GitHub Actions (not a Buildkite vendor).
// 548 → 549 (2026-09-18): src/integrations/ideabrowser-connector.js (#3823).
// 551 → 553: llm-obs-honesty.js + datadog-llm-obs-compare-not-clone skill (successor of #3885).
// 553 → 563 (2026-09-23): daily discoveries publishing engine + launchd installer + 3 skills + blog html (1.37.3).
// 563 → 565 (2026-09-28): scripts/halo-trace-optimizer.js + skill (HALO trace-to-fix FORMAT steal).
// 565 → 567 (2026-09-29): scripts/infoq-architect-honesty.js + skill (InfoQ architect honesty FORMAT steal).
// 567 → 568 (2026-09-29): public/blog/2026-09-28-pretool-secret-deny.html
// 570 → 572 (2026-10-01): scripts/salt-code-policy-honesty.js + skill (Salt Code 40-policy FORMAT steal).
// 572 → 573 (2026-10-01): public/blog/2026-10-01-model-distress-relief-seeking-firewall.html (Model Distress & Relief-Seeking Diode).
// 573 → 576 (2026-10-01): scripts/model-distress-doctor.js, scripts/model-distress-detector.js, .agents/skills/model-distress-governance/
// 576 → 580 (2026-10-01): scripts/tailscale-p2p-doctor.js, adapters/tailscale/ (TAILSCALE.md, config.toml, .mcp.json)
// 576 → 580 (2026-10-01): scripts/tailscale-p2p-doctor.js, adapters/tailscale/ (TAILSCALE.md, config.toml, .mcp.json)
// 580 → 582 (2026-10-02): public/onboarding.html (1-click multi-agent onboarding portal) + public/blog/2026-10-02-salt-code-honest-steal-40-guardrails.html (Salt Code 40-policy FORMAT steal)
// 582 → 583 (2026-09-30): scripts/rrsi-doctor.js (arXiv:2609.24972 agent harness self-improvement regularization).
// 583 → 589 (2026-10-01): public/blog/2026-10-01-aws-strands-harness-token-firewall.html, adapters/strands/ (middleware, md), scripts/strands-harness-doctor.js, .agents/skills/aws-strands-harness-not-clone/ + skills/aws-strands-harness-not-clone/
// 592 → 594 (2026-10-06): scripts/vulnerability-pre-action-diode.js + scripts/triage-savings-calculator.js (WHOOP / TNS vulnerability diode).
// 597 -> 599: scoped lesson graph runtime and its opt-in migration command.
// 599 -> 601 (2026-10-09): scripts/fiddler-control-plane-honesty.js + .agents/skills/fiddler-control-plane-honesty/
// 601 → 612 (2026-10-09): Strands Box diode/decider, gaming pages, ActiveSaddler, WinDbg, multi-harness, Third-Author, EmbeddingGemma (+11).
// 612 -> 619 (2026-10-12): three recovered command/skill pairs and session-interactivity.js (+7).
// 619 -> 621 (2026-10-13): scripts/omp-coordination-honesty.js + omp-coordination-honesty-not-clone skill (+2).
// 621 -> 622 (2026-10-13): scripts/harness-ceiling-doctor.js + harness-evolution-ceiling skill (+1 relative to omp clean pack).
// 622 -> 625 (2026-10-13): scripts/decisive-step-evaluator.js + scripts/decisive-step-doctor.js + decisive-step-evaluator skill (+3).
// 625 -> 633 (2026-10-13): restored .agents/skills/deeppattern-discipline-honesty-not-clone/ in package.json files (+1).
// 633 -> 655 (2026-10-26): public/install.md, carousel assets, and src/mcp/email-triage-server (+22 headroom).
// 655 -> 656 (2026-11-14): public/project-switcher.js for the project-scoped dashboard (+1).
// 656 -> 688 (2026-11-15): modules reachable from bin/cli.js were missing from the tarball
// (npx thumbgate gate-check threw Cannot find module); see tests/packed-cli-require-closure.test.js.
// 688 -> 690 (2026-11-16): statusline-human-counts.js and human-feedback.js. statusline.sh runs the first to count
// human, per-project thumbs; the second filters out automated entries. Both ship so the installed status line works.
// 692 -> 693 (2026-11-18): scripts/utm-source-summary.js (GET /v1/analytics/sources, utm_source report)
// 690 -> 692 (2026-11-18): scripts/checkout-human-gate.js (src/api/server.js requires it for the human-click checkout gate)
// and scripts/cap-hit-counter.js (scripts/auto-promote-gates.js requires it; it was missing from `files`).
// 693 -> 695 (2026-11-19): public/preview.html (free preview page) and public/js/connect-panel.js (connect panel, preview rules, safety score)
// 695 -> 696 (2026-11-19): scripts/first-block-upsell.js (required by scripts/gates-engine.js, first-block upgrade line)
// 696 -> 700 (2026-11-19): scripts/owner-telemetry.js, ops-log.js, ops-report.js and checkout-session-count.js
// (required by scripts/owner-admin.js and src/api/server.js; the 1.40.4 publish failed without them in `files`).
// 700 -> 704 (2026-11-24): scripts/owner-alerts.js (required by scripts/owner-admin.js), plus scripts/cost-meter.js
// (required by src/api/server.js), scripts/unit-economics.js and config/unit-costs.json for the owner console's unit economics (#5177).
// 704 -> 710 (2026-11-25): config/gates/profiles/private-owner.json and public/pilot.html (landed on main
// after 1.40.14), plus four runtime requires that were missing from `files`: scripts/recent-commands.js,
// scripts/lesson-effect.js, scripts/pilot-request.js, scripts/checkout-price-guard.js (#5194, changeset
// hooks-follow-latest).
// 712 -> 715 (2026-11-25): canary-gate.js, boundary-check.js, prompt-risk-lint.js (AGENT-3667 item J).
// 710 -> 711 (2026-11-25): config/gates/profiles/shared-tree.json, the opt-in shared-tree gate profile (bb6208a).
// 723 -> 724 (2026-11-25): scripts/clarity.js (Microsoft Clarity tag and owner-console export; changeset clarity-analytics).
// 724 -> 725 (2026-11-25): scripts/deploy-proof-gate.js, the default-on deploy-proof check behind claim-stop-check.
// 725 -> 726 (2026-11-25): public/udemy.html, the thumbgate.ai/udemy landing page (AGENT-3667).
// 726 -> 727 (2026-11-25): scripts/delete-equivalence.js, a learned delete also denies the same delete written in Python (AGENT-3667).
// 727 -> 728 (2026-11-25): scripts/send-gate.js (thumbs-down hold and chat send rules, PR 5213).
// 728 -> 729 (2026-11-25): src/api/security-headers.js (PR 5250); scripts/cursor-self-heal.js landed in 5252 at 728.
// 729 -> 730 (2026-11-25): public/host-matrix.html, the host enforcement matrix page (a1844d0).
// 730 -> 731 (2026-11-25): public/demo.html, the chaptered thumbgate.ai/demo walkthrough (PR 5271).
// 731 -> 732 (2026-11-25): scripts/assurance-report.js, the assurance-report CLI command.
// 732 -> 733 (2026-11-26): scripts/staged-secret-gate.js, the staged-secret commit gate (PR 5258).
// 733 -> 734 (2026-11-27): scripts/transcript-incident.js, the thumbed-down action and turns for DPO pairs (+1).
// 734 -> 735 (2026-11-27): scripts/data-control-report.js, the `thumbgate control` command (where data lives, what the usage ping sends).
// 735 -> 736 (2026-11-27): scripts/ga-tag.js, the GA4 funnel tag (page views everywhere, begin_checkout, purchase).
// 736 -> 738 (2026-11-27): scripts/cloud-rules-export.js (export-rules, whose bump landed only in package-boundary) and scripts/pii-scanner.js, which it requires (+2).
// 738 -> 740 (2026-11-27): scripts/skill-shell-gate.js and scripts/gate-check-core.js, the PreSkillShellCommand hook (PR 5331) (+2).
// 740 -> 741 (2026-11-27): scripts/decision-check.js, the `npx thumbgate decision-check` CLI command, public shell (PR 5343) (+1).
// 741 -> 742 (2026-11-28): scripts/self-improve.js, the `thumbgate improve` self-improvement cycle (+1).
// 742 -> 750 (2026-11-28): scripts/rule-mutation.js (#5358), adapters/claude-agent-sdk/{index.js,index.d.ts,bridge.js,thumbgate_agent_sdk.py,README.md} (#5359), scripts/verify-stop.js and scripts/ralph-init.js (#5360); public-shell adapters and hooks, kept in lockstep with package-boundary.
// 750 -> 751 (2026-11-28): scripts/hosted-feedback-sync.js, `thumbgate sync-hosted` (#5364), kept in lockstep with package-boundary.
// 751 -> 752 (2026-11-28): scripts/hook-coexistence-doctor.js, `thumbgate doctor` hook-coexistence warning (#5377), kept in lockstep with package-boundary.
// 752 -> 753 (2026-11-30): scripts/streamed-memory-scan.js, opt-in streamed lesson retrieval (#5394), kept in lockstep with package-boundary.
// 753 -> 755 (2026-11-30): scripts/person-approval.js and scripts/thumbs-up-pattern.js (field report fixes), kept in lockstep with package-boundary.
// 755 -> 756 (2026-12-01): scripts/unblock.js, the `thumbgate unblock` CLI (#5428).
// 756 -> 757 (2026-12-01): scripts/secret-allow.js, per-line secret-scan false-positive allow.
// 757 -> 758 (2026-12-01): scripts/proof-scorecard.js, the `thumbgate scorecard` CLI (9-bar proof that ThumbGate prevents repeat mistakes).
// 758 -> 761 (2026-12-01): scripts/lesson-to-check.js, warn-budget.js and feedback-store-registry.js: the proof-scorecard loop (backtested lesson checks, warn budget, all-projects counter).
// 761 -> 762 (2026-12-01): scripts/golden-examples.js, thumbs-ups saved as golden examples.
// 762 -> 764 (2026-12-01): scripts/slack-gate-alert.js (#5458) and scripts/pax-hook-gate.js (#5464) landed without a bump; recorded here.
// 764 -> 765 (2026-12-01): scripts/tool-result-defender.js (#5467) landed with a package-boundary bump only; recorded here.
// 765 -> 768 (2026-12-01): scripts/cloud-setup.js, social-post-check.js and teams-send-check.js (#5441) landed with a package-boundary bump only; recorded here.
// 768 -> 769 (2026-12-01): public/blog/downloads-are-not-users.html, lessons post (marketing).
// 769 -> 770 (2026-12-01): scripts/clairic-lesson-extract.js
// 770 -> 771 (2026-12-01): scripts/shell-text-scan.js, linear-time jq/settings scans for gates-engine (CodeQL ReDoS fix)
// 771 -> 772 (2026-12-01): scripts/block-report.js (`thumbgate blocks`), which landed without this bump.
// 772 -> 773 (2026-12-01): scripts/gate-satisfy.js ships for `thumbgate satisfy` (outbound-message-as-user evidence files).
// 773 -> 774 (2026-12-01): scripts/uninstall.js (`npx thumbgate uninstall`)
// 774 -> 776 (2026-12-02): scripts/seo-index-policy.js + config/seo-index-policy.json, required by src/api/server.js for noindex/sitemap policy (#5545), which landed without this bump.
// 776 -> 777 (2026-12-02): public/learn/gate-long-context-agents-subq-savant.html, learn page (marketing, #5576).
// 777 -> 780 (2026-12-02): adapters/claude-agent-sdk/memory-tool.js (#5574), scripts/compaction-carryover.js and
// scripts/lesson-drift.js (#5577), and scripts/long-context-rule-audit.js (#5571); bin/cli.js requires all three scripts. Measured 780.
// 780 -> 782 (2026-12-02): scripts/lesson-consolidate.js and scripts/session-search.js, public shell CLI commands.
// 783 -> 784 (2026-12-02): scripts/lesson-goldfish.js, `thumbgate lesson-goldfish` (public shell CLI).
// 849 -> 853 for scripts/action-labels.js and evals/corpus/{cases.jsonl,LICENSE,README.md} (#6461).
// scripts/risk-guard.js (#6476) fits the slot freed by removing agent-operations-planner.js (#6467).
const BASELINE_FILE_COUNT = 910; // +1 (2026-12-28): scripts/disk-hygiene.js, the ~/.thumbgate disk report and safe clean behind `doctor --disk/--clean` (measured 910 via npm pack --dry-run --json), kept in lockstep with package-boundary and public-core-boundary. // +1 (2026-12-28): src/api/github-release.js, verified GitHub release cache that src/api/server.js requires (measured 909 via npm pack --dry-run --json), kept in lockstep with package-boundary and public-core-boundary. // +1 (2026-12-26): scripts/thumb-progress.js (honest local feedback loop progress), kept in lockstep with the other two file-count ceilings. // +1 (2026-12-27): scripts/live-game.js, the "Try to get a bad command past it" live game API that src/api/server.js requires. // +2 (2026-12-26): scripts/permission-ask-grader.js and scripts/permission-request-log.js, the permission-ask grader and record-only prompt log. // +2 (2026-12-26): scripts/statusline-pulse.js and scripts/statusline-effects.js, optional colored/flashing status line thumbs. // +1 (2026-12-26): scripts/session-lessons.js. // +1 (2026-12-25): scripts/adr-check.js, `thumbgate adr-check`. // +1 (2026-12-25): public/install.ps1, the Windows installer served at thumbgate.ai/install.ps1 (PR 6908). // +1 (2026-12-25): theme.css and theme.js light/dark switch. // +2 (2026-12-25): public/play-preview.webp and play-preview-still.png, the homepage gameplay preview. // // +1 (2026-12-25): src/api/password-auth.js, email and password accounts that src/api/server.js requires. //  +2 (2026-12-25): integrations/tool-inventory-gate profile and README, so the installed plugin holds the file users are told to enable. // 887 -> 891 (2026-12-24): public/play.html, play-og.png and the two play-characters files (the plain-language game). // 886 -> 887 (2026-12-24): scripts/complimentary-pro.js, the owner-named complimentary Pro grant that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary. // 885 -> 886 (2026-12-23): scripts/store-query.js, the hosted child process for search, lesson search, the DPO export and the project list that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary. // 884 -> 885 (2026-12-23): scripts/live-dashboard.js, the hosted dashboard's child process that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary. // 883 -> 884 (2026-12-23): scripts/google-agent-hooks.js, the Gemini CLI and Antigravity payload adapter that gate-check requires. // 882 -> 883 (2026-12-22): public/for-business.html, the plain-English page for owners. // 880 -> 882 (2026-12-22): config/dnc-domain-hashes.json plus scripts/contact-guard.js, the contact guard (`thumbgate contacts`, required by gates-engine), kept in lockstep with the other two file-count ceilings. // 877 -> 879 (2026-12-22): scripts/metrics-real.js and scripts/child-job.js, the public metrics computation and the hosted child process that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary. // 875 -> 877 (2026-12-22): scripts/kiro-hook-gate.js and scripts/kiro-thumbs-loop.js, the Kiro hooks (`thumbgate kiro-gate`, `kiro-capture`), kept in lockstep with package-boundary and public-core-boundary. // 874 -> 875 (2026-12-22): scripts/license-refresh.js, signed Pro token refresh client, kept in lockstep with package-boundary and public-core-boundary. // 873 -> 874 (2026-12-22): scripts/license-file.js, signed Pro license helper (docs/designs/2026-12-22-signed-pro-keys-phase1.md), kept in lockstep with package-boundary and public-core-boundary. // 872 -> 873 (2026-12-21): scripts/lesson-export.js, the lesson export bundle and its hosted child process that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary; 871 -> 872 (2026-12-21): scripts/billing-summary-worker.js, the hosted billing summary child process that src/api/server.js requires, kept in lockstep with package-boundary and public-core-boundary; 870 -> 871 (2026-12-21): scripts/rule-replay-auditor.js, the default-off replay audit that auto-promote-gates requires, kept in lockstep with package-boundary and public-core-boundary. // 869 -> 870 (2026-12-20): scripts/first-run-report.js, `thumbgate scan` (public shell CLI), kept in lockstep with package-boundary and public-core-boundary. // 867 -> 869 (2026-12-18): +2 for public/entire.html and public/blog/2026-12-18-entire-self-serve-plugin.html, kept in lockstep with package-boundary and public-core-boundary. // 853 -> 854 (2026-12-17): scripts/fire-test-probe.js, `thumbgate doctor --fire-test`. // 848 -> 849 (2026-12-15): a shipped file from #6423/#6425 landed without this bump; measured 849. // 847 -> 848 (2026-12-15): scripts/mcp-pin.js, MCP tool pinning required by security-baseline (#6405, PR 6413). // 846 -> 847 (2026-12-15): scripts/security-baseline.js, the default security baseline (#6344). // 845 -> 846 (2026-12-15): public/learn/chatbot-builders-sdk.html. // 843 -> 845 (2026-12-15): adapters/chatbot/index.js and README.md, SDK for chatbot builders. // 842 -> 843 (2026-12-10): public/learn/ai-coding-agent-autonomy-levels-thumbgate-setup.html. // 840 -> 842 (2026-12-10): two InfoQ learn pages (benchmark, developer-side gate). // // 839 -> 840 (2026-12-10): public/learn/infoq-agent-guardrail-ideas-checked.html. // // 837 -> 839 (2026-12-09): scripts/source-fetch-evidence.js and the Glintbase case-study learn page. // 836 -> 837 (2026-12-09): #5995 and #5996 each raised 835 -> 836 independently; main holds both files (markdown-pages.js, rule-share.js). // 835 -> 836 (2026-12-09): scripts/rule-share.js, `thumbgate share-rules` (git-based rule sharing). // 834 -> 835 (2026-12-09): public/how-it-works.html, the engineer explainer (hooks, MCP, data, where it runs). // 833 -> 834 (2026-12-09): scripts/block-proposals.js (block proposal for a repeated lesson), required by capture. // 831 -> 833 (2026-12-09): scripts/capture-budget.js (hook time budget) and scripts/feedback-actor.js (who gave a thumb), both required by the CLI hooks. // 830 -> 831 (2026-12-09): a file landed on main without a bump; CI measured 831. // 829 -> 830 (2026-12-09): scripts/read-only-calls.js (read-only call checks for the memory guard). // 828 -> 829 (2026-12-08): scripts/aer1-receipts.js, `thumbgate receipts aer1` (AER-1 export, public shell CLI). // 824 -> 827 (2026-12-08): scripts/session-key.js (per-session key for the warn and lesson budgets). // 823 -> 824 (2026-12-08): another script landed on main without a bump, CI measured 824. // 822 -> 823 (2026-12-08): scripts/runtime-copies.js (copies report for doctor). // 821 -> 822 (2026-12-08): scripts/claims.js (CLI warn/deny and Free/Pro words, drift-tested). // 820 -> 821 (2026-12-08): a file landed on main with #5913/#5914 without a bump; CI measured 821. // 818 -> 820 (2026-12-08): scripts/ai-referrer.js and scripts/ga-measurement-protocol.js landed on main without a bump; CI measured 820. // 817 -> 818 (2026-12-08): scripts/crypto-inventory.js, report-only `thumbgate crypto-inventory` (#5894), which landed without this bump. // 816 -> 817 (2026-12-07): public/learn/anthropic-agent-playbook-where-gates-fit.html, learn page. // 815 -> 816 (2026-12-07): public/learn/anthropic-agent-playbook-where-gates-fit.html, learn page. // 814 -> 815 (2026-12-07): public/learn/approval-gates-agent-sdk-mastra.html, learn page for Agent SDK and Mastra builders. // 812 -> 814 (2026-12-07): scripts/freehand-hook-gate.js and adapters/freehand/README.md, the Freehand pre_bash hook (+2). // 810 -> 811 (2026-12-07): scripts/git-hook-installer.js, shipped because the plugin hooks load it via cloud-setup. // 809 -> 810 (2026-12-07): scripts/lesson-forget.js, `thumbgate forget`. // 807 -> 809 (2026-12-07): scripts/command-family.js (#5786) and one more script that landed on main without a bump; CI measured 809. //// 806 -> 807 (2026-12-07): scripts/command-family.js (#5786, learned rules match reworded commands), which landed without this bump. //805 -> 806 (2026-12-06): scripts/nemotron-infer.js, `thumbgate nemotron` (public shell CLI). //804 -> 805 (2026-12-05): scripts/brief.js, `thumbgate brief` (public shell CLI). //803 -> 804 (2026-12-05): scripts/recap.js, `thumbgate recap` (public shell CLI, #5728), which landed without this bump. // 801 -> 803 (2026-12-04): scripts/read-only-fast-path.js and scripts/block-log.js, required by the CLI gate-check (#5702), which landed without this bump. // 800 -> 801 (2026-12-03): scripts/linear-coding-tool.js, `thumbgate linear` (Linear Work on issue custom script, public shell). // 799 -> 800 (2026-12-03): scripts/cloud-metadata-check.js (warn-only metadata check, gates-engine). // 798 -> 799 (2026-12-03): public/setup-prompt.md. // 796 -> 798 (2026-12-03): adapters/mastra/index.js + README.md, Mastra processor. // 795 -> 796 (2026-12-03): scripts/raw-log.js, `thumbgate log`. // 794 -> 795 (2026-12-03): scripts/lesson-wiki.js, `thumbgate wiki`. // 793 -> 794 (2026-12-02): scripts/context-budget.js (#5629), bumped in package-boundary but not here. // 792 -> 793 (2026-12-02): scripts/runtime-delegate.js (#5628), landed without this bump. // 791 -> 792 (2026-12-02): scripts/block-proofs.js, `thumbgate prove-blocks` (report-only, public shell). // 790 -> 791 (2026-12-02): scripts/recovery-pairs.js (`thumbgate recovery`, export-dpo --include-recovery, #5618). // 789 -> 790 (2026-12-02): scripts/lesson-goldfish-model.js, `thumbgate lesson-goldfish --fresh-model` (opt-in, public shell). // 788 -> 789 (2026-12-02): scripts/memory-export.js (`thumbgate memory-export`). // 787 -> 788 (2026-12-02): scripts/secret-approve-once.js (secret gate approve-once, hook layer). // 786 -> 787 (2026-12-02): scripts/auto-mode-doctor.js, `thumbgate doctor` auto mode check (#5595, public shell). // 784 -> 786 (2026-12-02): scripts/risk-register.js + config/risk-tolerance.json (#5592). // 782 -> 783 (2026-12-02): scripts/action-lesson-filter.js, landed on main without this bump.
function readBundleSnapshot() {
  const repoRoot = path.resolve(__dirname, '..');
  const stdout = execSync('npm pack --dry-run --json', {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return { fileCount: entry.entryCount, unpackedSize: entry.unpackedSize, name: entry.name };
}

test('public npm bundle file count stays at or below the 2026-05-18 audit baseline', () => {
  const ceiling = Number(process.env.THUMBGATE_BUNDLE_RATCHET_BASELINE || BASELINE_FILE_COUNT);
  const snapshot = readBundleSnapshot();
  assert.ok(
    snapshot.fileCount <= ceiling,
    `public npm bundle has ${snapshot.fileCount} files (ceiling ${ceiling}). ` +
      `Either remove files from package.json:files OR raise BASELINE_FILE_COUNT in this test ` +
      `with a CHANGELOG note explaining what was added and why.`
  );
});

test('bundle includes the canonical entrypoints (sanity check that the snapshot is real)', () => {
  const snapshot = readBundleSnapshot();
  assert.equal(snapshot.name, 'thumbgate');
  assert.ok(snapshot.fileCount > 0);
  assert.ok(snapshot.unpackedSize > 0);
});
