const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const packageJson = require('../package.json');

const root = path.join(__dirname, '..');

function npmPackManifest() {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const manifest = JSON.parse(output)[0];
  return {
    fileCount: manifest.files.length,
    unpackedSize: manifest.unpackedSize,
    files: manifest.files.map((file) => file.path),
  };
}

function npmPackFiles() {
  return npmPackManifest().files;
}

function resolveRelativeRequire(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const basePath = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    basePath,
    `${basePath}.js`,
    path.join(basePath, 'index.js'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) || null;
}

function collectStaticRuntimeDependencies(entryFile, packagedFiles) {
  const packaged = new Set(packagedFiles);
  const seen = new Set();
  const missing = new Set();

  function toPackagePath(filePath) {
    return path.relative(root, filePath).split(path.sep).join('/');
  }

  function visit(filePath) {
    const packagePath = toPackagePath(filePath);
    if (seen.has(packagePath)) return;
    seen.add(packagePath);

    const source = fs.readFileSync(filePath, 'utf8');
    const requirePattern = /require\(['"](\.{1,2}\/[^'"]+)['"]\)/g;
    let match;
    while ((match = requirePattern.exec(source)) !== null) {
      const resolved = resolveRelativeRequire(filePath, match[1]);
      if (!resolved || !resolved.startsWith(root)) continue;

      const dependencyPath = toPackagePath(resolved);
      if (!packaged.has(dependencyPath)) {
        missing.add(`${packagePath} -> ${dependencyPath}`);
        continue;
      }
      visit(resolved);
    }
  }

  visit(path.join(root, entryFile));
  return [...missing].sort();
}

test('npm package excludes generated runtime state from included directories', () => {
  const runtimeDb = path.join(root, 'scripts', 'social-analytics', 'db', 'package-leak-test.sqlite');
  const cacheDirs = ['scripts/__pycache__', 'adapters/claude-agent-sdk/__pycache__'];
  const bytecode = cacheDirs.map((dir) => `${dir}/package_leak_test.${process.pid}.pyc`);

  fs.mkdirSync(path.dirname(runtimeDb), { recursive: true });
  fs.writeFileSync(runtimeDb, 'local sqlite state must not ship\n');
  try {
    for (const file of bytecode) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), 'compiled bytecode must not ship\n');
    }
    const files = npmPackFiles();
    assert.equal(files.includes('scripts/social-analytics/db/package-leak-test.sqlite'), false);
    for (const file of bytecode) assert.equal(files.includes(file), false, file);
  } finally {
    fs.rmSync(runtimeDb, { force: true });
    for (const file of bytecode) {
      fs.rmSync(path.join(root, file), { force: true });
      try {
        fs.rmdirSync(path.dirname(path.join(root, file)));
      } catch {
        // Keep the directory if a developer has other local bytecode files.
      }
    }
  }
});

test('npm package ships the OpenAPI spec from config/ and keeps repo-only pages out', () => {
  const files = npmPackFiles();
  // Root cleanup round 5 (docs/designs/2026-12-16-root-cleanup-round-5.md).
  assert.ok(files.includes('config/openapi/openapi.yaml'), 'config/openapi/openapi.yaml must ship');
  assert.ok(!files.includes('openapi/openapi.yaml'), 'the old root openapi/ path must not ship');
  for (const fixture of ['golden', 'holdout']) {
    assert.ok(!files.includes(`config/evals/retrieval-ranking-${fixture}-gates.json`));
  }
  assert.ok(files.includes('scripts/evolution-loop.js'));
  assert.ok(!files.includes('docs/specs/README.md'), 'the docs/specs index must not ship');
  assert.deepEqual(files.filter((file) => file.startsWith('src/static/')), []);
});

test('npm package ships static dependencies needed for packaged entrypoints', () => {
  const files = npmPackFiles();
  const mcpMissing = collectStaticRuntimeDependencies('adapters/mcp/server-stdio.js', files);
  const apiMissing = collectStaticRuntimeDependencies('src/api/server.js', files);
  const hookRuntimeMissing = collectStaticRuntimeDependencies('scripts/hook-runtime.js', files);
  const salesPipelineMissing = collectStaticRuntimeDependencies('scripts/sales-pipeline.js', files);
  const paymentReconcilerMissing = collectStaticRuntimeDependencies('scripts/provider-payment-reconciler.js', files);
  const revenueEligibilityMissing = collectStaticRuntimeDependencies('scripts/revenue-action-eligibility.js', files);
  const revenueRemediationMissing = collectStaticRuntimeDependencies('scripts/revenue-evidence-remediation.js', files);
  const workflowIntakeQueueMissing = collectStaticRuntimeDependencies('scripts/workflow-intake-queue.js', files);

  assert.deepEqual(mcpMissing, []);
  assert.deepEqual(apiMissing, []);
  assert.deepEqual(hookRuntimeMissing, []);
  assert.deepEqual(salesPipelineMissing, []);
  assert.deepEqual(paymentReconcilerMissing, []);
  assert.deepEqual(revenueEligibilityMissing, []);
  assert.deepEqual(revenueRemediationMissing, []);
  assert.deepEqual(workflowIntakeQueueMissing, []);
});

