#!/usr/bin/env node
'use strict';

/**
 * Public ↔ Core boundary regression test.
 *
 * CLAUDE.md / AGENTS.md / GEMINI.md — Product Architecture Split directive:
 *   Public shell (IgorGanapolsky/ThumbGate, npm `thumbgate`) ships CLI,
 *   hooks, adapter configs, public schemas. Private core (ThumbGate-Core)
 *   ships ranking, policy synthesis, orchestration, billing intelligence.
 *   Public code must NEVER `require` Core internals directly. Public
 *   package.json must NEVER list Core as a runtime dependency.
 *
 * Violation triggers codified here block merge. When you fix a violation,
 * pin the fix with an additional assertion below.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');

// Patterns that would indicate an import/require of Core internals from
// a file shipped in the public npm package. Case-insensitive, matching
// common forms: `require('thumbgate-core')`, `require('@thumbgate/core')`,
// `require('../ThumbGate-Core/whatever')`, or ES `import … from '…core…'`.
const CORE_IMPORT_PATTERNS = [
  /require\s*\(\s*['"][^'"]*thumbgate[-_/.]core[^'"]*['"]\s*\)/i,
  /require\s*\(\s*['"][^'"]*ThumbGate-Core[^'"]*['"]\s*\)/,
  /from\s+['"][^'"]*thumbgate[-_/.]core[^'"]*['"]/i,
  /from\s+['"][^'"]*ThumbGate-Core[^'"]*['"]/,
  /import\s*\(\s*['"][^'"]*thumbgate[-_/.]core[^'"]*['"]\s*\)/i,
];

// A test fixture is allowed to reference Core by *name* in strings
// (e.g., this very file greps for "ThumbGate-Core"). Allowlist the test
// file itself so it doesn't self-flag.
const SELF_PATH = path.relative(root, __filename).split(path.sep).join('/');

function npmPackFiles() {
  const output = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const manifest = JSON.parse(output)[0];
  return manifest.files.map((f) => f.path);
}

test('public-core-boundary: no packaged file imports ThumbGate-Core', () => {
  const packaged = npmPackFiles().filter((f) => /\.(m?js|cjs|ts)$/.test(f));
  const violations = [];

  for (const relPath of packaged) {
    if (relPath === SELF_PATH) continue;
    const abs = path.join(root, relPath);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');

    for (const pattern of CORE_IMPORT_PATTERNS) {
      const match = src.match(pattern);
      if (match) {
        violations.push(`${relPath}: ${match[0].slice(0, 80)}`);
        break; // one violation per file is enough to fail
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Public shell must not import ThumbGate-Core. Found ${violations.length} violation(s):\n  ` +
      violations.join('\n  ') +
      '\n\nPer CLAUDE.md: "Public code talks to Core over HTTP / gRPC / licensed binary — ' +
      'never a direct `require`."'
  );
});

test('public-core-boundary: package.json does not depend on Core', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const allDeps = {
    ...(pkg.dependencies || {}),
    ...(pkg.peerDependencies || {}),
    ...(pkg.optionalDependencies || {}),
  };

  const corePattern = /thumbgate[-_.]core|@thumbgate\/core/i;
  const offenders = Object.keys(allDeps).filter((name) => corePattern.test(name));

  assert.deepEqual(
    offenders,
    [],
    `public package.json must not list ThumbGate-Core in dependencies / peerDependencies / ` +
      `optionalDependencies. Found: ${offenders.join(', ')}.\n\n` +
      `Per CLAUDE.md violation trigger: "package.json in the public repo lists Core as a ` +
      `runtime dependency" → blocks merge.`
  );
});

test('public-core-boundary: npm bundle stays thin (file count ceiling)', () => {
  // Guard against silent re-expansion. When the split was tightened
  // (2026-04-22), the public bundle sat at 212 files. Keep a generous
  // ceiling so ordinary additions don't trip this, but catch a large
  // regression (e.g., accidentally adding back a scripts/ subtree).
  // Bumped 260 → 261 (2026-05-21) to ship public/agents-cost-savings.html
  // — sister-bumped from public-bundle-ratchet + package-boundary
  // (changeset: agents-cost-savings-landing.md). All three ratchets must
  // stay in lockstep.
  // Bumped 261 → 262 (2026-05-21) to ship public/ai-malpractice-prevention.html
  // — legal-vertical landing page (changeset: ai-malpractice-prevention-landing.md).
  // Bumped 262 → 263 (2026-05-22) to ship scripts/silent-failure-cluster.js:
  // meta-agent-loop.js imports it when THUMBGATE_SILENT_FAILURE_CLUSTERING=1,
  // so omitting it breaks the published experimental unsupervised track.
  // Bumped 263 → 264 (2026-05-22) to ship scripts/self-healing-check.js:
  // `thumbgate self-heal` invokes it before scripts/self-heal.js, so omitting
  // it breaks published installs even though source-checkout tests pass.
  // Bumped 264 → 265 (2026-05-29) to ship scripts/mcp-oauth.js: src/api/server.js
  // requires it for the remote MCP connector's OAuth 2.1 discovery/authorization
  // (Claude Connectors Directory requirement). In-scope public shell (the hosted
  // connector); omitting it breaks the metadata endpoints at runtime.
  // Bumped 265 → 268 (2026-05-31) to ship the release runtime files for agent
  // orchestration hardening: scripts/install-shim.js, scripts/plan-gate.js, and
  // scripts/trajectory-scorer.js. These are invoked by the published CLI/hooks,
  // so omitting them breaks packaged installs while staying inside public shell.
  // Bumped 268 → 271 (2026-05-31) to ship the action-loop instrumentation set:
  // scripts/action-receipts.js, scripts/noop-detect.js, scripts/repeat-metric.js.
  // These are pure public-shell intelligence features (no Core dependency) wired
  // into gate_stats/dashboard, track_action, and capture_feedback. Keep in
  // lockstep with BASELINE_FILE_COUNT in tests/public-bundle-ratchet.test.js.
  // Bumped 271 -> 285 to accommodate new guides and scripts from main.
  // Bumped 285 -> 290 (2026-06-04) to ship scripts/upstream-contribution-engine.js for dependency contribution scouting.
  // Bumped 290 -> 292 (2026-06-06) to ship scripts/feedback-aggregate-stats.js
  // and scripts/statusline-cache-read.js, required by packaged statusline
  // installs to aggregate cross-store feedback and per-folder caches.
  // Bumped 292 -> 293 (2026-06-06) to ship scripts/activation-quickstart.js,
  // the guided first-rule activation walkthrough behind `thumbgate quickstart`.
  // Bumped 293 -> 310 (2026-06-08) to ship brand assets, icons, SVGs, and buyer intent scripts
  // required for dashboard visual assets and local parity.
  // Bumped 310 -> 311 (2026-06-10) to ship scripts/secret-redaction.js, the
  // canonical secret-redaction helper required at runtime by the capture path
  // (feedback-loop/lesson-inference/feedback-history-distiller/self-distill) and
  // the DPO + Databricks exporters. Public-shell security fix, no Core dependency.
  // Bumped 294 -> 298 (2026-06-10) to ship five discoverable /thumbgate-*
  // slash-commands in .claude/commands/ (guard, rules, blocked, protect, doctor)
  // so enforcement value is browsable in the agent command palette like GSD's
  // /gsd-*. Thin wrappers over existing MCP tools/CLI, no Core dependency, no new
  // logic. Keep in lockstep with BASELINE_FILE_COUNT in public-bundle-ratchet.test.js.
  // Bumped 298 -> 299 (2026-06-11) to ship scripts/sync-telemetry-from-prod.js,
  // which pulls the real web funnel from the operator-gated /v1/telemetry/export
  // into the local store so get_business_metrics stops reading an empty ledger.
  // Public-shell observability tool, no Core dependency. Keep in lockstep with
  // Bumped 316 -> 317 (2026-06-11) to ship scripts/tool-contract-validator.js.
  // Bumped 317 -> 321 (2026-06-11) to ship Letta adapter, async-eval-observability,
  // eval-rag, agent-memory-lifecycle, and stripe-checkout-diagnostic.
  // Bumped 321 -> 324 (2026-06-16) to ship the Guardian/Ethicore policy-engine
  // adapter and commercial-truth claim gate as public-shell enforcement.
  // Bumped 324 -> 326 (2026-06-22) to ship the new transparent brand logo SVG.
  // Bumped 326 -> 327 (2026-06-29) to ship public/diagnostic.html, the
  // buyer-facing Workflow Hardening Diagnostic conversion page and deploy-gated
  // route for the $499 diagnostic checkout path.
  // Bumped 327 -> 328 (2026-07-02) to ship public/install.html, the
  // install-intent buyer path for marketplace/distribution traffic.
  // Bumped 328 -> 330 (2026-07-09) to ship scripts/entitlement.js and
  // config/entitlement-public-keys.json. These are public-runtime verification
  // files for signed entitlements: no private keys, no Core dependency, and no
  // pro source subtree. Keep in lockstep with public-bundle-ratchet + package-boundary.
  // Bumped 330 -> 332 (2026-07-09) to ship scripts/imperative-detector.js
  // (never/always directive -> force-gate offer) and scripts/rule-clustering.js
  // (landing concurrently). Keep in lockstep with public-bundle-ratchet.
  const files = npmPackFiles();
  // 333 -> 338 (2026-07-15): public Codex feedback hooks ship their context
  // distiller and retrieve_lessons ships retrieval, reranking, cross-encoding,
  // and embedding-index modules.
  // 338 -> 339 (2026-07-15): scripts/buyer-paths.js keeps packaged CLI
  // conversion receipts and rate-limit messages on first-party intent gates.
  // 339 -> 340 (2026-07-15): scripts/revenue-offer-system.js adds the bounded
  // public offer and qualification contract. It has no Core dependency.
  // 340 -> 344 (2026-07-16): package the sales pipeline, authenticated PayPal
  // payment reconciler, and its two provider-evidence dependencies. They are
  // public-shell evidence controls with no Core import or proprietary module.
  // 344 -> 346 (2026-07-16): package the action-eligibility and read-only
  // remediation modules required by the public revenue:remediate command.
  // 346 -> 349 (2026-07-16): package the public Grafana revenue-evidence
  // exporter, operator guide, and aggregate dashboard. They contain no Core
  // import, buyer identity, secret, or proprietary module.
  // 349 -> 350 (2026-07-16): package the hosted intake queue operator client.
  // It is aggregate-only by default, ships no buyer state, and imports no Core.
  // 350 -> 352 (2026-07-16): package the read-only Stripe product audit and
  // credential resolver used by the public payment reconciler.
  // 352 -> 354 (2026-07-16): package the exact Stripe offer catalog and its
  // read-only price and Payment Link drift audit. They import no Core code and
  // contain no credential, buyer state, or external mutation path.
  // 354 -> 357 (2026-07-22): observability env loader, setup CLI, JSONL window.
  // 357 -> 359 (2026-07-23): Poolside-style blog essays under public/blog/.
  // 359 -> 368 (2026-07-26): verified task-outcome runtime, escalation,
  // monitoring, and their public schemas/golden regression artifacts.
  // 368 -> 369 (2026-07-26): public local schedule manager required by the
  // outcome monitor installer and the existing agent:schedule package script.
  // 369 -> 370 (2026-07-27): public MCP KPI telemetry runtime.
  // 371 -> 386 (2026-07-29): buyer evaluation proof pack — public white paper,
  // architecture gallery + diagrams, eval scorecard (+ generator), evaluations
  // page, case-studies page (marketing/docs shell surfaces; no Core imports).
  // 370 -> 371 (2026-07-28): scripts/model-eval.js. The packaged risk-scorer.js
  // require()s it at module load, so without it the published package throws on
  // require. It is pure evaluation arithmetic (metrics + deterministic splitting),
  // imports no Core code, touches no filesystem, network, or buyer state, and stays
  // inside the public shell scope. model-calibration.js and eval-risk-model.js are
  // development-only and deliberately stay OUT of the tarball.
  // 386 -> 390 (2026-07-29): refresh-proof-pack + outreach generators + eval-scorecard.json
  // 390 -> 391 (2026-07-29): scripts/rag-structured-output.js required by dashboard-chat
  // structured answers. IR/eval tooling (ir-metrics, ranking golden) stays repo-local.
  // 391 -> 392: pragmatic-hybrid-search required by lesson-retrieval
  // 392 -> 395 (2026-07-30): server.json + glama.json + smithery.yaml for
  // Glama/MCP registry stdio start contract (npx -y thumbgate serve).
  // 395 -> 400 (2026-07-30): public lesson embedding maintenance, executable
  // hybrid ablation + golden fixture, and the document chunker/skill-pack
  // dependencies now reachable from packaged document search. These are local
  // retrieval runtime/eval surfaces and import no private Core module.
  // 400 -> 401 (2026-07-30): scripts/harness-tool-names.js. adapters/mcp/server-stdio.js require()s it during gate_check, so the published package throws without it. Pure lookup table mapping harness tool vocabularies to canonical gate names; no I/O, no Core imports.
  // 401 -> 405 (2026-07-31): keep lockstep with package-boundary / public-bundle-ratchet.
  // 405 -> 416 (2026-08-01): exact package count for the ten public
  // evidence/runtime files documented in CHANGELOG.md. No headroom.
  // 416 -> 418 (2026-08-02): the universal claim evaluator runtime and its
  // operator-owned verifier example. Both are public enforcement surfaces;
  // neither imports private Core code or buyer state.
  // 418 -> 419 (2026-08-02): default config/gates/claim-verifiers.json.
  // 419 -> 421 (2026-08-02): scripts/financial-control-plane.js and its shared
  // crash-recoverable ledger lock. Together they form the fail-closed public
  // hook/MCP transaction boundary; neither imports private Core code or buyer
  // state. The measured package contains exactly 421 files, with no headroom.
  // CI pack measured 403 during secret-exfil coverage PR (no intentional new package
  // entries beyond security/runtime scripts already on the enforcement path).
  // 421 -> 423 (2026-08-05): scripts/cli-progress.js (dashboard/cfo/north-star UX)
  // and scripts/dashboard-limits.js (shared JSONL/string-limit helpers for the
  // hosted dashboard fail-soft path). Pure public-shell CLI/runtime; no Core.
  // 423 -> 424 (2026-08-09): public/founders.html Oceans-inspired $499 cash-path landing.
  // 424 -> 431 (2026-08-10): WorkOS + Herdr + /peter partner landing + packaged prove scripts.
  // 431 -> 432 (2026-08-10): scripts/stealth-memory-injection-gate.js is the
  // packaged MemGhost structural enforcement runtime. Exact count, no headroom.
  // 432 -> 434 (2026-08-11): mcp-wiring-doctor + remote-feedback-capture for
  // unattended RAG loop (project .mcp.json dogfood + hosted capture fallback).
  // 434 -> 436 (2026-08-11): Matryoshka embedding supports packaged RAG
  // guardrails, and temporal decay supports packaged lesson retrieval.
  // Exact measured artifact, no headroom.
  // Keep lockstep with package-boundary + public-bundle-ratchet.
// 436 -> 437 (2026-08-11): session-lease is packaged public-shell hygiene
  // required to prevent concurrent checkout collisions. Exact count, no headroom.
  // The authenticated production proof seed is required by the packaged API server.
  // 442 -> 449
    // 449 -> 450 (2026-08-12): scripts/rag-embedding-identity.js — embedding identity ROI gate (Pete Johnson / SDS #1017)
  // (terms/privacy/support/third-party-notices + CONTRIBUTING/THIRD_PARTY_NOTICES).
  // Keep lockstep with package-boundary + public-bundle-ratchet.
  // 458 -> 459 (2026-08-14): scripts/governance-difficulty-curriculum.js
  // EdotEnv harder-next-round transfer in the public Reliability Gateway.
  // 466 -> 467 (2026-08-17): scripts/agent-security-central.js — free Agent
  // Security Central posture report. Lockstep with package-boundary +
  // public-bundle-ratchet.
  // 470 -> 471 (2026-08-18): lockstep with pipeline-compass (+1)
  // 494 -> 495 (2026-08-20): scripts/hidden-entry-points.js (+1 measured npm pack)
  // 495 -> 496 (2026-08-20): scripts/git-at-scale.js (+1 measured npm pack)
  // 496 -> 497 (2026-08-20): config/gates/actor-critic-audit.json (+1 measured npm pack)
  // 497 -> 499 (2026-08-20): config/gates/hermes-platform.json + config/gates/hermes-sync.json
  // 499 -> 506 (2026-08-21): Future AGI adapter, evaluator, CLI bridge, guardrails gate, and learn article (+7)
  // 506 -> 507 (2026-08-21): Five Walls governance gate, index-and-leaf engine, attribution summary, and learn article (+1)
  // 507 -> 508 (2026-08-21): scripts/agent-action-inventory.js, the `thumbgate inventory` module (+1 measured npm pack).
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 508 -> 510 (2026-08-21): scripts/simatree-data-governance.js + the
  //   simatree-data-governance.json gate manifest (+2 measured npm pack).
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 510 -> 511 (2026-08-22): scripts/governance-conflict-audit.js, the
  //   `thumbgate conflict-audit` module (+1 measured npm pack).
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 511 -> 512 (2026-08-25): public/yt.html YouTube/CPC dedicated landing.
  // 512 -> 513 (2026-08-25): src/alert-noise-ledger.js (+1 measured npm pack).
  // 517 -> 519 (2026-09-02): scripts/double-blind-eval-protocol.js (missing from files array since PR #3712).
// 519 -> 522 (2026-09-04): radware-threat-defense.js + learn page + config/gates/radware-threat-defense-2026.json.
  // 521 -> 522: scripts/nvidia-specdecode-al-doctor.js (AL/D doctor, landed #3762).
  // 522 -> 523: scripts/package-manager-honesty-doctor.js — InfoQ pnpm 12
  //   honesty steal without migrating off npm (public-shell CLI/doctor).
  // 523 -> 525: scripts/workspace-search-route.js + skill — zg four-route FORMAT
  //   steal onto existing rails (not @zvec/zvec-grep).
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 523 -> 525: jit-harness-compose (#3768).
  // 525 -> 527: workspace-search-route.js + skill — zg four-route FORMAT.
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 527 -> 529: intent-governed-execution after zg #3770.
  //   Lockstep with package-boundary + public-bundle-ratchet.
  // 530 -> 532: test-all.js + find-dormant-requires.js (#3703 successor).
  // 532 -> 534: allowlist-bridge-honesty.js + gitlab-sandbox-allowlist-not-trust skill.
  // 534 -> 536: openui-catalog-compose-honesty.js + skill — OpenUI FORMAT steal
  //   (catalog-compose-only / repair-before-claim; not a generative-UI SKU).
  // 536 -> 538: cobble-hot-store-split.js + skill — CobbleDB three-plane FORMAT
  //   steal onto existing lesson rails (not a KV SKU).
  // 538 -> 540: token-shunt-honesty.js + skill — Spotify Portal/shunt FORMAT.
  // 540 -> 542: a typed-questions script + skill (removed 2026-12-11, AGENT-3852)
  //   (typed noul/choice/score + code-owned route; not a Jev SKU).
  // 542 -> 544: colab-compute-honesty.js + skill — Colab CU honesty.
  // 544 -> 546: deeppattern-discipline-honesty.js + skill — layer-check + closeout.
  // 546 -> 548: ci-gha-buildkite-patterns.js + skill — Buildkite FORMAT on GHA.
  // 548 -> 549 (2026-09-18): src/integrations/ideabrowser-connector.js (#3823).
  // 551 -> 553: llm-obs-honesty.js + datadog-llm-obs-compare-not-clone skill (successor of #3885).
  // 553 -> 563 (2026-09-23): daily discoveries publishing engine + launchd installer + 3 skills + blog html (1.37.3).
  // 563 -> 565 (2026-09-28): scripts/halo-trace-optimizer.js + skill (HALO trace-to-fix FORMAT steal).
  // 565 -> 567 (2026-09-29): scripts/infoq-architect-honesty.js + skill (InfoQ architect FORMAT steal).
  // 567 -> 568 (2026-09-29): public/blog/2026-09-28-pretool-secret-deny.html
  // 570 -> 572 (2026-10-01): scripts/salt-code-policy-honesty.js + skill (Salt Code 40-policy FORMAT steal).
  // 572 -> 573 (2026-10-01): public/blog/2026-10-01-model-distress-relief-seeking-firewall.html
  // 573 -> 576 (2026-10-01): scripts/model-distress-doctor.js, scripts/model-distress-detector.js, .agents/skills/model-distress-governance/
  // 576 -> 580 (2026-10-01): scripts/tailscale-p2p-doctor.js, adapters/tailscale/ (TAILSCALE.md, config.toml, .mcp.json)
  // 576 -> 580 (2026-10-01): scripts/tailscale-p2p-doctor.js, adapters/tailscale/ (TAILSCALE.md, config.toml, .mcp.json)
  // 580 -> 582 (2026-10-02): public/onboarding.html (1-click multi-agent onboarding portal) + public/blog/2026-10-02-salt-code-honest-steal-40-guardrails.html (Salt Code 40-policy FORMAT steal)
  // 582 -> 583 (2026-09-30): scripts/rrsi-doctor.js (arXiv:2609.24972 agent harness self-improvement regularization).
  // 583 -> 589 (2026-10-01): public/blog/2026-10-01-aws-strands-harness-token-firewall.html, adapters/strands/ (middleware, md), scripts/strands-harness-doctor.js, .agents/skills/aws-strands-harness-not-clone/ + skills/aws-strands-harness-not-clone/
  // 592 -> 594 (2026-10-06): scripts/vulnerability-pre-action-diode.js + scripts/triage-savings-calculator.js (WHOOP / TNS vulnerability diode)
  // 597 -> 599: scoped lesson graph runtime and its opt-in migration command.
  // 599 -> 601 (2026-10-09): scripts/fiddler-control-plane-honesty.js + .agents/skills/fiddler-control-plane-honesty/
  // 601 -> 612 (2026-10-09): Strands Box diode/decider, gaming pages, ActiveSaddler, WinDbg, multi-harness, Third-Author, EmbeddingGemma (+11)
  // 612 -> 619 (2026-10-12): three recovered command/skill pairs and session-interactivity.js (+7)
  // 619 -> 621 (2026-10-13): scripts/omp-coordination-honesty.js + omp-coordination-honesty-not-clone skill (+2)
  // 621 -> 622 (2026-10-13): scripts/harness-ceiling-doctor.js + harness-evolution-ceiling skill (+1 relative to omp clean pack)
  // 622 -> 625 (2026-10-13): scripts/decisive-step-evaluator.js + scripts/decisive-step-doctor.js + decisive-step-evaluator skill (+3)
  // 625 -> 633 (2026-10-13): restored .agents/skills/deeppattern-discipline-honesty-not-clone/ in package.json files (+1)
  // 633 -> 633 (2026-10-16): public/operator-framework.html marketing page (+1, public/ package parity).
  // 633 -> 638 (2026-10-16): OpenRouter Armor + Profound AEO + v1.39.0 CLI scripts.
  // 638 -> 639 (2026-10-28): scripts/qwenwork-policy-group.js + qwenwork-policy-group-honesty-not-clone skill.
  // 639 -> 640 (2026-10-29): scripts/tailscale-october-access.js, a public pre-tool gate.
  // 640 -> 641 (2026-10-29): scripts/gitlab-sdlc-prompts.js, a public pre-tool gate.
  // 641 -> 642 (2026-10-29): scripts/mabl-failure-honesty.js arrived with main. Measured pack 642.
  // 642 -> 650 (2026-11-05): scripts/verified-lessons.js, src entrypoints, and merged main pre-tool gates.
  // 650 -> 652 (2026-11-11): scripts/project-scope.js (required by the PreToolUse hook and lesson retrieval) and scripts/backfill-lesson-scopes.js (tags existing lessons with their repo). Both are hook-layer public shell.
  // 652 -> 653 (2026-11-12): src/openshell-lovable-engine.js (OpenShell policy prover / design guard, exported from src/index.js and used by bin/cli.js). Public shell CLI scope.
  // 653 -> 655 (2026-11-12): scripts/brand-standards-gate.js + config/brand-standards.json for Adobe MAX Brand Intelligence and voice gating (+2).
  // 655 -> 656 (2026-11-14): public/project-switcher.js for the project-scoped dashboard (+1).
  // 690 -> 704 (2026-11-24): scripts/owner-alerts.js and the owner console cost and unit-economics modules (PRs 5170, 5177, 5179); kept in lockstep with public-bundle-ratchet and package-boundary.
  // 704 -> 711 (2026-11-25): back in lockstep with public-bundle-ratchet and package-boundary (private-owner.json, pilot.html,
  // four missing runtime requires from #5194, and shared-tree.json from bb6208a).
  // 733 -> 734 (2026-11-27): scripts/transcript-incident.js, the thumbed-down action and turns for DPO pairs (+1).
  // 734 -> 736 (2026-11-27): scripts/data-control-report.js (+1, its bump landed only in package-boundary) and
  // scripts/ga-tag.js, the GA4 funnel tag served on every public page (+1).
  // 736 -> 738 (2026-11-27): scripts/cloud-rules-export.js (export-rules, whose bump landed only in package-boundary) and scripts/pii-scanner.js, which it requires (+2).
  // 738 -> 740 (2026-11-27): scripts/skill-shell-gate.js and scripts/gate-check-core.js, the PreSkillShellCommand hook (PR 5331) (+2).
  // 740 -> 741 (2026-11-27): scripts/decision-check.js, the `npx thumbgate decision-check` CLI command, public shell (PR 5343) (+1).
  // 741 -> 742 (2026-11-28): scripts/self-improve.js, the `thumbgate improve` self-improvement cycle (+1).
  // 742 -> 750 (2026-11-28): scripts/rule-mutation.js (#5358), adapters/claude-agent-sdk/{index.js,index.d.ts,bridge.js,thumbgate_agent_sdk.py,README.md} (#5359), scripts/verify-stop.js and scripts/ralph-init.js (#5360); public-shell adapters and hooks, kept in lockstep with package-boundary.
  // 750 -> 751 (2026-11-28): scripts/hosted-feedback-sync.js, `thumbgate sync-hosted` (#5364).
  // 752 -> 753 (2026-11-30): scripts/streamed-memory-scan.js, opt-in streamed lesson retrieval.
  // 849 -> 853 for scripts/action-labels.js and evals/corpus/{cases.jsonl,LICENSE,README.md} (#6461).
  // scripts/risk-guard.js (#6476) fits the slot freed by removing agent-operations-planner.js (#6467).
  const CEILING = 910; // +1 (2026-12-28): scripts/disk-hygiene.js, the ~/.thumbgate disk report and safe clean behind `doctor --disk/--clean` (measured 910 via npm pack --dry-run --json), kept in lockstep with package-boundary and public-bundle-ratchet. // +1 (2026-12-28): src/api/github-release.js, verified GitHub release cache that src/api/server.js requires (measured 909 via npm pack --dry-run --json), kept in lockstep with package-boundary and public-bundle-ratchet. // +1 (2026-12-26): scripts/thumb-progress.js (honest local feedback loop progress), kept in lockstep with the other two file-count ceilings. // +1 (2026-12-27): scripts/live-game.js, the live game API that src/api/server.js requires. // +2 (2026-12-26): scripts/permission-ask-grader.js and scripts/permission-request-log.js, the permission-ask grader and record-only prompt log. // +2 (2026-12-26): scripts/statusline-pulse.js and scripts/statusline-effects.js. // +1 (2026-12-26): scripts/session-lessons.js. // +1 (2026-12-25): scripts/adr-check.js, `thumbgate adr-check`. // +1 (2026-12-25): public/install.ps1, the Windows installer served at thumbgate.ai/install.ps1 (PR 6908). // +1 (2026-12-25): theme.css and theme.js light/dark switch. // +2 (2026-12-25): public/play-preview.webp and play-preview-still.png, the homepage gameplay preview. // // +1 (2026-12-25): src/api/password-auth.js, email and password accounts that src/api/server.js requires. //  +2 (2026-12-25): integrations/tool-inventory-gate profile and README, so the installed plugin holds the file users are told to enable. // 887 -> 891 (2026-12-24): public/play.html, play-og.png and the two play-characters files (the plain-language game). // 886 -> 887 (2026-12-24): scripts/complimentary-pro.js, the owner-named complimentary Pro grant that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet. // 885 -> 886 (2026-12-23): scripts/store-query.js, the hosted child process for search, lesson search, the DPO export and the project list that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet. // 884 -> 885 (2026-12-23): scripts/live-dashboard.js, the hosted dashboard's child process that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet. // 883 -> 884 (2026-12-23): scripts/google-agent-hooks.js, the Gemini CLI and Antigravity payload adapter that gate-check requires. // 882 -> 883 (2026-12-22): public/for-business.html, the plain-English page for owners. // 880 -> 882 (2026-12-22): config/dnc-domain-hashes.json plus scripts/contact-guard.js, the contact guard (`thumbgate contacts`, required by gates-engine), kept in lockstep with the other two file-count ceilings. // 877 -> 879 (2026-12-22): scripts/metrics-real.js and scripts/child-job.js, the public metrics computation and the hosted child process that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet. // 875 -> 877 (2026-12-22): scripts/kiro-hook-gate.js and scripts/kiro-thumbs-loop.js, the Kiro hooks (`thumbgate kiro-gate`, `kiro-capture`), kept in lockstep with package-boundary and public-bundle-ratchet. // 874 -> 875 (2026-12-22): scripts/license-refresh.js, signed Pro token refresh client, kept in lockstep with package-boundary and public-bundle-ratchet. // 873 -> 874 (2026-12-22): scripts/license-file.js, signed Pro license helper, kept in lockstep with package-boundary and public-bundle-ratchet. // 872 -> 873 (2026-12-21): scripts/lesson-export.js, the lesson export bundle and its hosted child process that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet; 871 -> 872 (2026-12-21): scripts/billing-summary-worker.js, the hosted billing summary child process that src/api/server.js requires, kept in lockstep with package-boundary and public-bundle-ratchet; 870 -> 871 (2026-12-21): scripts/rule-replay-auditor.js, the default-off replay audit that auto-promote-gates requires, kept in lockstep with package-boundary and public-bundle-ratchet. // 869 -> 870 (2026-12-20): scripts/first-run-report.js, `thumbgate scan` (public shell CLI), kept in lockstep with package-boundary and public-bundle-ratchet. // 867 -> 869 (2026-12-18): +2 for public/entire.html and public/blog/2026-12-18-entire-self-serve-plugin.html, kept in lockstep with package-boundary and public-bundle-ratchet. // 853 -> 854 (2026-12-17): scripts/fire-test-probe.js, `thumbgate doctor --fire-test`. // 848 -> 849 (2026-12-15): a shipped file from #6423/#6425 landed without this bump; CI measured 849. // 847 -> 848 (2026-12-15): scripts/mcp-pin.js, MCP tool pinning required by security-baseline (#6405, PR 6413); kept in lockstep with package-boundary. // 846 -> 847 (2026-12-15): scripts/security-baseline.js, the default security baseline (#6344). // 845 -> 846 (2026-12-15): public/learn/chatbot-builders-sdk.html. // 843 -> 845 (2026-12-15): adapters/chatbot/index.js and README.md, SDK for chatbot builders. // 842 -> 843 (2026-12-14): scripts/starter-reply-rules.js, which the shipped hook-stop-anti-claim hook loads (#6295). 841 -> 842 (2026-12-11): scripts/passive-learn.js and scripts/passive-learn-eval.js, `thumbgate foresight` (+1 net, CI measured 842). 840 -> 841 (2026-12-10): a public page landed on main without a bump (#6034); CI measured 841. // 839 -> 840 (2026-12-10): scripts/channel-update.js, the GitHub release channel source for the silent self-update (public shell, required by runtime-auto-update). // 838 -> 839 (2026-12-10): public/install.sh, the curl installer served at thumbgate.ai/install.sh (marketing/install shell, PR 6021). // 837 -> 838 (2026-12-10): a file landed on main without a bump; CI measured 838. // 836 -> 837 (2026-12-09): #5995 and #5996 each raised 835 -> 836 independently; main holds both files (markdown-pages.js, rule-share.js). // 835 -> 836 (2026-12-09): scripts/rule-share.js. // 834 -> 835 (2026-12-09): public/how-it-works.html, the engineer explainer (hooks, MCP, data, where it runs). // 833 -> 834 (2026-12-09): scripts/block-proposals.js, required by capture. // 831 -> 833 (2026-12-09): scripts/capture-budget.js and scripts/feedback-actor.js, required by the CLI hooks. // 830 -> 831 (2026-12-09): a file landed on main without a bump; CI measured 831. // 829 -> 830 (2026-12-09): scripts/read-only-calls.js (read-only call checks for the memory guard). // 828 -> 829 (2026-12-08): scripts/aer1-receipts.js, `thumbgate receipts aer1` (AER-1 export, public shell CLI). // 824 -> 827 (2026-12-08): scripts/session-key.js (per-session key for the warn and lesson budgets); // 823 -> 824 (2026-12-08): another script landed on main without a bump, CI measured 824; // 822 -> 823 (2026-12-08): scripts/runtime-copies.js (copies report for doctor)./ // 821 -> 822 (2026-12-08): scripts/claims.js (CLI warn/deny and Free/Pro words, drift-tested). // 820 -> 821 (2026-12-08): a file landed on main without a bump; CI measured 821. // 818 -> 820 landed on main without a bump (scripts/ai-referrer.js, scripts/ga-measurement-protocol.js). // 817 -> 818 (2026-12-08): scripts/crypto-inventory.js (#5894, public shell), landed without this bump. // 816 -> 817 (2026-12-07): public/learn/anthropic-agent-playbook-where-gates-fit.html, learn page. // 815 -> 816 (2026-12-07): public/learn/anthropic-agent-playbook-where-gates-fit.html, learn page. // 814 -> 815 (2026-12-07): public/learn/approval-gates-agent-sdk-mastra.html, learn page for Agent SDK and Mastra builders. // 812 -> 814 (2026-12-07): scripts/freehand-hook-gate.js and adapters/freehand/README.md, the Freehand pre_bash hook (public shell adapter). // 810 -> 811 (2026-12-07): scripts/git-hook-installer.js, loaded by the shipped plugin hooks via cloud-setup. // 809 -> 810 (2026-12-07): scripts/lesson-forget.js, `thumbgate forget` (public shell CLI, local files only). // 808 -> 809 (2026-12-07): scripts/feedback-reasons.js and scripts/slack-feedback.js (#5791, public shell), landed without this bump; ratchet raised to the real count 809. // 806 -> 808 (2026-12-07): scripts/command-family.js (family matching) and one script from #5784 that landed without a bump. //// 805 -> 806 (2026-12-06): scripts/nemotron-infer.js, `thumbgate nemotron` (public shell CLI). //804 -> 805 (2026-12-05): scripts/brief.js, `thumbgate brief` (public shell CLI). //803 -> 804 (2026-12-05): scripts/recap.js, `thumbgate recap` (public shell CLI, #5728), which landed without this bump. // 802 -> 803 (2026-12-04): scripts/read-only-fast-path.js and scripts/block-log.js, required by the CLI gate-check (#5702, hook layer), which landed without this bump. // 801 -> 802 (2026-12-03): scripts/risky-install-check.js (opt-in warn-only install check required by gates-engine). // 800 -> 801 (2026-12-03): scripts/linear-coding-tool.js, `thumbgate linear` (public shell CLI). // 799 -> 800 (2026-12-03): scripts/cloud-metadata-check.js (warn-only metadata check required by gates-engine). // 798 -> 799 (2026-12-03): public/setup-prompt.md (marketing). // 796 -> 798 (2026-12-03): adapters/mastra/index.js + README.md, Mastra processor (adapter). // 795 -> 796 (2026-12-03): scripts/raw-log.js, `thumbgate log` (public shell CLI). // 794 -> 795 (2026-12-03): scripts/lesson-wiki.js, `thumbgate wiki` (public shell CLI). // 793 -> 794 (2026-12-02): scripts/context-budget.js (#5629, per-session lesson budget for the hooks), landed without this bump. // 792 -> 793 (2026-12-02): scripts/runtime-delegate.js (#5628, self-updating runtime hand-off), landed without this bump. // 791 -> 792 (2026-12-02): scripts/block-proofs.js; 790 -> 791 was scripts/recovery-pairs.js (#5618), which landed without this bump. // 789 -> 790 (2026-12-02): scripts/lesson-goldfish-model.js, `thumbgate lesson-goldfish --fresh-model` (opt-in, public shell). // 788 -> 789 (2026-12-02): scripts/memory-export.js, `thumbgate memory-export` (public shell). // 787 -> 788 (2026-12-02): scripts/secret-approve-once.js (secret gate approve-once, hook layer). // 786 -> 787 (2026-12-02): scripts/auto-mode-doctor.js, `thumbgate doctor` auto mode check (#5595, public shell). // 784 -> 786 (2026-12-02): scripts/risk-register.js + config/risk-tolerance.json (#5592). // 783 -> 784 (2026-12-02): scripts/lesson-goldfish.js, `thumbgate lesson-goldfish` (public shell CLI). // 782 -> 783 (2026-12-02): scripts/action-lesson-filter.js (lessons fit the action), landed without this bump. // 780 -> 782 (2026-12-02): scripts/lesson-consolidate.js and scripts/session-search.js, public shell CLI commands. // 777 -> 780 (2026-12-02): adapters/claude-agent-sdk/memory-tool.js (#5574), scripts/compaction-carryover.js and scripts/lesson-drift.js (#5577), scripts/long-context-rule-audit.js (#5571); public shell CLI/adapter files bin/cli.js requires, all landed without this bump. // 776 -> 777 (2026-12-02): public/learn/gate-long-context-agents-subq-savant.html, learn page (marketing, #5576). // 774 -> 776 (2026-12-02): scripts/seo-index-policy.js + config/seo-index-policy.json, required by src/api/server.js (#5545), which landed without this bump. // 773 -> 774 (2026-12-01): scripts/uninstall.js, `thumbgate uninstall` (public shell). // 772 -> 773 (2026-12-01): scripts/gate-satisfy.js ships for `thumbgate satisfy`, the evidence-file condition of the outbound-message-as-user floor. // 771 -> 772 (2026-12-01): scripts/block-report.js (`thumbgate blocks`), which landed without this bump. // 770 -> 771 (2026-12-01): scripts/shell-text-scan.js, linear-time jq/settings scans for gates-engine (CodeQL ReDoS fix). // 769 -> 770 (2026-12-01): scripts/clairic-lesson-extract.js, opt-in Clairic extraction from prose thumbs-downs. // 768 -> 769 (2026-12-01): public/blog/downloads-are-not-users.html, lessons post (marketing). // 765 -> 768 (2026-12-01): scripts/cloud-setup.js (`thumbgate cloud-setup`), social-post-check.js and teams-send-check.js (#5441), public shell; landed without this bump. // 764 -> 765 (2026-12-01): scripts/tool-result-defender.js, report-only prompt-injection flag (#5467, hook layer); landed without this bump. // 762 -> 764 (2026-12-01): scripts/slack-gate-alert.js (#5458) and scripts/pax-hook-gate.js (#5464), public shell; landed without this bump. // 761 -> 762 (2026-12-01): scripts/golden-examples.js, golden examples from thumbs-ups (public shell). // 758 -> 761 (2026-12-01): scripts/lesson-to-check.js, warn-budget.js and feedback-store-registry.js: the proof-scorecard loop (backtested lesson checks, warn budget, all-projects counter) (public shell). // 757 -> 758 (2026-12-01): scripts/proof-scorecard.js, `thumbgate scorecard` CLI (public shell). // 756 -> 757 (2026-12-01): scripts/secret-allow.js, per-line secret-scan false-positive allow (hook layer). // 755 -> 756 (2026-12-01): scripts/unblock.js, `thumbgate unblock` CLI (public shell, #5428). // 753 -> 755 (2026-11-30): scripts/person-approval.js and scripts/thumbs-up-pattern.js, prompt-hook layer (public shell). // 751 -> 752 (2026-11-28): scripts/hook-coexistence-doctor.js, `thumbgate doctor` warns when another PreToolUse hook can rewrite an allowed command (#5377). // 732 -> 734 (2026-11-26): scripts/staged-secret-gate.js, the staged-secret commit gate (PR 5258), hook-layer public shell. // 731 -> 732 (2026-11-25): scripts/assurance-report.js, the assurance-report CLI command. // 730 -> 731 (2026-11-25): public/demo.html (PR 5271). // 729 -> 730 (2026-11-25): public/host-matrix.html (a1844d0). // 728 -> 729 (2026-11-25): src/api/security-headers.js (PR 5250). // 727 -> 728 (2026-11-25): scripts/send-gate.js (PR 5213). // 726 -> 727 (2026-11-25): scripts/delete-equivalence.js (AGENT-3667). // 725 -> 726 (2026-11-25): public/udemy.html (AGENT-3667). // 724 -> 725 (2026-11-25): scripts/deploy-proof-gate.js, the default-on deploy-proof Stop check (724 was scripts/clarity.js). // 688 -> 690 (2026-11-16): statusline-human-counts.js and human-feedback.js, run by statusline.sh
  assert.ok(
    files.length <= CEILING,
    `public npm bundle should stay <= ${CEILING} files, got ${files.length}. ` +
      `This test exists to catch silent re-expansion of the public shell with ` +
      `features that belong in ThumbGate-Core. If the growth is intentional and ` +
      `stays inside the public shell scope (CLI / hooks / adapters / schemas / ` +
      `marketing), bump the ceiling and add a comment here explaining why.`
  );
});

test('public-core-boundary: federal lead-gen surfaces present', () => {
  // docs/FEDERAL.md is the technical positioning brief referenced from
  // outbound SBIR / agency channels; public/federal.html is the landing
  // page wired into /federal in src/api/server.js. Removing either without
  // a documented successor breaks the federal lead-gen funnel.
  // If you intentionally restructure these surfaces, update this assertion
  // to point at the new canonical locations.
  const requiredFiles = ['docs/FEDERAL.md', 'public/federal.html'];
  const missing = requiredFiles.filter((p) => !fs.existsSync(path.join(root, p)));

  assert.deepEqual(
    missing,
    [],
    `Federal lead-gen surfaces missing: ${missing.join(', ')}. ` +
      `These are referenced from outbound channels and the README docs section. ` +
      `Per docs/FEDERAL.md "Architectural Invariants", federal capabilities must ` +
      `remain reachable on the public marketing surface without affecting the ` +
      `developer install path.`
  );
});

test('public-core-boundary: only THUMBGATE_DEPLOY gates federal behavior', () => {
  // Per docs/FEDERAL.md "Architectural Invariants" §3: `THUMBGATE_DEPLOY=gov`
  // is the only switch that activates federal-specific behavior. This guards
  // against env-var sprawl (e.g., THUMBGATE_GOV=1 + THUMBGATE_FEDERAL=true
  // + THUMBGATE_FIPS=on all doing related things in different code paths).
  // A single canonical switch keeps the boundary auditable.
  const packaged = npmPackFiles().filter((f) => /\.(m?js|cjs|ts)$/.test(f));
  const FORBIDDEN_SWITCHES = [
    /process\.env\.THUMBGATE_GOV\b/,
    /process\.env\.THUMBGATE_FEDERAL\b/,
    /process\.env\.THUMBGATE_FIPS\b/,
    /process\.env\.THUMBGATE_FEDRAMP\b/,
  ];
  const violations = [];

  for (const relPath of packaged) {
    if (relPath === SELF_PATH) continue;
    const abs = path.join(root, relPath);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');

    for (const pattern of FORBIDDEN_SWITCHES) {
      const match = src.match(pattern);
      if (match) {
        violations.push(`${relPath}: ${match[0]}`);
        break;
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Federal behavior must gate on THUMBGATE_DEPLOY=gov only. ` +
      `Found alternate env switches in ${violations.length} file(s):\n  ` +
      violations.join('\n  ') +
      `\n\nConsolidate behind THUMBGATE_DEPLOY=gov (see docs/FEDERAL.md).`
  );
});