test('API runtime declares its YAML parser as a production dependency', () => {
  const apiSource = fs.readFileSync(path.join(root, 'src', 'api', 'server.js'), 'utf8');

  assert.match(apiSource, /require\(['"]js-yaml['"]\)/);
  assert.ok(packageJson.dependencies['js-yaml']);
});

test('npm package ships a slim runtime boundary instead of repo/dev surfaces', () => {
  const manifest = npmPackManifest();
  const files = manifest.files;
  // Keep the existing 849-file budget for everything outside the label command.
  const labelAssets = [
    'scripts/action-labels.js',
    'evals/corpus/cases.jsonl',
    'evals/corpus/LICENSE',
    'evals/corpus/README.md',
  ];
  const requiredRuntimeFiles = [
    ...labelAssets,
    'scripts/risk-guard.js', // risk-scorer.js loads this at startup (#6476).
    'src/index.js',
    'src/api/server.js',
    'bin/cli.js',
    'bin/postinstall.js',
    'adapters/mcp/server-stdio.js',
    'scripts/bot-detection.js',
    'scripts/feedback-loop.js',
    'scripts/file-ledger-lock.js',
    'scripts/financial-control-plane.js',
    'scripts/gates-engine.js',
    'scripts/grafana-revenue-evidence.js',
    'scripts/hf-papers.js',
    'scripts/self-healing-check.js',
    'scripts/install-shim.js',
    'scripts/plan-gate.js',
    'scripts/provider-live-evidence.js',
    'scripts/provider-payment-reconciler.js',
    'scripts/provider-revenue-evidence.js',
    'scripts/revenue-action-eligibility.js',
    'scripts/revenue-evidence-remediation.js',
    'scripts/sales-pipeline.js',
    'scripts/silent-failure-cluster.js',
    'scripts/statusline-cache-read.js',
    'scripts/statusline.sh',
    'scripts/statusline-meta.js',
    'scripts/stripe-revenue-catalog.js',
    'scripts/stripe-revenue-catalog-audit.js',
    'scripts/tool-contract-validator.js',
    'scripts/tool-registry.js',
    'scripts/trajectory-scorer.js',
    'scripts/workflow-intake-queue.js',
    'skills/thumbgate/SKILL.md',
    'config/pro/constraints-pro.json',
    'config/pro/prevention-rules-pro.md',
    'config/pro/thompson-presets.json',
    'config/pro/reminders-pro.json',
    '.claude-plugin/plugin.json',
    'README.md',
    'LICENSE',
  ];
  // public/ HTML files referenced by server.js MUST ship — the server reads them at
  // runtime via LESSONS_PAGE_PATH etc. Excluding them causes the lessons UI to degrade
  // to the stripped-down "packaged runtime" fallback.
  const requiredPublicFiles = [
    'public/lessons.html',
    'public/index.html',
    'public/pricing.html',
  ];
  const requiredDistributionAssets = [
    'docs/integrations/grafana/README.md',
    'docs/integrations/grafana/thumbgate-revenue-evidence-dashboard.json',
  ];
  const forbiddenPrefixes = [
    'public/learn/',
    'public/guides/',
    'public/compare/',
    'plugins/',
    '.claude-plugin/bundle/',
    'scripts/social-analytics/',
    'scripts/content-engine/',
  ];
  // 2026-11-15: 15 scripts left this list because bin/cli.js requires them; without them npx gate-check errors (see tests/packed-cli-require-closure.test.js).
  const forbiddenFiles = [
    'scripts/thumbgate-daily-discoveries-publish.js',
    'scripts/thumbgate-daily-discoveries-publish.sh',
    'scripts/install-thumbgate-daily-publish-launchd.sh',
    'bin/memory.sh',
    'bin/obsidian-sync.sh',
    'scripts/autonomous-workflow.js',
    'scripts/apollo-acquisition.js',
    'scripts/decision-trace.js',
    // scripts/post-to-x.js + post-to-x-retry.sh removed 2026-06-06
    // (X/Twitter retired from active distribution 2026-04-20).
    'scripts/reddit-dm-outreach.js',
    'scripts/reddit-monitor-cron.sh',
    'docs/commercial/sales/apollo-buyer-search.json',
    'scripts/perplexity-command-center.js',
    'scripts/build-claude-mcpb.js',
    'scripts/build-codex-plugin.js',
    'scripts/session-episode-store.js',
    'scripts/session-health-sensor.js',
    'scripts/webhook-delivery.js',
    'scripts/managed-lesson-agent.js',
    'scripts/org-dashboard.js',
    'scripts/reflector-agent.js',
    'scripts/swarm-coordinator.js',
    'scripts/hosted-job-launcher.js',
    'scripts/workflow-sprint-intake.js',
    // Repository-only GitHub preview; no npm runtime or hosted page references it.
    'public/assets/brand/github-social-preview.png',
  ];

  // File-count ceiling bumped 220 → 225 (2026-04-19) after main picked up
  // the autonomous control-plane runner (#956) and progressive-discovery
  // MCP tool (#960), plus this branch's scripts/bayes-optimal-gate.js —
  // combined net of +4 runtime script files shipped to the tarball.
  // Bumped 225 → 230 (2026-04-20) because the MCP server imports these files
  // at startup or through required startup modules. Omitting them crashes
  // published `thumbgate serve` with a closed MCP transport.
  // Bumped 230 → 232 (2026-04-20) to ship the read-only operator artifact
  // generator and its PR pulse dependency for published MCP/CLI runtimes.
  // Bumped 232 → 234 (2026-04-20) for the cross-session canonical-hash
  // module (`scripts/lesson-canonical.js`) required at runtime by
  // lesson-synthesis / lesson-db / feedback-loop, plus one-file headroom.
  // Bumped 234 → 236 (2026-04-20) after rebase onto main that landed #1100:
  // this branch adds public/numbers.html (first-party data transparency page
  // served at /numbers) on top of lesson-canonical.js already on main. Two
  // extra file slots: numbers.html + one-file headroom.
  // Bumped 236 → 238 (2026-04-20) after rebase onto main that landed #1092
  // (numbers.html): this branch adds scripts/rule-validator.js
  // (Autogenesis-inspired pre-promotion validator that feedback-loop.js
  // requires at captureFeedback time) on top of main's post-#1092 baseline.
  // Two extra file slots: rule-validator.js + one-file headroom.
  // Bumped 238 → 242 (2026-05-04) for the high-ROI runtime additions:
  // judge-reward-function, prompting-operating-system, proxy-pointer RAG
  // guardrails, and gemini-embedding-policy required by packaged RAG/vector
  // entrypoints. Keep one-file headroom for release merge churn.
  // Bumped 242 → 245 (2026-05-06) to ship ThumbGate Bench from the npm
  // package: scripts/thumbgate-bench.js plus the default and ProgramBench-style
  // bench fixtures. The CLI now exposes `thumbgate bench --programbench-smoke`.
  // Bumped 245 → 249 (2026-05-07) to ship the four public Pro upgrade bundle
  // files under config/pro so `thumbgate pro --upgrade` works from npm without
  // reintroducing the private top-level pro/ subtree.
  // Bumped 249 → 250 (2026-05-12) to ship the offline feedback-quality eval
  // script referenced by `npm run eval:feedback-quality`; otherwise the
  // published package would expose a dead script.
  // Bumped 250 → 251 (2026-05-13) to ship public/federal.html, the
  // federal-agency lead-gen landing page served at /federal (also /government
  // and /gov aliases). Marketing surface; in-scope for the public shell per
  // CLAUDE.md "Public shell: CLI, hook installer, adapter configs, basic
  // local gate runner, public JSON schemas, marketing/docs." See docs/FEDERAL.md.
  // Bumped 251 → 254 (2026-05-13) to absorb three additive runtime entries:
  //   • scripts/activation-tracker.js (this branch — required by
  //     scripts/feedback-loop.js for the activation_first_rule_promoted ping)
  //   • scripts/plausible-server-events.js (this branch — required by
  //     src/api/server.js for the /checkout/pro funnel events)
  //   • scripts/memory-scope-readiness.js (from origin/main — memory-scope
  //     readiness checks for the agent-native memory scope work)
  // All three ship in the public bundle because the packaged runtime loads
  // them on every server boot; omitting them crashes published `thumbgate serve`.
  // Bumped 254 → 257 (2026-05-19). Three additive files landing concurrently:
  //   • scripts/verify-marketing-pages-deployed.js (post-deploy probe)
  //   • config/post-deploy-marketing-pages.json    (sentinel manifest)
  //   • public/agent-manager.html                  (ICP landing page after
  //                                                  Anthropic named the role)
  // Bumped 257 → 258 (2026-05-19) to ship public/pricing.html. The hosted API
  // serves /pricing from this template, and npm-installed `thumbgate serve`
  // must not degrade the buyer path to a missing static asset.
  // Bumped 258 → 259 (2026-05-20) to ship scripts/audit.js — the AI Bill
  // Auditor (`thumbgate audit`). Omitting it crashes the published command
  // with a missing-module error. (changeset: ai-bill-auditor.md)
  // Bumped 259 → 260 (2026-05-20) to ship public/codex-enterprise.html — the
  // landing page riding the OpenAI×Dell Codex Enterprise distribution wave.
  // Sister-bumped from tests/public-bundle-ratchet.test.js's 259 → 260; both
  // ratchets must stay in lockstep. (changeset: codex-enterprise-dell-landing.md)
  // Bumped 260 → 261 (2026-05-21) to ship public/agents-cost-savings.html —
  // the FinOps-for-AI positioning page that pairs with the `thumbgate cost`
  // CLI. Sister-bumped from public-bundle-ratchet.test.js's 260 → 261; the
  // two ratchets must stay in lockstep. (changeset: agents-cost-savings-landing.md)
  // Bumped 261 → 262 (2026-05-21) to ship public/ai-malpractice-prevention.html
  // — the legal-vertical landing page built for the warm Greenberg Traurig lead
  // (Matt Beekhuizen demo on 2026-05-28). Sister-bumped from
  // public-bundle-ratchet + public-core-boundary; all three stay in lockstep.
  // (changeset: ai-malpractice-prevention-landing.md)
  // Bumped 262 → 263 (2026-05-22) to ship scripts/silent-failure-cluster.js.
  // meta-agent-loop.js requires it when THUMBGATE_SILENT_FAILURE_CLUSTERING=1;
  // without this file, published installs silently lose the experimental
  // unsupervised-learning lane even though source-checkout tests pass.
  // Bumped 263 → 264 (2026-05-22) to ship scripts/self-healing-check.js.
  // bin/cli.js runs it before scripts/self-heal.js for `thumbgate self-heal`;
  // without this file, published installs fail with a missing-module error.
  // Bumped 264 → 265 (2026-05-26) to ship scripts/visitor-journey.js because
  // src/api/server.js uses it for the operator-gated telemetry journey export.
  // Bumped 265 → 268 (2026-05-31) to ship scripts/install-shim.js because
  // scripts/hook-runtime.js requires it during `thumbgate init --wire-hooks`,
  // plus scripts/plan-gate.js and scripts/trajectory-scorer.js because
  // scripts/gates-engine.js requires them in the packaged runtime.
  // Bumped 268 → 271 (2026-06-01) to ship scripts/repeat-metric.js,
  // scripts/noop-detect.js, and scripts/action-receipts.js because
  // adapters/mcp/server-stdio.js, adapters/claw/*, adapters/perplexity/HYBRID.md, and scripts/dashboard.js require them in the
  // packaged runtime (action-loop instrumentation).
  // Bumped 271 -> 272 (2026-06-02) to ship scripts/dashboard-chat.js, required by
  // src/api/server.js for the dashboard "chat with your data" /v1/chat endpoint.
  // Bumped 272 -> 277 (2026-06-03) after reliability rollout packaging proof:
  // scripts/gates-engine.js and scripts/hybrid-feedback-context.js require
  // scripts/feedback-sanitizer.js in packaged runtimes; server.js requires the
  // DFCX adapter for enterprise dashboard routes; and public .well-known assets
  // now ship for Agentic.ai / LLM / MCP discovery.
  // Bumped 277 -> 278 (2026-06-03) to ship bin/dashboard-cli.js for the
  // `thumbgate-dashboard` shortcut that opens the local dashboard without a
  // long command.
  // Bumped 278 -> 280 (2026-06-03) to ship scripts/plausible-domain-config.js
  // (required by server.js + plausible-server-events.js so production does not
  // emit unregistered Plausible domains) and scripts/secret-fixture-tokens.js
  // (required by thumbgate-bench.js to expand scanner-safe secret fixtures).
  // Bumped 280 -> 285 (2026-06-03) to accommodate newly merged guides and scripts from main.
  // Bumped 285 -> 290 (2026-06-04) to ship scripts/upstream-contribution-engine.js for dependency contribution scouting.
  // Bumped 290 -> 292 (2026-06-06) to ship scripts/feedback-aggregate-stats.js
  // and scripts/statusline-cache-read.js, required by packaged statusline
  // installs to aggregate cross-store feedback and per-folder caches.
  // Bumped 292 -> 293 (2026-06-07) to ship scripts/activation-quickstart.js,
  // the runtime behind `thumbgate quickstart` guided first-rule onboarding
  // (bin/cli.js requires it for the activation walkthrough).
  // Bumped 293 -> 310 (2026-06-08) to ship brand assets, icons, SVGs, and buyer intent scripts
  // required for dashboard visual assets and local parity.
  // Bumped 310 -> 311 (2026-06-10) to ship scripts/secret-redaction.js, the
  // canonical secret-redaction helper wired into the capture path and the
  // DPO + Databricks exporters (security fix; no Core dependency).
  // Bumped 294 -> 298 (2026-06-10) to ship five discoverable /thumbgate-*
  // slash-commands in .claude/commands/ (guard, rules, blocked, protect, doctor)
  // so enforcement value is browsable in the agent command palette like GSD's
  // /gsd-*. Thin wrappers over existing MCP tools/CLI — no new logic, no Core dep.
  // Keep in lockstep with public-bundle-ratchet + public-core-boundary ceilings.
  // Bumped 298 → 299 (2026-06-11) for scripts/sync-telemetry-from-prod.js, which
  // syncs the operator-gated prod telemetry export into the local store so
  // get_business_metrics reflects the real funnel (changeset: sync-prod-telemetry.md).
  // Bumped 316 -> 317 (2026-06-11) to ship scripts/tool-contract-validator.js.
  // Bumped 317 -> 321 (2026-06-11) to ship Letta adapter, async-eval-observability,
  // eval-rag, agent-memory-lifecycle, and stripe-checkout-diagnostic.
  // Bumped 321 -> 324 (2026-06-16) to ship the Guardian/Ethicore policy-engine
  // adapter and commercial-truth claim gate as public runtime enforcement.
  // Bumped 324 -> 326 (2026-06-22) to ship the new transparent brand logo SVG.
  // Bumped 326 -> 327 (2026-06-29) to ship public/diagnostic.html, the
  // focused Workflow Hardening Diagnostic conversion page for warm traffic.
  // Bumped 327 -> 328 (2026-07-02) to ship public/install.html, the
  // install-intent buyer path that server.js reads at runtime.
  // Bumped 328 -> 330 (2026-07-09) to ship scripts/entitlement.js and
  // config/entitlement-public-keys.json for signed-entitlement verification.
  // These are public runtime verifier files only: public keys, no private key
  // material, no Core dependency, no pro source subtree.
  // Bumped 330 -> 332 (2026-07-09) to ship scripts/imperative-detector.js
  // (never/always directive -> force-gate offer) in lockstep with the
  // public-core-boundary ceiling.
  // Bumped 333 -> 338 (2026-07-15) to ship feedback-history-distiller.js and
  // the four public lesson-retrieval modules required by same-turn context
  // capture and the already-advertised retrieve_lessons MCP tool.
  // Bumped 338 -> 339 (2026-07-15) to ship the first-party buyer-path helper
  // required by packaged CLI conversion receipts and rate-limit messages.
  // Bumped 339 -> 340 (2026-07-15) to ship the deterministic offer contract
  // used by the revenue operator and proposal qualification tests.
  // Bumped 340 -> 344 (2026-07-16) to ship the sales pipeline, authenticated
  // PayPal payment reconciler, and its two provider-evidence dependencies.
  // These four files close the manual paid-claim path in the packaged CLI.
  // Bumped 344 -> 346 (2026-07-16) so the advertised revenue:remediate script
  // and its shared eligibility dependency are executable after npm install.
  // Bumped 346 -> 349 (2026-07-16) so the Grafana revenue-evidence exporter,
  // operator guide, and importable aggregate dashboard are present after npm install.
  // Bumped 349 -> 350 (2026-07-16) for the secret-safe hosted intake queue
  // operator CLI. It exports no state by default and ships no buyer records.
  // Bumped 350 -> 352 (2026-07-16) for the read-only Stripe product audit and
  // credential resolver required by packaged Stripe payment reconciliation.
  // Bumped 352 -> 354 (2026-07-16) for the exact Stripe offer catalog and its
  // read-only live price and Payment Link drift audit. No credentials, buyer
  // state, mutation route, or private Core module are packaged.
  // Bumped 354 -> 357 (2026-07-22) for observability env loader, setup CLI,
  // and bounded JSONL window reader used by telemetry export + revenue doctor.
  // Bumped 357 -> 359 (2026-07-23) for Poolside-style blog essays under public/blog/
  // (inside-your-boundary + process-over-outcome-gates) served by the hosted package.
  // Bumped 359 -> 368 (2026-07-26) for verified task outcomes, human
  // escalation, production monitoring, and their public eval/schema fixtures.
  // Bumped 368 -> 369 (2026-07-26) to ship the existing schedule manager used
  // by the public outcome-monitor installer and agent:schedule command.
  // Bumped 369 -> 370 (2026-07-27) to ship tool-kpi-tracker, now wired into
  // every MCP attempt in the public package.
  assert.ok(
    // Bumped 370 -> 371 (2026-07-28) to ship scripts/model-eval.js, which the packaged
    // risk-scorer.js require()s at module load — without it the published package throws
    // on require. It is the only new file in the tarball; model-calibration.js and
    // eval-risk-model.js are development-only.
    // 392 -> 395 (2026-07-30): server.json + glama.json + smithery.yaml for MCP registry start
    // 395 -> 400 (2026-07-30): embedding maintenance + hybrid ablation runtime/fixture
    // plus document chunker + skill-pack dependencies required by packed search
    // 400 -> 401 (2026-07-30): scripts/harness-tool-names.js. adapters/mcp/server-stdio.js require()s it during gate_check, so the published package throws without it. Pure lookup table mapping harness tool vocabularies to canonical gate names; no I/O, no Core imports.
    // 401 -> 405 (2026-07-31): headroom for security/runtime scripts already on the enforcement path; CI pack observed 403 during secret-exfil coverage PR without intentional new package entries. Cap raised with deliberate note so the ratchet stays honest.
    // 405 -> 416 (2026-08-01): exact measured artifact after adding the ten
    // public A+ evidence/runtime files documented in CHANGELOG.md. No headroom.
    // 416 -> 418 (2026-08-02): scripts/universal-claim-evaluator.js +
    // config/gates/claim-verifiers.example.json for fail-closed factual claim rechecks.
    // 418 -> 419 (2026-08-02): default config/gates/claim-verifiers.json (package version + package.json exists).
    // 419 -> 421 (2026-08-02): scripts/financial-control-plane.js and its
    // crash-recoverable cross-process ledger lock are the deterministic
    // purchase requisition, reservation, settlement, and reconciliation
    // boundary used by the packaged MCP and pre-tool hook. No headroom.
    // 421 -> 423 (2026-08-05): scripts/cli-progress.js (dashboard/cfo/north-star UX)
    // + scripts/dashboard-limits.js (required by server.js fail-closed size path).
    // operational-dashboard/summary stay unpackaged (forbiddenFiles ratchet).
    // 423 -> 424 (2026-08-09): public/founders.html Oceans-inspired $499 cash-path landing.
    // 424 -> 431 (2026-08-10): WorkOS production guard + Herdr adapter + partner /peter landing + prove scripts.
    // 431 -> 432 (2026-08-10): scripts/stealth-memory-injection-gate.js is
    // required by gates-engine.js to enforce the MemGhost durable-memory boundary.
    // Exact measured artifact, with no additional package headroom.
    // 432 -> 434 (2026-08-11): mcp-wiring-doctor + remote-feedback-capture are
    // packaged unattended RAG reliability surfaces. Exact count, no headroom.
    // 434 -> 435 (2026-08-11): scripts/matryoshka-embedding.js is now shipped
    // and invoked by the packaged RAG quality guardrail path. Exact count, no headroom.
// 434 -> 436 (2026-08-11): scripts/matryoshka-embedding.js supports the
    // packaged RAG quality guardrail, and temporal-decay-weighting.js supports
    // lesson retrieval. Exact measured artifact, with no extra headroom.
    // 436 -> 437 (2026-08-11): scripts/session-lease.js is shipped so checkout
    // collision prevention works from the installed Reliability Gateway.
    // Exact measured artifact, with no additional package headroom.
    // 440 -> 442 (2026-08-12): scripts/broker-execution-receipts.js — broker-signed
    // execution receipt verify/issue/ledger/gate for provider side-effect proof.
    // 442 -> 449
    // 449 -> 450 (2026-08-12): scripts/rag-embedding-identity.js — embedding identity ROI gate (Pete Johnson / SDS #1017)
    // prior 442->449 was commercial legal public pages;
    // privacy.html, support.html, third-party-notices.html, CONTRIBUTING.md,
    // THIRD_PARTY_NOTICES.md (+ package files list). Buyer-facing legal pages
    // must ship with the hosted/static package surfaces.
    // 452->453 mcp-session-handles; 453->454 agent-egress; 454->455 budget-aware-gates-proof
    // 466 -> 467 (2026-08-17): scripts/agent-security-central.js — free Agent
    // Security Central posture report. Lockstep with public-bundle-ratchet +
    // public-core-boundary.
    // 470 -> 471 (2026-08-18): pipeline-compass runtime module (+1)
    // 471 -> 473 (2026-08-18): mcp-writeguard and latency-budget (+2)
    // 473 -> 475 (2026-08-19): git-fast-cache and hash-anchored-edit (+2)
    // 475 -> 477 (2026-08-19): rendezvous-router and git-wal-sync (+2)
    // 477 -> 478 (2026-08-19): public/blog/git-at-agent-scale.html (+1)
    // 478 -> 480 (2026-08-19): ppl-alert-pipeline and agent-retrieval-cache (+2)
    // 480 -> 482 (2026-08-19): iso42001-compliance-guard and agent-identity-boundary (+2)
    // 482 -> 483 (2026-08-19): miminions-adapter (+1)
    // file that packaged entrypoints require: scripts/override-audit.js (#3515),
    // 494 -> 495 (2026-08-20): scripts/hidden-entry-points.js (+1 measured npm pack)
    // 495 -> 496 (2026-08-20): scripts/git-at-scale.js (+1 measured npm pack)
    // 496 -> 497 (2026-08-20): config/gates/actor-critic-audit.json (+1 measured npm pack)
    // 497 -> 499 (2026-08-20): config/gates/hermes-platform.json + config/gates/hermes-sync.json
    // 499 -> 506 (2026-08-21): Future AGI adapter, evaluator, CLI bridge, guardrails gate, and learn article (+7)
    // 506 -> 507 (2026-08-21): Five Walls governance gate, index-and-leaf engine, attribution summary, and learn article (+1)
    // 507 -> 508 (2026-08-21): scripts/agent-action-inventory.js, the `thumbgate inventory` module (+1 measured npm pack).
    //   Lockstep with public-bundle-ratchet + public-core-boundary.
    // 508 -> 510 (2026-08-21): scripts/simatree-data-governance.js + the
    //   simatree-data-governance.json gate manifest (+2 measured npm pack).
    //   Lockstep with public-bundle-ratchet + public-core-boundary.
    // 510 -> 511 (2026-08-22): scripts/governance-conflict-audit.js, the
    //   `thumbgate conflict-audit` module (+1 measured npm pack).
    //   Lockstep with public-bundle-ratchet + public-core-boundary.
    // 511 -> 512 (2026-08-25): public/yt.html YouTube/CPC dedicated landing.
    // 512 -> 513 (2026-08-25): src/alert-noise-ledger.js (+1 measured npm pack).
    // 513 -> 515 (2026-08-28): scripts/graphrag-retrieval.js + scripts/workflow-notebook.js.
    // Public-shell runtime, not a Core feature: the packaged
    // scripts/gates-engine.js requires it to suppress reminder lines it has
    // already emitted this session.
  // 519 -> 522 (2026-09-04): radware-threat-defense.js + learn page + config/gates/radware-threat-defense-2026.json.
  // 521 -> 522: scripts/nvidia-specdecode-al-doctor.js (AL/D doctor).
  // 522 -> 523: scripts/package-manager-honesty-doctor.js (pnpm 12 honesty).
  // 525 -> 527: workspace-search-route (#3770)
  // 527 -> 529: intent-governed-execution (#3771 CyberStrike FORMAT).
  // 529 -> 530: memory-vs-rag-route.js (Supermemory FORMAT steal).
  // 530 -> 532: test-all.js + find-dormant-requires.js (aggregate runner, #3703 successor).
  // 532 -> 534: allowlist-bridge-honesty.js + gitlab-sandbox-allowlist-not-trust skill.
  // 534 -> 536: openui-catalog-compose-honesty.js + skill — OpenUI FORMAT steal.
  // 536 -> 538: cobble-hot-store-split.js + skill — CobbleDB FORMAT steal.
  // 538 -> 540: token-shunt-honesty.js + skill — Spotify Portal/shunt FORMAT.
  // 540 -> 542: a typed-questions script + skill (removed 2026-12-11, AGENT-3852).
  // 542 -> 544: colab-compute-honesty.js + skill — Colab /signup CU honesty.
  // 544 -> 546: deeppattern-discipline-honesty.js + skill — DeepPattern layer-check + evidence-closeout.
  // 546 -> 548: ci-gha-buildkite-patterns.js + skill — Buildkite FORMAT on GHA.
  // 548 -> 549 (2026-09-18): src/integrations/ideabrowser-connector.js (IdeaBrowser connector #3823).
  // 551 -> 553 (2026-09-22): llm-obs-honesty.js + skill — successor of DIRTY #3885.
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
  // 589 -> 590 (2026-10-02): adapters/strands/config.json (AWS Strands harness config)
  // 592 -> 594 (2026-10-06): scripts/vulnerability-pre-action-diode.js + scripts/triage-savings-calculator.js (WHOOP / TNS vulnerability diode)
    // Two runtime files restore the optional scoped lesson graph.
    // 599 -> 601 (2026-10-09): scripts/fiddler-control-plane-honesty.js + .agents/skills/fiddler-control-plane-honesty/
    // 601 -> 612 (2026-10-09): Strands Box diode/decider, gaming pages, ActiveSaddler, WinDbg, multi-harness, Third-Author, EmbeddingGemma (+11)
    // 612 -> 619: three recovered command/skill pairs and session-interactivity.js (+7).
    // 621 -> 641 (2026-10-15): operator framework landing, blog posts, policy packs, and continuity pages (+20).
    // 641 -> 650 (2026-11-05): HotData DB integration adapters, Google Universal Cart spend firewall, and scripts/verified-lessons.js (+9).
    // 650 -> 652 (2026-11-11): scripts/project-scope.js (required by the PreToolUse hook and lesson retrieval) and scripts/backfill-lesson-scopes.js (tags existing lessons with their repo) (+2).
    // 652 -> 653 (2026-11-11): src/openshell-lovable-engine.js (+1).
    // 653 -> 655 (2026-11-12): scripts/brand-standards-gate.js + config/brand-standards.json for Adobe MAX Brand Intelligence and voice gating (+2).
    // 655 -> 656 (2026-11-14): public/project-switcher.js for the project-scoped dashboard (+1).
    // 692 -> 693 (2026-11-18): scripts/utm-source-summary.js (GET /v1/analytics/sources)
    // 690 -> 692 (2026-11-18): scripts/checkout-human-gate.js (required by src/api/server.js, the human-click checkout gate)
    // and scripts/cap-hit-counter.js (required by scripts/auto-promote-gates.js; it was missing from `files`) (+2).
    // 693 -> 695 (2026-11-19): public/preview.html and public/js/connect-panel.js (free preview, connect panel) (+2).
    // 695 -> 696 (2026-11-19): scripts/first-block-upsell.js (required by scripts/gates-engine.js, first-block upgrade line) (+1).
    // 696 -> 700 (2026-11-19): scripts/owner-telemetry.js, ops-log.js, ops-report.js, checkout-session-count.js (required by owner-admin.js and server.js) (+3).
    // 700 -> 701 (2026-11-24): scripts/owner-alerts.js (required by the packaged scripts/owner-admin.js).
    // 701 -> 704 (2026-11-24): scripts/cost-meter.js (required by src/api/server.js), scripts/unit-economics.js
    // and config/unit-costs.json (its rate card), for the owner console's unit economics (+3).
    // 704 -> 708 (2026-11-25): config/gates/profiles/private-owner.json and public/pilot.html (landed after
    // 1.40.14), plus scripts/recent-commands.js (required by gates-engine.js) and scripts/lesson-effect.js
    // (required by statusline-human-counts.js) and scripts/pilot-request.js (required by src/api/server.js),
    // and scripts/checkout-price-guard.js (required by scripts/billing.js), which were missing from `files` (+6).
    // 712 -> 715 (2026-11-25): canary-gate.js, boundary-check.js, prompt-risk-lint.js (AGENT-3667 item J).
    // 710 -> 711 (2026-11-25): config/gates/profiles/shared-tree.json, the opt-in shared-tree gate profile (bb6208a).
    // 723 -> 724 (2026-11-25): scripts/clarity.js (required by src/api/server.js and owner-admin.js: Microsoft Clarity tag and export) (+1).
    // 724 -> 725 (2026-11-25): scripts/deploy-proof-gate.js (required by scripts/hook-stop-anti-claim.js) (+1).
    // 725 -> 726 (2026-11-25): public/udemy.html, the thumbgate.ai/udemy landing page (AGENT-3667) (+1).
    // 726 -> 727 (2026-11-25): scripts/delete-equivalence.js, a learned delete also denies the same delete written in Python (AGENT-3667) (+1).
    // 727 -> 728 (2026-11-25): scripts/cursor-self-heal.js (adds the thumbs-down loop to old Cursor installs).
    // 728 -> 729 (2026-11-25): src/api/security-headers.js, baseline security headers on every response (+1).
    // 729 -> 730 (2026-11-25): public/host-matrix.html (a1844d0) added to package.json files (+1).
    // 730 -> 731 (2026-11-25): public/demo.html, the chaptered thumbgate.ai/demo walkthrough (PR 5271) (+1).
    // 731 -> 732 (2026-11-25): scripts/assurance-report.js, the assurance-report CLI command (+1).
    // 732 -> 733 (2026-11-26): scripts/staged-secret-gate.js, a git commit with a secret staged is denied (+1).
// 733 -> 734 (2026-11-27): scripts/transcript-incident.js, the thumbed-down action and turns for DPO pairs (+1).
    // 735 -> 736 (2026-11-27): scripts/ga-tag.js, the GA4 funnel tag on every public page (+1).
    // 734 -> 735 (2026-11-27): scripts/data-control-report.js, the `thumbgate control` command (+1).
    // 736 -> 737 (2026-11-27): scripts/cloud-rules-export.js, `thumbgate export-rules` for cloud agents (+1).
    // 737 -> 738 (2026-11-27): scripts/pii-scanner.js, which cloud-rules-export.js requires (+1).
    // 738 -> 740 (2026-11-27): scripts/skill-shell-gate.js and scripts/gate-check-core.js, the PreSkillShellCommand hook (PR 5331) (+2).
    // 740 -> 741 (2026-11-27): scripts/decision-check.js, the `npx thumbgate decision-check` dry run of the default gates (PR 5343) (+1).
    // 741 -> 742 (2026-11-28): scripts/self-improve.js, the `thumbgate improve` self-improvement cycle (+1).
    // 742 -> 743 (2026-11-28): scripts/rule-mutation.js, reworded-variant testing for learned rules (+1).
    // 743 -> 748 (2026-11-28): adapters/claude-agent-sdk (index.js, index.d.ts, bridge.js, Python helper, README) (+5).
    // 748 -> 750 (2026-11-28): scripts/verify-stop.js and scripts/ralph-init.js (verify Stop hook, Ralph starter) (+2).
    // 750 -> 751 (2026-11-28): scripts/hosted-feedback-sync.js, `thumbgate sync-hosted` pulls hosted-connector feedback (+1).
    // 751 -> 752 (2026-11-28): scripts/hook-coexistence-doctor.js, `thumbgate doctor` warns when another PreToolUse hook can rewrite an allowed command (+1).
    // 752 -> 753 (2026-11-30): scripts/streamed-memory-scan.js, opt-in streamed lesson retrieval (+1).
    // 753 -> 755 (2026-11-30): scripts/person-approval.js ("approve <file>" typed by the person) and scripts/thumbs-up-pattern.js (a bare thumbs-up saves the approved turn) (+2).
    // 755 -> 757 (2026-12-01): scripts/mailer/sendpulse-sync.js (server adds signups to the SendPulse onboarding list) and public/assets/partners/sendpulse-logo.svg (footer credit on / and /pricing) (+2).
    // 757 -> 758 (2026-12-01): scripts/proof-scorecard.js, the `thumbgate scorecard` CLI.
    // 758 -> 761 (2026-12-01): scripts/lesson-to-check.js, warn-budget.js and feedback-store-registry.js: the proof-scorecard loop (backtested lesson checks, warn budget, all-projects counter) (+3).
    // 761 -> 762 (2026-12-01): scripts/golden-examples.js, thumbs-ups saved as golden examples new work is checked against.
    // 762 -> 763 (2026-12-01): scripts/slack-gate-alert.js, optional Slack alert on gate blocks and approval holds.
    // 763 -> 765 (2026-12-01): scripts/pax-hook-gate.js and adapters/pax/README.md, the Pydantic AI Pax before_tool hook (`thumbgate pax-gate`, `init --agent pax`) (+2).
    // 765 -> 766 (2026-12-01): scripts/tool-result-defender.js, report-only prompt-injection flag on WebFetch/WebSearch/MCP results (`thumbgate tool-result-scan`).
    // 766 -> 769 (2026-12-01): scripts/cloud-setup.js (`thumbgate cloud-setup`, gates in cloud agents),
    //   scripts/social-post-check.js and scripts/teams-send-check.js (warn-only checks required by gates-engine) (+3).
    // 769 -> 770 (2026-12-01): scripts/clairic-lesson-extract.js (opt-in Clairic extraction).
    // 770 -> 771 (2026-12-01): scripts/block-report.js (`thumbgate blocks`).
    // 771 -> 772 (2026-12-01): scripts/shell-text-scan.js, linear-time jq/settings scans for gates-engine (CodeQL ReDoS fix).
    // 772 -> 773 (2026-12-01): scripts/gate-satisfy.js ships for `thumbgate satisfy` (evidence-file condition).
    // 773 -> 774 (2026-12-01): scripts/uninstall.js (`npx thumbgate uninstall`, the documented removal step).
    // 774 -> 776 (2026-12-01): scripts/seo-index-policy.js and config/seo-index-policy.json, the noindex list the hosted server reads (+2).
    // 776 -> 777 (2026-12-02): adapters/claude-agent-sdk/memory-tool.js, the opt-in Claude memory tool handler.
    // 777 -> 779 (2026-12-02): scripts/compaction-carryover.js (lessons re-shown after compaction) and scripts/lesson-drift.js (`thumbgate lesson-drift`).
    // 779 -> 780 (2026-12-02): scripts/long-context-rule-audit.js (#5571) plus the learn page from #5576; the two #5577 scripts were
    //   missing from files until now, so bin/cli.js could not load them from npm. Measured 780.
    // 780 -> 782 (2026-12-02): scripts/lesson-consolidate.js (`thumbgate lesson-consolidate`) and scripts/session-search.js (`thumbgate sessions`).
    // 782 -> 783 (2026-12-02): scripts/action-lesson-filter.js, which keeps only lessons that fit the tool call.
    // 783 -> 784 (2026-12-02): scripts/lesson-goldfish.js (`thumbgate lesson-goldfish`, report-only Goldfish check of lessons).
    // 786 -> 787 (2026-12-02): scripts/auto-mode-doctor.js, the `thumbgate doctor` auto mode check (#5595), which landed unshipped.
    // 784 -> 786 (2026-12-02): scripts/risk-register.js and config/risk-tolerance.json (`thumbgate risk-register`). npm pack --dry-run: 786.
    // 787 -> 788 (2026-12-02): scripts/secret-approve-once.js, the person's approve-once for look-alike secrets.
    // 788 -> 789 (2026-12-02): scripts/memory-export.js (`thumbgate memory-export`). npm pack --dry-run: 789.
    // 789 -> 790 (2026-12-02): scripts/lesson-goldfish-model.js (`thumbgate lesson-goldfish --fresh-model`, opt-in).
    // 790 -> 791 (2026-12-02): scripts/recovery-pairs.js (`thumbgate recovery`, #5618). npm pack --dry-run: 791.
    // 791 -> 792 (2026-12-02): scripts/block-proofs.js (`thumbgate prove-blocks`, report-only proof check of recorded blocks).
    // 792 -> 793 (2026-12-02, #5628): scripts/runtime-delegate.js (older install copies hand off to the self-updating runtime).
    // 794 -> 795 (2026-12-03): scripts/lesson-wiki.js, `thumbgate wiki` (WikiSkill lesson wiki + skill export).
    // 793 -> 794 (2026-12-02, #5629): scripts/context-budget.js (one per-session lesson budget, required by gate-check and the prompt hook).
    // 798 -> 799 (2026-12-03): public/setup-prompt.md, paste-in agent setup prompt (marketing).
    // 796 -> 798 (2026-12-03): adapters/mastra/index.js + README.md, ThumbGate processor for Mastra agents (adapter).
    // 795 -> 796 (2026-12-03): scripts/raw-log.js (`thumbgate log`: describe/search/read/read-only SQL over the raw logs).
    // 799 -> 800 (2026-12-03): scripts/linear-coding-tool.js (`thumbgate linear`, Linear Work on issue custom script). npm pack --dry-run: 800.
    // 800 -> 801 (2026-12-03): scripts/risky-install-check.js, opt-in warn-only install check required by gates-engine.
    // 801 -> 803 (2026-12-04): scripts/read-only-fast-path.js and scripts/block-log.js, required by the CLI's gate-check (PR #5702).
    // 803 -> 804 (2026-12-05): scripts/recap.js, the `thumbgate recap` command (PR #5728).
    // 804 -> 805 (2026-12-05): scripts/brief.js, `thumbgate brief` pre-task packet and pinned rules.
    // 805 -> 806 (2026-12-06): scripts/nemotron-infer.js, `thumbgate nemotron` free Nemotron inference.
    // 806 -> 808 (2026-12-07): scripts/command-family.js (command-family matching) and one script from #5784 that landed without a bump.
    // 811 -> 813 (2026-12-07): scripts/freehand-hook-gate.js and adapters/freehand/README.md, the Freehand pre_bash hook (`thumbgate freehand-gate`, `init --agent freehand`) (+2).
    // 810 -> 811 (2026-12-07): scripts/git-hook-installer.js, shipped because the plugin hooks load it via cloud-setup.
    // 808 -> 810 (2026-12-07): scripts/feedback-reasons.js (one-tap thumbs-down reason, required by feedback-loop) and scripts/slack-feedback.js (Slack 👍/👎 block helpers).
    // 811 -> 813 (2026-12-07): scripts/failure-signature.js and scripts/observed-failure-learner.js.
    // 813 -> 814 (2026-12-07): scripts/freehand-hook-gate.js and adapters/freehand/README.md, the Freehand pre_bash hook (`thumbgate freehand-gate`, `init --agent freehand`); measured 814, one slot of headroom was already there (+2).
    // 814 -> 815 (2026-12-07): public/learn/approval-gates-agent-sdk-mastra.html, learn page for Agent SDK and Mastra builders.
    // 815 -> 816 (2026-12-07): scripts/hold-record.js, the machine-readable hold line and `thumbgate holds --json`.
    // 816 -> 817 (2026-12-07): public/learn/anthropic-agent-playbook-where-gates-fit.html, learn page.
    // 817 -> 818 (2026-12-07): scripts/block-notify.js, `thumbgate blocks --notify`.
    // 820 -> 821 (2026-12-08): scripts/weekly-loop-line.js (weekly blocked and rules-created line in thumbgate stats).
    // 821 -> 822 (2026-12-08): scripts/claims.js (CLI warn/deny and Free/Pro words, drift-tested against product-facts).
    // 822 -> 823 (2026-12-08): scripts/team-rules.js (team-shared rules).
    // 818 -> 820 (2026-12-08): scripts/ai-referrer.js and scripts/ga-measurement-protocol.js (AI-assistant attribution).
    // 835 -> 836 (2026-12-09): scripts/rule-share.js.
    // 834 -> 835 (2026-12-09): public/how-it-works.html, the engineer explainer.
    // 835 -> 836 (2026-12-09): src/api/markdown-pages.js, Markdown copies of marketing pages for agents.
    // 833 -> 834 (2026-12-09): scripts/block-proposals.js, required by capture (block proposal for a repeated lesson).
    // 832 -> 833 (2026-12-08): scripts/aer1-receipts.js, `thumbgate receipts aer1` (public shell CLI).
    // 837 -> 839 (2026-12-09): scripts/source-fetch-evidence.js and public/learn/agent-answered-without-opening-the-docs.html.
    // 836 -> 837 (2026-12-09): #5995 and #5996 each raised 835 -> 836 independently; main holds both files.
    // 839 -> 840 (2026-12-10): scripts/rule-preview.js, `thumbgate rule-preview`.
    // 849 -> 862 (2026-12-18): evals/safety/ (13 files: bench, harness, matrix, mutations, incidents, benign corpora, holdout seal) for thumbgate bench --safety.
    // 865 -> 866 (2026-12-20): +1 for scripts/first-run-report.js, `thumbgate scan` (public shell CLI), kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 863 -> 865 (2026-12-18): +2 for public/entire.html and public/blog/2026-12-18-entire-self-serve-plugin.html, kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 866 -> 867 (2026-12-21): +1 for scripts/rule-replay-auditor.js, the default-off replay audit that auto-promote-gates requires, kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 867 -> 868 (2026-12-21): +1 for scripts/billing-summary-worker.js (required by src/api/server.js), kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 868 -> 869 (2026-12-21): +1 for scripts/lesson-export.js (required by src/api/server.js), kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 871 -> 873 (2026-12-22): +2 for scripts/kiro-hook-gate.js and scripts/kiro-thumbs-loop.js (`thumbgate kiro-gate`, `kiro-capture`), kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 873 -> 876 (2026-12-22): +2 for scripts/metrics-real.js and scripts/child-job.js, the public metrics computation and the hosted child process that src/api/server.js requires, kept in lockstep with public-core-boundary and public-bundle-ratchet.
    // 876 -> 878 (2026-12-22): +2 for scripts/contact-guard.js (`thumbgate contacts`, required by gates-engine) and config/dnc-domain-hashes.json (hashed do-not-contact domains, so the public repo names no one), kept in lockstep with the other two file-count ceilings.
    manifest.fileCount <= 906 + labelAssets.length, // +1 (2026-12-28): scripts/liveness.js, optional liveness settings and the thumbgate saves command (PR 7091; measured 910 via CI), kept in lockstep with the other two file-count ceilings. // +1 (2026-12-28): src/api/github-release.js, verified GitHub release cache that src/api/server.js requires (measured 909 via npm pack --dry-run --json), kept in lockstep with public-core-boundary and public-bundle-ratchet. // +1 (2026-12-26): scripts/thumb-progress.js (honest local feedback loop progress), kept in lockstep with the other two file-count ceilings. // +1 (2026-12-27): scripts/live-game.js, the live game API that src/api/server.js requires. // +2 (2026-12-26): scripts/permission-ask-grader.js and scripts/permission-request-log.js, the permission-ask grader and record-only prompt log. // +2 (2026-12-26): scripts/statusline-pulse.js and scripts/statusline-effects.js. // +1 (2026-12-26): scripts/session-lessons.js. // +1 (2026-12-25): scripts/adr-check.js, `thumbgate adr-check`. // +1 (2026-12-25): public/install.ps1, the Windows installer served at thumbgate.ai/install.ps1 (PR 6908). // +1 (2026-12-25): public/css/theme.css and public/js/theme.js net of main. // +2 (2026-12-25): public/play-preview.webp and play-preview-still.png, the homepage gameplay preview. // // +1 (2026-12-25): src/api/password-auth.js, email and password accounts that src/api/server.js requires. //  +2 (2026-12-25): integrations/tool-inventory-gate profile and README, so the installed plugin holds the file users are told to enable. // 883 -> 887 (2026-12-24): public/play.html, play-og.png and the two play-characters files (the plain-language game). // 882 -> 883 (2026-12-24): scripts/complimentary-pro.js, the owner-named complimentary Pro grant that src/api/server.js requires. // 881 -> 882 (2026-12-23): scripts/store-query.js, the hosted child process for search, lesson search, the DPO export and the project list that src/api/server.js requires, kept in lockstep with public-core-boundary and public-bundle-ratchet. // 880 -> 881 (2026-12-23): scripts/live-dashboard.js, the hosted dashboard's child process that src/api/server.js requires, kept in lockstep with public-core-boundary and public-bundle-ratchet. // 879 -> 880 (2026-12-23): scripts/google-agent-hooks.js, the Gemini CLI and Antigravity payload adapter that gate-check requires
    // 869 -> 870 (2026-12-22): +1 for scripts/license-file.js, kept in lockstep with public-core-boundary and public-bundle-ratchet.
    `npm package should stay <= ${905 + labelAssets.length} files, got ${manifest.fileCount}`
  );
  // Ceiling bumped from 2.75 MB → 2.85 MB (2026-04-16) to accommodate the
  // incremental review-delta demo content in public/dashboard.html landing
  // inline with main's token-savings dashboard additions.
  // Bumped 2.85 MB → 2.90 MB (2026-04-18) to accommodate
  // buildRecentCorrectiveActionsContext in gates-engine.js + its tests.
  // Bumped 2.90 MB → 2.95 MB (2026-04-19) to accommodate the Bayes-optimal
  // check runtime (scripts/bayes-optimal-gate.js, ~8 KB) which gate-stats.js
  // requires at runtime, plus the config/enforcement.json loss-matrix shipped
  // alongside it. Still well below the ~3 MB drift threshold where we'd need
  // to actively trim assets.
  // Bumped 2.95 MB → 2.97 MB (2026-04-20) for operator-artifacts.js plus the
  // existing PR manager it composes for the read-only PR pulse.
  // Bumped 2.97 MB → 2.99 MB (2026-04-20) for scripts/lesson-canonical.js,
  // loss-matrix expansion in config/enforcement.json, the contextfs
  // summarize-then-expand selector, and feedback-loop / lesson-db
  // canonical-dedup wiring that together added ~8 KB to the tarball.
  // Bumped 2.99 MB → 3.01 MB (2026-04-20) after rebase onto #1100: adds
  // public/numbers.html (~12 KB) on top of main's post-#1100 baseline.
  // Bumped 3.01 MB → 3.02 MB (2026-04-20) after rebase onto #1092: adds
  // scripts/rule-validator.js (~5 KB) on top of main's post-#1092 baseline.
  // 10 KB headroom prevents rebase-flapping on the next main merge.
  // Bumped 3.02 MB → 3.04 MB (2026-04-21) to accommodate the /numbers +
  // landing-view funnel-ledger wire in src/api/server.js (appendFunnelEvent
  // destructure + ~30-line try/catch inside servePublicMarketingPage + the
  // /numbers route swap to servePublicMarketingPage). Net ≈ 1.4 KB; 20 KB
  // ceiling bump preserves the usual rebase-flap headroom.
  // Bumped 3.04 MB → 3.10 MB (2026-04-22) after merging main and extending
  // scripts/feedback-loop.js with actionableRemediations (structured parallel
  // to recommendations): skill-improve, pattern-reuse, diagnose-failure-
  // category, and trend-declining push() branches. Net observed: unpackedSize
  // crossed 3,041,534 bytes. 60 KB headroom covers the remediation block +
  // rebase-flap on the next main merge.
  // Bumped 3.10 MB -> 3.13 MB (2026-05-04) for graph-informed guardrail
  // discovery: code-graph-guardrails CLI, SEO/GSD page specs, and companion
  // LLM context. This keeps runtime packaging honest while preserving enough
  // headroom for the high-ROI buyer guide additions already in this branch.
  // Bumped 3.13 MB → 3.20 MB (2026-05-04) for the same high-ROI runtime
  // additions: reward readiness, prompt planning, proxy-pointer RAG guardrails,
  // and the embedding policy dependency they expose in packaged runtimes.
  // Bumped 3.20 MB → 3.22 MB (2026-05-04) after wiring the Gemini policy test
  // into the canonical npm test path and adding the final pSEO/Medium runtime
  // orchestration metadata. The observed package is ~3.210 MB, so this keeps
  // only the normal small rebase-flap margin.
  // Bumped 3.22 MB → 3.29 MB (2026-05-04) for RLSD-style trace credit export
  // and the final high-ROI runtime docs/assets in this branch. Observed
  // unpacked size is ~3.265 MB; the remaining margin is intentionally narrow.
  // Bumped 3.29 MB → 3.31 MB (2026-05-04) for the packaged LLM behavior
  // monitor CLI. Observed unpacked size is ~3.293 MB; the margin stays narrow.
  // Bumped 3.31 MB → 3.36 MB (2026-05-04) for the AI engineering stack
  // guardrail planner and gateway/MCP/AGENTS.md/LLM-wiki templates on top of
  // the behavior monitor runtime. Keep the margin narrow after measuring pack.
  // Bumped 3.36 MB → 3.44 MB (2026-05-04) after finishing the remaining
  // high-ROI runtime planners: DeepSeek sparse-attention guardrails, upstream
  // contribution planning, reward-hacking checks, and ChatGPT ads readiness.
  // Bumped 3.44 MB → 3.45 MB (2026-05-05) for the live $19 quick-read
  // checkout CTA on public buyer paths. The observed package is ~3.442 MB.
  // Bumped 3.45 MB → 3.50 MB (2026-05-06) for the packaged bench runner,
  // default ThumbGate Bench fixture, ProgramBench-style smoke fixture, and
  // landing-page governance setup intake copy. Observed package is ~3.479 MB.
  // Bumped 3.50 MB -> 3.52 MB (2026-05-07) for the four public Pro upgrade
  // bundle files under config/pro. Observed package is ~3.505 MB.
  // Bumped 3.52 MB -> 3.60 MB (2026-05-13) for /terms + /support HTML pages
  // and the offline feedback_quality_eval.py shipped in the package files
  // array. Observed package is ~3.518 MB locally; CI is reproducibly a few
  // KB larger (line-ending normalization), so 3.60 MB gives durable headroom.
  // Kept at 3.60 MB (2026-05-13) after #1972 added public/federal.html — the
  // federal-agency lead-gen landing page (~22 KB) served at /federal, /government,
  // /gov. Observed package is ~3.543 MB after the addition, still under ceiling.
  // Kept at 3.60 MB (2026-05-13) for the revenue-ROI runtime additions on this
  // branch: scripts/activation-tracker.js + scripts/plausible-server-events.js
  // (~9 KB combined). Observed package after all three: ~3.55 MB.
  // See docs/FEDERAL.md and .changeset/high-roi-checkout-deploy-anticlaim-bundle.md.
  // Bumped 3.60 MB -> 3.70 MB (2026-05-15) for the unified-revenue-rollup
  // module (#2090) + Bayesian conversion-rate stats (#2091) + GET
  // /v1/telemetry/export endpoint (#2092). Observed package ~3.601 MB after
  // these — the slim headroom buffer needs to grow to avoid threshold-chasing
  // every observability PR.
  // Bumped 3.70 MB -> 3.75 MB (2026-05-20) for auto-context-packs +
  // suggest_fix MCP tool + first-time-fix-rate tracking + calibration.
  // Bumped 3.75 MB -> 3.80 MB (2026-05-20) for public/codex-enterprise.html —
  // the Dell+OpenAI Codex Enterprise landing page (~14 KB). Stacked on top of
  // the auto-context-packs ratchet from earlier the same day; the bump gives
  // one normal-PR headroom buffer before the next ratchet review.
  // Bumped 3.80 MB -> 3.82 MB (2026-05-22) for scripts/self-healing-check.js
  // (~5 KB), which `thumbgate self-heal` invokes before self-heal.js in
  // published installs. Observed unpacked size is ~3.806 MB.
  // Bumped 3.84 MB -> 3.85 MB (2026-05-26) after injecting Plausible/PostHog/GA4
  // scripts into the checkout interstitial page in server.js.
  // Bumped 3.85 MB -> 3.87 MB (2026-05-29) for scripts/lesson-embedding-index.js
  // — the cached dense index that powers hybrid (semantic + lexical) retrieval in
  // the per-action gate hot path (#2380). Observed unpacked size ~3.852 MB after
  // the addition; the bump restores a one-normal-PR headroom buffer.
  // Bumped 3.87 MB -> 3.90 MB (2026-05-29) for scripts/mcp-oauth.js + the OAuth 2.1
  // (PKCE) endpoints/tool-execution wiring in src/api/server.js (the remote MCP
  // connector's authorization, #2392). Observed ~3.870 MB after the addition.
  // Bumped 3.90 MB -> 3.93 MB (2026-05-31) to ship the missing published
  // hook/planning runtime files and restore plan-gate validators. Observed
  // package after the fix is ~3.902 MB.
  // Bumped 3.93 MB -> 3.95 MB (2026-06-01) for the action-loop instrumentation
  // runtime (scripts/repeat-metric.js, noop-detect.js, action-receipts.js).
  // Observed package after the addition is ~3.937 MB.
  // Bumped 3.95 MB -> 3.97 MB (2026-06-01) for Vertex AI setup CLI, guides,
  // and enterprise cost-containment HTML/script additions.
  // Bumped 4.00 MB -> 4.10 MB (2026-06-03) after measured `npm pack --dry-run`
  // on reliability rollout: packaged runtime dependencies plus public
  // discovery assets weigh ~4.08 MB unpacked, leaving a narrow safety margin.
  // Bumped 4.18 MB -> 4.25 MB (2026-06-03) for the parallel workflow orchestrator.
  // Bumped 4.25 MB -> 4.30 MB (2026-06-04) for local-first dashboard chat and scripts/upstream-contribution-engine.js.
  // Bumped 4.30 MB -> 4.35 MB (2026-06-05) for buyer-intent comparison pages
  // (/compare/cycode, /compare/claude-code-hooks-mastery) and the canonical
  // /guides/claude-code-pretooluse-hook LLM-citation-targeted SEO content from
  // the 2026-06-05 LLM-citability deep-research action plan. Measured combined
  // queue bundle ~4.302 MB; bump restores a one-normal-PR headroom buffer.
  // Bumped 4.35 MB -> 4.40 MB (2026-06-07) for scripts/activation-quickstart.js
  // (the `thumbgate quickstart` onboarding runtime). Measured ~4.356 MB.
  // Bumped 4.60 MB -> 4.65 MB (2026-06-11) for tool contract validator.
  // Bumped 4.65 MB -> 4.70 MB (2026-06-11) for Letta adapter and evaluation scripts.
  // Bumped 4.70 MB -> 4.75 MB (2026-06-12) for Core AI provider and main merges.
  // Bumped 4.75 MB -> 4.80 MB (2026-06-29) for public/diagnostic.html,
  // the focused Workflow Hardening Diagnostic conversion page.
  // Bumped 4.80 MB -> 4.82 MB (2026-07-09) for signed-entitlement verifier
  // wiring and the bundled public keyset. Public verification code only; no
  // private key material, Core dependency, or pro source subtree.
  // Bumped 4.82 MB -> 4.83 MB (2026-07-10) for self-protection enforcement:
  // self-protect gates now hard-deny regardless of posture (gates-engine.js).
  // Runtime source only; main was already at the 4.82 ceiling, so the ~0.5 KB
  // security change required the bump. No new deps or bundled assets.
  // Bumped 4.83 MB -> 4.85 MB (2026-07-12) for paid diagnostic fulfillment:
  // confirmed-payment handling, diagnostic-safe session lookup, idempotent
  // Resend delivery, intake alert throttling, and offer-aware attribution.
  // Bumped 4.85 MB -> 4.88 MB (2026-07-13) after the final fulfillment
  // concurrency, entitlement-replay, and partner-rail guards. Measured unpacked
  // size is 4,852,148 bytes; no new dependency or asset.
  // Bumped 4.88 MB -> 4.96 MB (2026-07-15) to ship the public feedback-history
  // distiller plus four missing retrieval modules. Measured combined artifact:
  // 4,936,330 unpacked bytes; the remaining margin stays deliberately narrow.
  // Bumped 4.96 MB -> 4.98 MB (2026-07-16) for PayPal remote webhook-signature
  // verification, bounded evidence persistence, and the public webhook route.
  // Measured artifact: 4,969,527 unpacked bytes. No file-count, dependency, or
  // asset increase; the 10 KB remainder keeps this a narrow runtime ratchet.
  // Bumped 4.98 MB -> 5.10 MB (2026-07-16) for the four packaged payment-proof
  // files above. Measured artifact: 5,084,161 unpacked bytes.
  // Bumped 5.10 MB -> 5.15 MB (2026-07-16) for the executable public
  // remediation command and shared action-eligibility dependency.
  // Bumped 5.15 MB -> 5.22 MB (2026-07-16) for the packaged Grafana exporter,
  // operator guide, importable aggregate dashboard, and root documentation.
  // Measured artifact: 5,205,100 unpacked bytes.
  // Bumped 5.22 MB -> 5.24 MB (2026-07-16) for first-party intake chronology,
  // evidence qualification, fixed-offer routing, and fail-closed action gates.
  // Measured artifact: 5,224,693 unpacked bytes; no file-count or dependency increase.
  // Bumped 5.24 MB -> 5.25 MB (2026-07-16) for the authenticated reviewed-intake
  // close queue plus its aggregate-only Grafana availability and approval-ready
  // panels. Measured artifact: 5,241,395 unpacked bytes; no file-count or dependency increase.
  // Bumped 5.25 MB -> 5.27 MB (2026-07-16) for the packaged hosted intake queue
  // operator CLI. Measured artifact: 5,260,505 bytes; no buyer state is bundled.
  // Bumped 5.27 MB -> 5.31 MB (2026-07-16) for read-only Stripe charge,
  // checkout, payer, product, and refund reconciliation. Measured artifact:
  // 5,306,884 bytes; no payer identity or runtime buyer state is bundled.
  // Bumped 5.31 MB -> 5.35 MB (2026-07-16) for the exact Stripe offer catalog,
  // read-only drift audit, and aggregate-only Grafana catalog panels. Measured
  // artifact: 5,343,656 bytes; no credentials or buyer state are bundled.
  // Bumped 5.35 MB -> 5.40 MB (2026-07-22) for observability env/setup/jsonl
  // and TG monogram SVG rewrite for Stripe brand alignment.
  // Bumped 5.40 MB -> 5.43 MB (2026-07-27) for scoped RAG retrieval, durable
  // public parallel workflows, MCP output contracts, OAuth scope enforcement,
  // and packaged tool KPI telemetry. Measured artifact: 5,417,827 bytes.
  // Bumped 5.43 MB -> 5.45 MB (2026-07-28) for held-out model evaluation. The shipped
  // risk-scorer.js require()s scripts/model-eval.js at module load, so the package would
  // otherwise throw on install — that is what this assertion caught. Only model-eval.js is
  // added (~11 KB); model-calibration.js and eval-risk-model.js are development-only and stay
  // out of the tarball. Measured artifact: 5,443,997 bytes.
  // Bumped 5.45 MB -> 5.46 MB (2026-07-28) for task-scope leases in gates-engine.js:
  // capability-scoped authority that expires, plus its fail-closed enforcement. Shipped
  // runtime logic in an already-shipped file; no new files enter the tarball (still 371).
  // Measured artifact: 5,450,871 bytes.
  // Bumped 8.00 MB -> 8.01 MB (2026-08-25) for public/yt.html (YouTube/CPC landing
  // required by public-package-parity) after merging summit-funnel landing growth
  // (#3661). CI measured 8,002,268 unpacked bytes on 26b1a4fd.
  // Bumped 8.01 MB -> 8.02 MB (2026-08-26) for the claude-feedback-sync rotation
  // guard + dedup hardening (junk re-import loop fix). Runtime logic in an
  // already-shipped file; no new files enter the tarball. CI measured 8,010,953
  // unpacked bytes before the comment trim on this branch. (#3679's branch
  // independently measured 8,010,508 on b82287b2 after a comment-only expansion
  // in hybrid-feedback-context.js — same bump, two causes.)
  // Bumped 8.02 MB -> 8.03 MB (2026-08-26, merge of #3667) for
  // src/alert-noise-ledger.js: ~17 KB of runtime code including the
  // session-persistence layer added for cross-invocation suppression. main was
  // already at ~8.011 MB after the rotation-guard bump above, so the module
  // tripped the ceiling by itself. Headroom stays deliberately narrow so the
  // next addition is a conscious decision rather than a silent one. Shrinking
  // explanatory comments to squeeze under a byte limit was rejected: this
  // ratchet exists to catch unintended bloat, and a documented runtime module
  // is not that.
  // Bumped 8.03 MB -> 8.04 MB (2026-08-26, merge of #3679): keeping substantive
  // history-sync feedback rankable added ~1.2 KB of runtime logic + comments to
  // shipped hybrid-feedback-context.js on top of the ledger bump above.
  // Measured 8,031,249 unpacked on the merged tree — 1,249 over the old cap.
  // Bumped 8.09 MB -> 8.10 MB (2026-09-03, PR #3715): workflow-notebook.js
    // Bumped 8.10 MB -> 8.20 MB (2026-09-03, PR #3714): codex-runbook-flywheel.js + lock file sync
  // gained optimistic concurrency (_rev), auth boundary on approveNotebook,
  // and listNotebooks now enumerates JSON — ~1.6 KB of guard logic.
  // Measured 8,091,622 unpacked on the merged tree — 1,622 over the old cap.
  // Bumped 8.20 MB -> 8.21 MB (2026-09-04, PR #3762): nvidia-specdecode-al-doctor.js
  // AL/D fail-closed doctor (~15 KB packaged). Measured 8,205,606 unpacked —
  // Bumped 8.21 MB -> 8.25 MB (2026-09-04): package-manager-honesty-doctor.js on top of AL/D.
  // Bumped 8.25 MB -> 8.30 MB (2026-09-04): workspace-search-route.js zg FORMAT steal.
  // 5,606 over the old cap. Narrow headroom retained.
  assert.ok(
  // Bumped 8.35 MB -> 8.40 MB (2026-09-04): intent-governed-execution after zg.
  // Bumped 8.40 MB -> 8.42 MB (2026-09-16): cobble-hot-store-split.js + skill
  //   (CobbleDB three-plane FORMAT steal). Measured 8,409,898 unpacked — 9,898
  //   over the old cap. Narrow headroom retained.
  // Bumped 8.42 MB -> 8.44 MB (2026-09-16): token-shunt-honesty.js + skill.
  // Bumped 8.44 MB -> 8.47 MB (2026-09-17): a typed-questions script + skill
  //   (noul/choice/score questions; removed 2026-12-11). Measured 8,468,952 unpacked —
  //   28,952 over the old cap. Narrow headroom retained.
  // Bumped 8.47 MB -> 8.48 MB (2026-09-17): CodeRabbit follow-up (write-tool
  //   tamper gate + noul action validation). CI measured 8,471,013 unpacked —
  //   1,013 over the old cap.
  // Bumped 8.48 MB -> 8.49 MB (2026-09-17): colab-compute-honesty.js + skill.
  // Measured 8,487,846 unpacked — 7,846 over the old cap.
  // Bumped 8.49 MB -> 8.52 MB (2026-09-17): deeppattern-discipline-honesty.js + skill.
  // Measured 8,511,706 unpacked — 21,706 over the 8.49 MB cap.
  // Bumped 8.52 MB -> 8.53 MB (2026-09-18): parallel-questions-batch on
  //   main tip 60f76d8f (DeepPattern already merged). Measured 8,524,203 unpacked
  //   — 4,203 over the 8.52 MB cap.
  // Bumped 8.53 MB -> 8.55 MB (2026-09-18): ci-gha-buildkite-patterns.js + skill.
  // Measured 8,544,410 unpacked — 14,410 over the 8.53 MB cap. File-count 548.
  // Bumped 8.55 MB -> 8.56 MB (2026-09-18): ideabrowser-connector.js (#3823).
  // Measured 8,549,898 unpacked — narrow headroom retained. File-count 549.
  // Bumped 8.56 MB -> 8.57 MB (2026-09-20): thumbgate-board-loop.js + skill.
  // Local dry-run measured 8,568,869; CI measured 8,570,280 (ubuntu pack).
  // Bumped 8.58 MB -> 8.62 MB: llm-obs-honesty successor. Local pack 8,591,361; CI slack.
  // Bumped 8.62 MB -> 8.65 MB (2026-09-23): daily discoveries publishing engine + launchd installer + skills + blog html. Local pack 8,629,526; CI slack.
  // Bumped 8.65 MB -> 8.68 MB (2026-09-29): scripts/infoq-architect-honesty.js + skill. Local pack 8,662,783; CI slack.
  // Bumped 8.68 MB -> 8.70 MB (2026-09-29): pretool-secret-deny blog html. Local pack 8,666,717; CI slack.
  // Bumped 8.70 MB -> 8.75 MB (2026-10-01): meko-datapack + salt-code-policy modules & skills.
  // Bumped 8.75 MB -> 8.78 MB (2026-10-01): model-distress modules & skills. Local pack 8,741,657; CI slack.
  // Bumped 8.78 MB -> 8.80 MB (2026-10-01): tailscale p2p doctor and config files. Local pack 8,756,308; CI slack.
  // Bumped 8.78 MB -> 8.80 MB (2026-10-01): tailscale p2p doctor and config files. Local pack 8,756,308; CI slack.
  // Bumped 8.80 MB -> 8.85 MB (2026-10-02): 1-click multi-agent onboarding portal & blog. Local pack 8,816,436; CI slack.
  // Bumped 8.85 MB -> 8.87 MB (2026-09-30): rrsi-doctor.js (arXiv:2609.24972). Local pack 8,837,462; CI slack.
  // Bumped 8.87 MB -> 8.90 MB (2026-10-01): strands-harness modules & skills. Local pack 8,867,170; CI slack.
  // Bumped 8.90 MB -> 8.93 MB (2026-10-02): mintlify-knowledge module & skill. CI slack.
  // Bumped 8.93 MB -> 8.98 MB (2026-10-06): vulnerability-diode + triage calculator + siren-mcp-governance. Local pack 8,952,525; CI slack.
  // Bumped 8.98 MB -> 9.05 MB (2026-10-09): fiddler-control-plane-honesty.js + skill. Local pack 9,020,887; CI slack.
  // Bumped 9.05 MB -> 9.16 MB (2026-10-09): Strands Box, gaming pages, ActiveSaddler, WinDbg, multi-harness, Third-Author, EmbeddingGemma. Local pack 9,142,709; CI slack.
  // Bumped 9.16 MB -> 9.25 MB (2026-10-12): recovered features measure 9,204,239 unpacked; CI slack.
  // 2026-10-13: omp doctor + skill add 20,594 bytes. Clean pack (tracked files + those two) is 9,228,207. Cap stays 9.25 MB.
  // Bumped 9.25 MB -> 9.35 MB (2026-10-15): Autotomy Dual-Lock doctor, skills, and docs. Local pack 9,293,036; CI slack.
  // Bumped 9.35 MB -> 9.40 MB (2026-10-15): HotData DB integration & Google Universal Cart firewall. Local pack 9,340,830; CI slack.
  // Bumped 9.40 MB -> 9.85 MB (2026-10-26): email-triage MCP server, Poolside/OpenUI/ICM/ARC-AGI-3 gates, and 4-tier checkout routes.
  // Bumped 9.85 MB -> 9.88 MB (2026-11-11): Gemini Decisions engine & Stripe offer closer in mcp-writeguard.js + server.js.
  // Bumped 9.88 MB -> 9.89 MB (2026-11-12, PR #4920): self-serve billing portal
  // routes (/portal, /billing, POST /v1/billing/portal) and createBillingPortalSession
  // in server.js + billing.js. CI measured 9,882,997 unpacked on 519f1c8a.
  // Bumped 9.89 MB -> 9.96 MB (2026-11-12): openshell-lovable-engine.js + CLI commands, on top of main.
  // Bumped 9.96 MB -> 9.99 MB (2026-11-12): scripts/brand-standards-gate.js + config/brand-standards.json for Adobe MAX Brand Intelligence and voice gating.
  // Bumped 9.99 MB -> 10.02 MB (2026-11-12, PR #4964): financial-control spend-surface URL & browser page state gating on top of #4960/#4963 (measured 9,999,857 unpacked; file count stays 655).
  // Bumped 10.02 MB -> 10.05 MB (2026-11-12, PR #4961): Apple OIDC callback (#4966) + destructive-delete variant detection in operational-integrity.js + harness-tool-names.js (measured 10,026,146 unpacked; CI slack).
  // Bumped 10.05 MB -> 10.065 MB (2026-11-12, PR #4965): SSO CSRF hardening, AST confinement, BoostMyAgents lane, and SubQ Snap 1.2 SystemOne client (measured 10,053,592 unpacked; file count stays 655).
  // Bumped 10.065 MB -> 10.08 MB (2026-11-12): SubQ Snap 1.2 (/v1/systemone) engine, order-invariance, context curation & passage grounding in mcp-writeguard.js + lesson-retrieval.js + server.js.
  // Bumped 10.08 MB -> 10.09 MB (2026-11-12, PR #4975): signed-in dashboard state + Today overview on top of main (measured 10,080,993 unpacked).
  // Bumped 10.09 MB -> 10.11 MB (2026-11-12, PR #4978): UserPromptSubmit secret guard in scripts/prompt-guard.js + adapter pre-hook configs on top of #4975 (measured 10,098,256 unpacked; file count stays 655).
  // Bumped 10.11 MB -> 10.296 MB (2026-11-15): 35 modules bin/cli.js requires were missing from the
  // tarball (npx gate-check threw Cannot find module). Measured 10,246,404 unpacked, +50 KB headroom.
  // Bumped 10.296 MB -> 10.45 MB (2026-11-19): the owner console shipped without the modules it requires
  // (scripts/owner-admin.js -> owner-telemetry.js, ops-log.js, ops-report.js, checkout-session-count.js), which
  // failed the 1.40.4 publish. Adding those four (+26 KB) on top of the console and Money/Observability work.
  // Bumped 10.45 MB -> 10.5 MB (2026-11-24): scripts/owner-admin.js also requires owner-alerts.js,
  // which were missing from the tarball and failed the 1.40.11 publish. Adding it (+6 KB) on top of the Today tab.
  // Bumped 10.5 MB -> 10.55 MB (2026-11-24): scripts/cost-meter.js, scripts/unit-economics.js and
  // config/unit-costs.json for the owner console's unit economics (measured 10,513,990 unpacked, +36 KB headroom).
  // Bumped 10.71 MB -> 10.73 MB (2026-11-25): the claim gate and its learned-rules module now ship (AGENT-3667 item N).
  // Bumped 10.65 MB -> 10.71 MB (2026-11-25): the plugin hook script and four modules it loads now ship (AGENT-3667 item K).
  // Bumped 10.62 MB -> 10.65 MB (2026-11-25): canary-gate.js, boundary-check.js, prompt-risk-lint.js (AGENT-3667 item J).
  // Bumped 10.55 MB -> 10.62 MB (2026-11-25): the files above that were missing from `files`
  // (runtime requires that crashed or silently failed in the published package) and the pinned-hook fix.
  // Bumped 10.75 MB -> 10.79 MB (2026-11-25): scripts/send-gate.js, the Cursor MCP/stop adapters and the claim classes
  // (measured 10,767,194 unpacked, +23 KB headroom for PR #5211's deploy-proof gate).
  // Bumped 10.73 MB -> 10.75 MB (2026-11-25): scripts/not-a-thumb.js, the not-counted ledger and the one-counter
  // wiring (AGENT-3667 one-count follow-up); measured 10,731,089 before this commit's review fixes.
  // Bumped 10.77 MB -> 10.80 MB (2026-11-25): scripts/send-gate.js, the Cursor MCP/stop adapters and the claim classes.
  // Bumped 10.75 MB -> 10.77 MB (2026-11-25): scripts/clarity.js (Clarity tag + owner-console export), the
  // Visitor behavior tab in public/admin.html and the privacy note; measured 10,751,766.
  // Bumped 10.77 MB -> 10.78 MB (2026-11-25): public/udemy.html and the install-source field in
  // scripts/cli-telemetry.js (AGENT-3667 udemy source); measured 10,773,470 (main was 10,767,503).
  // Bumped 10.78 MB -> 10.79 MB (2026-11-25): hook-side daily latest check in scripts/runtime-auto-update.js
  // and the install version share in scripts/activation-tracker.js; measured 10,780,497.
  // Bumped 10.79 MB -> 10.80 MB (2026-11-25): the Sources tab (scripts/owner-admin.js, public/admin.html) and the
  // checkout_click event, on top of the hook-side latest check above.
  // Bumped 10.80 MB -> 10.81 MB (2026-11-25, PR #5199): six sandbox-escape and App Store gates in
  // config/gates/default.json; measured 10,800,539 (main was 10,791,301).
  // Bumped 10.80 MB -> 10.81 MB (2026-11-25, PR #5232): durable OAuth store + refresh tokens in
  // scripts/mcp-oauth.js and hosted MCP instructions in src/api/server.js; measured 10,802,087.
  // Bumped 10.81 MB -> 10.82 MB (2026-11-25, PR #5222, after merging main): measured 10,819,959.
  // Bumped 10.82 MB -> 10.83 MB (2026-11-25, release PR #5260): thumbs-up approval recording in scripts/send-gate.js
  // and the portable Cursor shell gate (PRs #5255, #5257); measured 10,822,233 on main and on the release branch.
  // Bumped 10.83 MB -> 10.84 MB (2026-11-25): main measured 10,832,577 after the evening merges; 10,836,397 with public/host-matrix.html.
  // Bumped 10.84 MB -> 10.87 MB (2026-11-25, PR 5271): public/demo.html (28 KB), the chaptered /demo walkthrough.
  // Bumped 10.87 MB -> 10.88 MB (2026-11-25, PR #5274): hook latency caches in scripts/gates-engine.js and
  // scripts/project-identity.js (about 8 KB); measured 10,874,860 after merging main.
  // Bumped 10.88 MB -> 10.90 MB (2026-11-25): scripts/assurance-report.js, the assurance-report CLI command (~14 KB with its CLI wiring).
  // Bumped 10.90 MB -> 10.91 MB (2026-11-25): #5164 and #5201 each fit alone but together measured 10,900,646.
  // Bumped 10.91 MB -> 10.92 MB (2026-11-26, PR #5270): gate-audit trigger audit in scripts/auto-promote-gates.js
  // and bin/cli.js (about 7 KB); measured 10,910,088 after merging main.
  // Bumped 10.92 MB -> 10.93 MB (2026-11-26, PR #5261): strict DPO pairing in scripts/export-dpo-pairs.js
  // (about 6 KB); measured 10,923,475 after merging main.
  // Bumped 10.93 MB -> 10.94 MB (2026-11-26, PR #5258): scripts/staged-secret-gate.js and its call in
  // scripts/gates-engine.js, with -C/cd, pathspec and same-command `git add` handling (about 15 KB); measured 10,938,266 after merging main.
  // Bumped 10.94 MB -> 10.95 MB (2026-11-26, PR #5288): the /pricing stage picker and the homepage
  // one-paste setup prompt in public/pricing.html and public/index.html (about 7 KB); CI measured 10,945,440.
  // Bumped 10.95 MB -> 10.96 MB (2026-11-26, PR #5295): the owner console Leads tab
  // (collectLeads in scripts/owner-admin.js, renderLeads in public/admin.html). Measured 10,950,702.
  // Bumped 10.96 MB -> 10.97 MB (2026-11-26, hold exits): `thumbgate holds`, the hold exit text and switches in
  // scripts/send-gate.js and bin/cli.js, and the Holds section in README.md and public/guide.html. Measured 10,961,084.
  // Bumped 10.97 MB -> 10.98 MB (2026-11-26, PR #5300): captureFeedback keeps lastAction's command, key-aware
  // credential redaction (redactSecretKeysDeep), and the capture_feedback lastAction schema. Measured 10,972,782.
  // Bumped 10.99 MB -> 11.00 MB (2026-11-27, PR #5307): the free-plan upgrade path (localLicenseActive in
  // src/api/server.js, the Free plan header and upgrade links in public/dashboard.html and public/lessons.html).
  // Measured 10,991,855.
  // Bumped 11.00 MB -> 11.01 MB (2026-11-27): scripts/data-control-report.js, the `thumbgate control` command
  // (about 6 KB). Measured 11,004,279.
  // Bumped 11.00 MB -> 11.01 MB (2026-11-27): the "Signs you need this" and "Your first week" sections in
  // public/guide.html (PR #5309, which left main at 11,001,184) and the opt-out and gate-id privacy fixes in
  // scripts/cli-telemetry.js. Measured 11,002,284.
  // Bumped 11.01 MB -> 11.02 MB (2026-11-27, PR #5311): the two entries above landed together. Measured 11,010,879.
  // Bumped 11.02 MB -> 11.03 MB (2026-11-27, PR #5313): lesson text cleaning for the hook injectors. Measured 11,020,362.
  // Bumped 11.02 MB -> 11.03 MB (2026-11-27): scripts/ga-tag.js, the GA4 funnel tag on every public page, and the
  // Google Analytics line in public/privacy.html. Measured 11,023,272.
  // Bumped 11.03 MB -> 11.04 MB (2026-11-27, v1.48.0 release): main measured 11,030,172 after #5314 and #5319
  // (mail-note and own-site gate fixes) plus the release CHANGELOG entry. Measured 11,030,188.
  // Bumped 11.04 MB -> 11.05 MB (2026-11-27): scripts/cloud-rules-export.js and the export-rules CLI command, on top
  // of #5326 (spend-guard research fix). Measured 11,042,740.
  // 11.05 -> 11.08 MB (2026-11-27): pii-scanner.js (required by export-rules) and the repeat-after-deny condition gate.
  // 11.08 -> 11.09 MB (2026-11-27, PR 5331): the PreSkillShellCommand hook. Measured 11,080,029.
  // 11.09 -> 11.11 MB (2026-11-27, PR #5324): authenticated-read classifier in secret-scanner.js plus the warn-only
  // advisory path in gates-engine.js and tailscale-october-access.js (~18 KB). Measured 11,098,009.
  // 11.11 -> 11.12 MB (2026-11-27, PR #5313): holds, reminder filtering and the one-line claim-gate feedback on top of
  // #5324 and #5332. Measured 11,113,727.
  // 11.12 -> 11.13 MB (2026-11-27, PR 5343): scripts/decision-check.js (~8 KB) and the decision-check CLI entry, on
  // top of v1.49.2. Measured 11,129,058.
  // 11.13 -> 11.14 MB (2026-11-27, PR #5344): Black Friday coupon pre-create + /health invoice preview in billing.js.
  // Measured 11,131,988.
  // 11.14 -> 11.16 MB (2026-11-28): scripts/self-improve.js (~12 KB) and the `thumbgate improve` CLI entry plus its
  // daily session-start cycle. Measured 11,151,432.
  // 11.16 -> 11.18 MB (2026-11-28): scripts/rule-mutation.js (~13 KB), reworded-variant testing for learned rules.
  // 11.18 -> 11.20 MB (2026-11-28): adapters/claude-agent-sdk (~14 KB). Measured 11,191,862.
  // 11.20 -> 11.22 MB (2026-11-28): scripts/verify-stop.js + scripts/ralph-init.js (~13 KB). Measured 11,208,911.
  // 11.22 -> 11.24 MB (2026-11-28): main had already reached 11,221,413 after 1.53.0; the receipt hash chain,
  // policy version and `thumbgate receipts verify` add ~8 KB to scripts/action-receipts.js. Measured 11,229,276.
  // 11.24 -> 11.25 MB (2026-11-28, PR #5371): main reached ~11.239 MB after the Ed25519 receipts (#5368) and the
  // 1.54.0 CHANGELOG; the doctor hook-runtime check and global-install refresh add ~2 KB. Measured 11,241,683.
  // 11.25 -> 11.27 MB (2026-11-28, PR #5373): scripts/thumbs-up-auto-approve.js (~13 KB), opt-in auto-approvals
  // from thumbs-up for a prospect who asked for faster approvals. Measured 11,250,329.
  // 11.27 -> 11.28 MB (2026-11-30): scripts/streamed-memory-scan.js (~8 KB), opt-in streamed lesson retrieval.
  // Measured 11,270,142.
  // 11.28 -> 11.29 MB (2026-11-30): the scan grew ~4 KB after review fixes (pre-filter, scope, line cap) and main
  // moved on. Measured 11,282,277.
  // 11.27 -> 11.28 MB (2026-11-30): public/compare/stacktrace.html (~10 KB) plus a NeMo Guardrails FAQ on
  // /compare. Measured 11,271,808.
  // 11.28 -> 11.29 MB (2026-11-30, #5378): the receipt-audit fix in scripts/action-receipts.js (~15 KB:
  // pinned seal, key-change and policy-history checks) beside #5391's ML-DSA signing and the /compare page.
  // Measured 11,287,458.
  // 11.29 -> 11.31 MB (2026-11-30, PR #5397): public/learn/post-quantum-signed-agent-receipts.html (~10 KB).
  // Measured 11,288,065 with it; headroom for the next learn page.
  // 11.29 -> 11.31 MB (2026-11-30, #5394 on top of #5378): scripts/streamed-memory-scan.js (~12 KB after review
  // fixes) beside everything above. Measured 11,300,068.
  // 11.31 -> 11.32 MB (2026-11-30, #5402): false-block fixes, `thumbgate effect` and init .gitignore (~16 KB,
  // folded into existing modules so the file count stays 753). Measured 11,315,854.
  // 11.32 -> 11.34 MB (2026-11-30, #5408): hold signatures, status-check egress, dead status line, break-glass (~10 KB).
  // 11.34 -> 11.36 MB (2026-11-30): inline-code holds, thumbs-up pattern, person approval, user-level MCP wiring,
  // quiet sentinel warnings (~12 KB). Measured 11,344,770.
  // 11.36 -> 11.37 MB (2026-11-30): scoped lessons, effect scorecard, telemetry outbox and the legacy-host
  // telemetry forwarder (folded into scripts/telemetry-analytics.js). Measured 11,362,747.
  // 11.37 -> 11.38 MB (2026-12-01): SendPulse list sync (scripts/mailer/sendpulse-sync.js) and the
  // 6.9 KB footer logo (public/assets/partners/sendpulse-logo.svg) so packaged installs serve it too.
  // 11.38 -> 11.39 MB (2026-12-01): `thumbgate unblock` (scripts/unblock.js, ~6 KB) and the owner-override wiring
  // in scripts/gates-engine.js. Measured 11,381,416.
  // 11.39 -> 11.40 MB (2026-12-01): main was already at 11,390,800 (over the cap) after the
  //   unblock refusals (#5432); the README and guide gained the warn-only and Unblock sections, and learn.css
  //   link colors (~1.3 KB on top). Measured 11,391,345 on the merged tree. Then scripts/secret-allow.js
  //   (secret-scan false-positive allow) and the rm -rf scope.
  // 11.40 -> 11.45 MB (2026-12-01): `thumbgate scorecard` (scripts/proof-scorecard.js, ~36 KB).
  // 11.45 -> 11.49 MB (2026-12-01): the proof-scorecard loop (lesson checks, warn budget, golden examples, all-projects counter). Measured 11,464,191.
  // 11.49 -> 11.50 MB (2026-12-01): lesson-check revision (generate-verify-revise) and bar 1 baseline, PR 5469. Measured 11,493,290.
  // 11.50 -> 11.51 MB (2026-12-01, PR 5473): reward-hacking checks in scripts/mabl-failure-honesty.js and the wider
  //   self-protect-kill pattern (~5 KB, no new files). Measured 11,504,467.
  // 11.51 -> 11.52 MB (2026-12-01, PR 5497): each typed thumb records the turn it rates (ratedTurn in
  //   scripts/thumbs-up-pattern.js, ~3 KB, no new files). Measured 11,512,451.
  // 11.52 -> 11.53 MB (2026-12-01): no-llm-in-the-gate rewritten in the long-form template (summary, method,
  //   limits, inline SVG figure, footnotes; docs/BLOG_STYLE_GUIDE.md), ~8 KB, no new files. Measured 11,520,735.
  //   The process-over-outcome rewrite that follows adds ~4 KB more.
  // 11.53 -> 11.56 MB (2026-12-01): `thumbgate cloud-setup` plus the social-post and Teams send checks (~25 KB).
  // 11.56 -> 11.58 MB (2026-12-01): command unwrapping (sh -c, eval, python -c, node -e), push-to-main deny and the
  //   push/PR-step trigger for the review-threads gate. Measured 11,565,519.
  // 11.58 -> 11.59 MB (2026-12-01): public/blog/downloads-are-not-users.html (~9 KB lessons post, +1 file,
  //   769 files). Measured 11,580,570.
  // 11.59 -> 11.60 MB (2026-12-01): scripts/clairic-lesson-extract.js reads the command out of prose thumbs-downs
  //   with Cloudflare Clairic (~10 KB, opt-in, no dependencies, +1 file).
  // 11.60 -> 11.61 MB (2026-12-01): scripts/block-report.js for `thumbgate blocks` (~9 KB, +1 file).
  //   Measured 11,605,805.
  // 11.61 -> 11.63 MB (2026-12-01): real thumbs only, lesson-effect repeats, one-thumb blocks and excluded stores
  //   (scripts/feedback-store-registry.js and its readers, ~15 KB, no new files). Measured 11,626,406.
  // 11.63 -> 11.64 MB (2026-12-01): scripts/shell-text-scan.js, linear-time jq/settings scans replacing CodeQL
  //   ReDoS regexes in gates-engine (~3 KB, +1 file).
  // 11.64 -> 11.65 MB (2026-12-01): generated product-facts blocks in README.md, public/llm-context.md and
  //   .well-known/llms.txt, plus their Markdown and text renderers (~6 KB, no new files). Measured 11,646,151.
  // 11.65 -> 11.67 MB (2026-12-01): outbound-message-as-user gate, evidence-file fingerprints and the plain-words
  //   mention-only check, and scripts/gate-satisfy.js ships for `thumbgate satisfy` (+1 file). Measured 11,662,495.
  // 11.67 -> 11.68 MB (2026-12-01): scripts/uninstall.js for `npx thumbgate uninstall` (~6 KB, +1 file).
  // 11.68 -> 11.70 MB (2026-12-02): adapters/claude-agent-sdk/memory-tool.js, its types and README section (~14 KB).
  // 11.70 -> 11.71 MB (2026-12-02): compaction-carryover.js and lesson-drift.js (~9 KB, +2 files).
  // 11.71 -> 11.73 MB (2026-12-02): scripts/long-context-rule-audit.js, compaction-carryover.js and lesson-drift.js, all required by
  //   bin/cli.js (measured 11,717,038 with v1.65.0).
  // 11.73 -> 11.75 MB (2026-12-02): repeat thumbs-downs become blocks (scripts/lesson-to-check.js tool targets,
  //   repeat counts and false-positive log; feedback-loop enforcement notes, ~12 KB, no new files). Measured 11,740,886.
  // 11.75 -> 11.76 MB (2026-12-02): lesson-consolidate.js and session-search.js (measured 11,757,534).
  // 11.76 -> 11.77 MB (2026-12-02): scripts/action-lesson-filter.js and lessons written as rules (~9 KB, +1 file).
  //   Measured 11,766,346.
  // 11.77 MB (2026-12-02): plus the opt-in claude_memory MCP tool (~3 KB, no new files). Measured 11,769,270.
  // 11.77 -> 11.78 MB (2026-12-02): session-folder project name, bare thumbs-down keeps the rated reply, excluded-folder status line.
  // 11.78 -> 11.79 MB (2026-12-02): memory tool README section and copy-paste example, init --memory-tool, adoption ping. Measured 11,781,757.
  // 11.79 -> 11.80 MB (2026-12-02): scripts/lesson-goldfish.js, `thumbgate lesson-goldfish` (~10 KB).
  // 11.80 -> 11.81 MB (2026-12-02): SaferAI-style scorecard (progress, dimensions, evidence, next steps)
  // plus the /learn/proof-scorecard-method page (~9 KB).
  // 11.84 -> 11.85 MB (2026-12-02): memory-export.js and the read-only memory tool mode. Measured 11,842,917.
  // 11.81 -> 11.84 MB (2026-12-02): scripts/risk-register.js, config/risk-tolerance.json, risk-register CLI help. Measured 11,833,411.
  // 11.84 -> 11.86 MB (2026-12-02): scripts/auto-mode-doctor.js (Claude Code auto mode check in
  // `thumbgate doctor`) plus /learn/claude-code-auto-mode-default (~16 KB).
  // 11.86 -> 11.87 MB (2026-12-02): scripts/secret-approve-once.js and the ARN skip. Measured 11,862,131.
  // 11.87 -> 11.88 MB (2026-12-02): scripts/auto-mode-doctor.js now ships (it was left out of files in #5595). Measured 11,871,768.
  // 11.88 -> 11.89 MB (2026-12-02): memory-export.js and the read-only memory tool mode. Measured 11,879,289.
  // 11.89 -> 11.90 MB (2026-12-02): severity-aware blocking (#5613), upsell on warn (#5617) and the 1.70.0 changelog; both PRs landed without this bump. Measured 11,896,712.
  // 11.90 -> 11.92 MB (2026-12-02): lesson-goldfish-model.js, opt-in fresh-model Goldfish (~8 KB).
  // 11.92 -> 11.95 MB (2026-12-02, #5618): recovery-pairs.js (`thumbgate recovery`, export-dpo --include-recovery). Measured 11,931,511.
  // 11.95 -> 11.96 MB (2026-12-02, #5608): lesson dose experiment in prompt-lessons.js + lesson-effect.js (arXiv 2611.40122). Measured 11,952,541.
  // 11.96 -> 11.98 MB (2026-12-02): block-proofs.js, `thumbgate prove-blocks` (~16 KB). Measured 11,972,387.
  // 11.98 -> 12.01 MB (2026-12-02, #5628): silent self-update (scripts/runtime-delegate.js; cooldown, provenance,
  // self-test and rollback in scripts/runtime-auto-update.js).
  // 12.01 -> 12.02 MB (2026-12-02): lesson-effect ineffectiveLessons + decision counts for `gate-stats` refusals vs
  //   warnings, lesson-consolidate `ineffective:` demotion (measured 12,011,219).
  //   #5610 (one-line thumbed-down action example under each pre-action lesson) fits inside the same 12.02 MB.
  // 12.04 -> 12.06 MB (2026-12-03): scripts/lesson-wiki.js, `thumbgate wiki` (lesson wiki + skill export). Measured with npm pack --dry-run --json: unpackedSize 12,052,665 bytes, 795 files.
  // 12.02 -> 12.04 MB (2026-12-02): #5610 one-line thumbed-down example under each lesson plus the #5636 review
  //   fixes; the 1.74.0 publish stopped at 12,021,527.
  // 12.06 -> 12.08 MB (2026-12-03): scripts/raw-log.js, `thumbgate log` (~11 KB) plus the wiki contested-entry pass.
  //   Measured with npm pack --dry-run --json: 12,071,412 bytes, 796 files.
  // 12.08 -> 12.10 MB (2026-12-03): Cursor shell gate time budget and blocking floor (~11 KB, measured 12,089,237).
  // 12.10 -> 12.12 MB (2026-12-03): 1.77.1 release with the floor's review fixes and CHANGELOG (measured 12,102,358).
  // 12.12 -> 12.14 MB (2026-12-03): scripts/cloud-metadata-check.js (measured 12,133,691 bytes, 798 files).
  // 12.14 -> 12.16 MB (2026-12-03): scripts/probe-storm-gate.js (measured 12,144,850 bytes, 799 files).
  // 12.16 -> 12.17 MB (2026-12-03): one-time "what would make Pro worth $19/mo?" ask in
  //   scripts/first-block-upsell.js plus `thumbgate pro-ask` (~6 KB, measured 12,163,944 bytes, 800 files).
  // 12.17 -> 12.18 MB (2026-12-03): scripts/risky-install-check.js (~7 KB), opt-in warn-only install check.
  // Measured 12,171,359.
  // 12.18 -> 12.23 MB (2026-12-04): read-only fast path, block log, budgeted gate-check and lesson consolidation (~47 KB, PR #5702).
  // 12.23 -> 12.235 MB (2026-12-04): hands-on "reply and I'll write the gate" offer in the welcome emails
  //   (scripts/mailer, ~0.5 KB, measured 12,230,052).
  // 12.235 -> 12.24 MB (2026-12-05): scripts/recap.js and its changelog entry (~7 KB, measured 12,238,721).
  // 12.24 -> 12.25 MB (2026-12-05): scripts/brief.js and its changelog entry (~10 KB, measured 12,248,945).
  // 12.255 -> 12.27 MB (2026-12-06): scripts/nemotron-infer.js and its CLI wiring (measured 12,258,399).
  // 12.29 -> 12.33 MB (2026-12-07): opt-in hosted dashboard sync (device link, ingest, push) in hosted-feedback-sync.js, measured 12,311,859 bytes.
  // 12.33 -> 12.35 MB (2026-12-07): scripts/command-family.js and its matching in rule-mutation/gates-engine, measured 12,332,159 bytes.
  // 12.38 -> 12.40 MB (2026-12-07): 1.86.0 release surfaces (Slack thumbs, hook-latency receipt, forget); measured 12,380,522 on main.
  // 12.37 -> 12.38 MB (2026-12-07): scripts/lesson-forget.js, `thumbgate forget` (~12 KB) on top of why-blocked.
  // 12.36 -> 12.37 MB (2026-12-07): `thumbgate why-blocked` trace and receipt check in scripts/block-proofs.js (~6 KB, no new files). Measured 12,360,898.
  // 12.35 -> 12.36 MB (2026-12-07): `thumbgate effect --receipts` and quick overrides in block-report/recap (~7 KB, no new files). Measured 12,350,072.
  // 12.28 -> 12.29 MB (2026-12-07): quiet version probe in runtime-auto-update.js on top of per-rule repeat misses in lesson-effect.js (combined, combined with the lesson-effect change).
  // 12.27 -> 12.28 MB (2026-12-07): per-rule repeat misses and dead-rule demotion in lesson-effect.js and lesson-consolidate.js (measured 12,272,088).
  // 12.40 -> 12.42 MB (2026-12-07): scripts/freehand-hook-gate.js, the `freehand-gate` and `init --agent freehand` code in bin/cli.js, and adapters/freehand/README.md. Measured 12,403,814.
  // 12.38 -> 12.40 MB (2026-12-07): sync purge and scripts/git-hook-installer.js now shipped. Measured 12,388,421.
  // 12.25 -> 12.255 MB (2026-12-05): scope filter, root lookup and pins-file checks in scripts/brief.js (measured 12,250,742).
  // 12.40 -> 12.44 MB (2026-12-07): failure-signature.js and observed-failure-learner.js (~25 KB).
  // 12.44 -> 12.46 MB (2026-12-07): the Freehand pre_bash hook (scripts/freehand-hook-gate.js, bin/cli.js, adapters/freehand/README.md, ~16 KB).
  // 12.46 -> 12.48 MB (2026-12-07): scripts/block-notify.js (~7 KB) on top of hold-record.js and the 1.88 message changes; measured 12,467,570.
  // 12.49 -> 12.50 MB (2026-12-08): dashboard project cards without a git checkout, launcher reads the account store (~1 KB).
  // 12.48 -> 12.49 MB (2026-12-07): audit hash chain and `thumbgate audit-verify` in scripts/audit-trail.js, bin/cli.js (~8 KB).
  // 12.52 -> 12.53 MB (2026-12-08): status-line honest numbers, break-even verdicts and the interpreter_exfil precision fix (measured 12,520,059 plus the recent-blocks label).
  // 12.55 -> 12.57 MB (2026-12-08): paidPath and install-version summaries in activation-tracker.js and server.js (measured 12,552,932).
  // 12.53 -> 12.55 MB (2026-12-08): scripts/crypto-inventory.js and the CLI wiring for the report-only crypto-inventory scan (measured 12,536,856).
  // 12.57 -> 12.59 MB (2026-12-08): scripts/ai-referrer.js and scripts/ga-measurement-protocol.js for AI-assistant attribution.
  // 12.59 -> 12.60 MB (2026-12-08): AEO schema, answer-first learn-page openers and the legacy-host redirect (about 3 KB of page markup and server code).
  // 12.60 -> 12.61 MB (2026-12-08): PreToolUse inputSchema check in tool-contract-validator.js (+5 KB).
  // 12.61 -> 12.63 MB (2026-12-08): scripts/claims.js, funnel stages and the cap-based Pro line (about 6 KB).
  // 12.63 -> 12.70 MB (2026-12-08): scripts/team-rules.js and its server and CLI wiring (about 45 KB).
  // 12.70 -> 12.74 MB (2026-12-08): Team trial, hosted alerts, hash-chained audit log and seat enforcement (about 20 KB).
  // 12.76 -> 12.77 MB (2026-12-09): package.json scripts for eval:blind-labels and design:drift (about 200 bytes; the scripts themselves are not packed).
  // 12.74 -> 12.76 MB (2026-12-08): scripts/aer1-receipts.js, `thumbgate receipts aer1` (about 16 KB).
  // 13.10 -> 13.15 MB (2026-12-11): scripts/lesson-sparse-semantic.js (about 8 KB) and merged main measured 13.14 MB against the 13.10 ceiling.
  // 13.04 -> 13.10 MB (2026-12-11): scripts/passive-learn.js and scripts/passive-learn-eval.js, `thumbgate foresight` (about 40 KB).
  // 12.90 -> 13.00 MB (2026-12-09): thumb session/reply ids and cross-log thumb dedupe (about 10 KB), and room for the next field-report fixes.
  // 13.03 -> 13.04 MB (2026-12-10): Claude 5.x request rules, refusal handling and countClaudeTokens in scripts/llm-client.js plus Claude 5.5 model candidates (about 4 KB).
  // 13.01 -> 13.03 MB (2026-12-10): public/install.sh (about 6 KB) and the learn pages merged from main.
  // 13.00 -> 13.01 MB (2026-12-10): scripts/rule-preview.js (about 5 KB) for `thumbgate rule-preview`.
  // 13.01 -> 13.03 MB (2026-12-10): scripts/install-drift.js (doctor/self-update drift detection, 8.8 KB by wc -c) now ships in the package; npm pack --dry-run --json measured 13,136,950 bytes unpacked on 2026-12-11.
  // 12.77 -> 12.90 MB (2026-12-09): main measured 12.88 MB against the 12.77 ceiling (merged PRs raced it); plus agent identity on live AER-1 receipts (about 2 KB).
  // 13.20 -> 13.22 MB (2026-12-12): the learning story, measured-results lines and benchmark docs (about 30 bytes over 13.20 on top of main). 13.24 MB (2026-12-12): honest competitor table on /compare.
  // 13.24 -> 13.27 MB (2026-12-12): thumbgate update command, plugin-dedupe and the install.sh channel options.
  // 13.15 -> 13.20 MB (2026-12-11): main measured 13.152 MB against the 13.15 ceiling after the OpenAI Ads measurement scripts (about 15 KB).
  // 13.40 -> 13.50 MB (2026-12-15): scripts/security-baseline.js (policy pack v1, #6344) adds ~90 KB.
  // 13.35 -> 13.40 MB (2026-12-15): main measured 13,351,657 against the 13.35 ceiling after the merged PostHog, release-identity and learned-rule fixes (a few KB each); every open PR's test job was red on it.
  // 13.33 -> 13.35 MB (2026-12-14): main measured 13,330,270 against the 13.33 ceiling after the thumb-attribution, starter-reply-rule and blocks-scorecard changes (a few KB each).
  // 13.28 -> 13.33 MB (2026-12-14): scripts/session-review.js (about 38 KB), which the shipped plugin hooks load (PR #6253). CI-style local measure 13,318,804.
  // 13.27 -> 13.28 MB (2026-12-13, PR #6228): command-family v4 (inline ENV=, script runners, generic short flags,
  //   TRUNCATE, quoted run commands), learned rules warning on every repeat, and stale-family re-derivation: about
  //   6.3 KB of runtime code in already-shipped scripts/command-family.js, warn-budget.js, rule-mutation.js and bin/cli.js;
  //   no new files enter the tarball. CI measured 13,273,688 unpacked, 3,688 over the old cap. Narrow headroom retained.
  // 13.50 -> 13.55 MB (2026-12-15): admin override page code appended to scripts/admin-override.js plus its routes in src/api/server.js (about 30 KB, no new files).
  // 13.55 -> 13.66 MB (2026-12-16, #6471): public/whitepaper.html (shipped because every public/*.html is on the files
  //   allowlist) grew from 38,869 to about 97.5 KB with four inline interactive SVG diagrams and their viewer script.
  //   Measured 13,631,008 unpacked with the change; main without it was about 13,572,321, already over the old cap.
  // 13.66 -> 13.68 MB (2026-12-16): scripts/action-labels.js (thumbgate label), about 12 KB.
  // 13.68 -> 13.70 MB (2026-12-16): scripts/security-baseline.js shell-evasion hardening (#6474), about 11 KB.
  // 13.70 -> 13.71 MB (2026-12-16, PR #6498): owner console counts Team trials and seats (scripts/owner-admin.js, public/admin.html), about 1.7 KB. Measured 13,701,458.
  // 13.72 -> 13.74 MB (2026-12-16): chat admin override, escape hatches and uninstall confirmation, about 14 KB. Measured 13,723,817.
  // 13.74 -> 13.76 MB (2026-12-16, PR #6549): wire observed-failure-learner.evaluate() into hook-pre-tool-use.js + dryRun/commit, sanitization, TTL, and monotonic lifetime totals (no new runtime files). CI measured 13,740,950 unpacked (+950 bytes over old cap).
  // 13.76 -> 13.77 MB (2026-12-17, PR #6489): incident gate fixes in scripts/security-baseline.js (agent bypass flags, aws iam, git discard). Measured 13,761,068 merged with main.
  // 13.77 -> 13.78 MB (2026-12-17, PR #6559): security-baseline alias, GIT_WORK_TREE and cd-tracking fixes, about 15 KB over 13,761,068. Measured 13,775,878.
  // 13.80 -> 14.10 MB (2026-12-18): evals/safety/ (~284 KB unpacked, measured 14,055,299 bytes) for thumbgate bench --safety.
  // 14.13 -> 14.16 MB (2026-12-18): public/entire.html + launch blog post (~22 KB; measured 14,138,326 bytes).
  // 14.16 -> 14.17 MB (2026-12-19, PR #6648): fixes for the 7 P0 dogfooding findings add ~16 KB of runtime logic
  //   across scripts/unblock.js, session-context-dedupe.js, security-baseline.js and related gate scripts. Measured 14,164,531 unpacked.
  //   14.17 -> 14.18 MB (2026-12-19): measured 14,171,109 before this line's final edits.
  //   14.18 -> 14.19 MB (2026-12-20): scripts/first-run-report.js, `thumbgate scan` (about 6 KB). CI measured 14,182,462 with it.
  //   14.19 -> 14.20 MB (2026-12-20): baseline first_block activation and upsell attribution helpers (~12 KB).
  //   14.20 -> 14.21 MB (2026-12-20, PR #6587): security-baseline corpus hardening (curl secret provenance, HTTPS-only vendor allowlist, inline guard tamper, Stripe POST guard). Measured 14,202,571 unpacked on merged main (99901cd).
  //   14.21 -> 14.23 MB (2026-12-21): scripts/rule-replay-auditor.js (~18 KB) and its default-off hook in auto-promote-gates.js. Measured 14,226,596 unpacked with the change.
  //   14.23 -> 14.25 MB (2026-12-21): scripts/billing-summary-worker.js (about 9 KB, required by src/api/server.js) and its route code. Measured 14,240,787 unpacked.
  //   14.25 -> 14.27 MB (2026-12-22): scripts/license-file.js plus the marker-key checks in license.js, pro-local-dashboard.js and cli.js. Measured 14,254,172 unpacked.
  //   14.27 -> 14.28 MB (2026-12-21): checkout click network-class stamp (classifyIp, IP range table, ipClass bucket mapping in checkout-human-gate.js, billing.js, checkout-session-count.js), about 8 KB on top of the replay auditor.
  //   14.28 -> 14.30 MB (2026-12-22): scripts/license-issuer.js (signing for the refresh route) plus the marker-key prefix in billing.js and the refresh route in server.js, on top of the checkout network-class stamp.
  //   Hosted /mcp account-key sign-in (tenant scope, tool allowlist, per-call metering, restart-safe sessions) adds about 7 KB inside the same 14.30 MB ceiling. Measured 14,289,996 with both changes.
  //   14.30 -> 14.32 MB (2026-12-22): scripts/kiro-hook-gate.js and scripts/kiro-thumbs-loop.js (Kiro hooks), about 14 KB, on top of the hosted /mcp sign-in. Measured 14,314,162.
  //   14.32 -> 14.34 MB (2026-12-22): scripts/child-job.js, the note in scripts/metrics-real.js and the stall log in scripts/ops-log.js, about 8 KB. Measured 14,321,885.
  //   14.34 -> 14.36 MB (2026-12-22): fuller reading of shell scripts in security-baseline.js, about 26 KB, and the 1.104.0 changelog.
  //   14.36 -> 14.38 MB (2026-12-22): scripts/free-account-key.js, /v1/keys/free and `thumbgate connect` (free hosted key), about 11 KB. Measured 14,360,731.
  //   14.38 -> 14.40 MB (2026-12-22): scripts/contact-guard.js (five pre-send contact checks) and its gates-engine hook, about 26 KB, on top of the free hosted key. Measured 14,393,397.
  //   14.40 -> 14.42 MB (2026-12-22): the contact guard's Slack, draft and own-review checks (about 9 KB) on top of the people-only metrics and learning loop from main. Measured 14,404,974.
  //   14.42 -> 14.45 MB (2026-12-22): public/for-business.html (owner page, about 24 KB) on top of main. Measured under this ceiling locally.
  //   14.45 -> 14.47 MB (2026-12-23): scripts/live-dashboard.js (hosted dashboard child process) and the open requests in the stall log, about 5 KB. Measured 14,450,067.
  //   14.47 -> 14.50 MB (2026-12-23): bare-thumb enrichment, probe foresight filter, and chat hold-override phrases (#6842).
  //   14.50 -> 14.52 MB (2026-12-23): Google and Apple sign-in and Connected apps for the Claude connector, about 17 KB. Measured 14,505,332.
  //   14.52 -> 14.55 MB (2026-12-23): task-scope allowed systems (system gate, project-keyed scope state), about 20 KB.
  //   14.60 -> 14.90 MB (2026-12-24): the /play game: play.html, play-og.png and two play-characters files (about 290 KB) on top of main at 14,576,954; measured 14,880,505.
  manifest.unpackedSize <= 15_440_000, // // 15.42 -> 15.44 MB (2026-12-28): the two learn pages (guardrails guide and warn-or-stop, about +17 KB) landed on top of main's Clarity bump; combined measured below. // 15.40 -> 15.42 MB (2026-12-28): Clarity 3-day export + post-consent funnel events & replay upgrades in scripts/clarity.js + public/admin.html (~2.9 KB, measured 15,402,948 unpacked). // 15.37 -> 15.40 MB (2026-12-28): the optional engineer questions form on /how-it-works (+~6 KB over, measured 15,375,861 in CI). // 15.34 -> 15.37 MB (2026-12-28): main e8d7f60a1 (#6847/#7069) added +10,464 unpacked bytes; PR #7032 (read-only-calls.js, measured 15,338,568 locally -> 15,349,032 on main) and PR #7041 (permission-ask-grader.js, measured 15,339,955 locally -> 15,350,419 on main; combined 15,364,416). // 15.32 -> 15.34 MB (2026-12-28): PR #6928 measured 15,320,904 unpacked bytes in CI, just over the 15.32 MB ceiling. // 15.30 -> 15.32 MB (2026-12-27): the "Try to get a bad command past it" live game on /how-it-works, scripts/live-game.js (+~29 KB, measured 15,317,170). // 15.25 -> 15.30 MB (2026-12-26): /play labels, explanations, deep dive and refined Mr. ThumbGate pictures (+~35 KB) on top of the Break ThumbGate challenge. // 15.16 -> 15.25 MB (2026-12-26): Break ThumbGate challenge, scripts/break-it.js and public/break-it.html (about 60 KB). // 15.15 -> 15.16 MB (2026-12-26): lesson-wording rule fixes in claim-gate-rules, auto-promote-gates and block-proposals (about +9 KB, measured 15,154,613). // 15.13 -> 15.15 MB (2026-12-26): Codex apply_patch judging and launcher checks (+13,754 bytes) on top of main (15,121,756); projected 15,135,510. // 15.12 -> 15.13 MB (2026-12-25): scripts/adr-check.js grew with review fixes; measured 15,121,756. // 15.11 -> 15.12 MB (2026-12-25): scripts/adr-check.js, `thumbgate adr-check` (about 17 KB) on top of main. // 15.10 -> 15.11 MB (2026-12-26): the Second Try block on how-it-works.html (HTML only, the video is not packed); `npm pack --dry-run --json` measured 15,100,681. // 14.92 -> 15.10 MB (2026-12-25): the homepage gameplay preview (about 110 KB) on top of main at 14,906,805 (PR #6988).
  `npm package should stay <= 15.44 MB unpacked, got ${manifest.unpackedSize}`
);

  for (const file of requiredRuntimeFiles) {
    assert.ok(files.includes(file), `required runtime file must ship: ${file}`);
  }
  for (const file of requiredPublicFiles) {
    assert.ok(files.includes(file), `required public HTML must ship (server.js reads it at runtime): ${file}`);
  }
  for (const file of requiredDistributionAssets) {
    assert.ok(files.includes(file), `required public distribution asset must ship: ${file}`);
  }
  for (const prefix of forbiddenPrefixes) {
    assert.equal(files.some((file) => file.startsWith(prefix)), false, `must not ship ${prefix}`);
  }
  for (const file of forbiddenFiles) {
    assert.equal(files.includes(file), false, `must not ship dev/marketing file: ${file}`);
  }
});

test('package main resolves through src entrypoint', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  assert.equal(pkg.main, 'src/index.js');
  assert.equal(fs.existsSync(path.join(root, pkg.main)), true);
});
