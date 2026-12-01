# Design-review gate: Elephant-Goldfish reviews for gate, release and billing changes

Status: approved for build. Author: Claude (Elephant). Date: 1 Dec 2026. Base: origin/main 9c834ad.
Brief: [concepts_brief.md](reviews/2026-12-01-design-review-gate/concepts_brief.md).

## Overview

ThumbGate's riskiest code (the gates that block agent actions, the release path to npm and Railway, and Stripe billing) changes often and mostly without a written design. Google's Elephant-Goldfish Model (EGM, github.com/google/elephant-goldfish-model, Apache-2.0) splits design into an Elephant, a session with full project context that brainstorms and drafts a design doc, and Goldfish, fresh subagents with no conversation history that review the doc. This design adopts EGM for ThumbGate in two parts: the EGM skills and reviewer personas become usable from this repository in Claude Code and Cursor, and a CI check refuses a non-trivial change to those three areas unless it links a design doc that passed Goldfish review with a GO verdict.

## The Problem

1. Risky changes land without a design. `docs/designs/` holds seven docs for hundreds of merged gate, release and billing changes. Several of the 2026 incidents recorded in CLAUDE.md (claims of "deployed" without checks, a gate approved with the owner's credentials) were design-level mistakes that a reader without the author's context would have questioned.
2. EGM is not usable here today. Past reviews (`docs/reviews/egm-owner-admin-2026-11-13.md`) used a plugin installed on one Mac at `~/.claude/plugins/marketplaces/egm/`. Cloud sessions start from a fresh clone and have no plugin, and Cursor has no EGM wiring at all.
3. Nothing checks that a review happened. `scripts/egm-goldfish-packet.js` defines what a Goldfish review packet must look like, but nothing on a PR asks for one, and the ship gate (`.github/workflows/ship-gate.yml`) auto-merges routine PRs on green tests.

## Goals

- A ThumbGate agent in Claude Code or Cursor can run brainstorm, draft, review and resolve from this repository with no install step.
- A PR that changes 20 or more lines of gate-logic, release or billing code fails the `design-review` check unless its body links a design doc with a valid GO stamp.
- The check is deterministic, uses only Node builtins and git, and needs no API keys or paid services.
- A PR cannot loosen the gate that judges it.

## Non-Goals

- Running an LLM in CI. Reviews run in the author's harness as subagents; CI checks the recorded evidence.
- Proving a reviewer really ran. See Accepted trade-offs.
- Reviewing code. A GO covers the design; tests and the ship gate still judge the code.
- Codex, Antigravity, Copilot and Windsurf adapters. Upstream ships those as an installable plugin.

## Critical User Journeys (CUJs)

### CUJ 1: Agent changes a gate

An agent plans a 120-line change to `scripts/gates-engine.js`. It runs `/design-review`, which walks brainstorm, draft, three Goldfish reviews, resolve and stamp. It opens the PR with `Design-Doc: docs/designs/<date>-<slug>.md` in the body. The `design-review` check passes, the ship gate's tests pass, and the PR merges.

### CUJ 2: Agent forgets the design

The same change without a link fails `design-review` with a message naming the protected files, the line count and the skill to run. The ship gate sees a failing check and does not merge.

### CUJ 3: Doc edited after review

The author edits the stamped doc after readiness passed. The doc hash no longer matches the stamp, the check fails with "changed after it was stamped", and the author re-runs readiness and stamps again.

### CUJ 4: Hotfix

A 6-line fix to `scripts/billing.js` passes with a note that it is under the threshold.

## Technical Plan (Architecture)

### Vendored EGM

Copy an unmodified subset of upstream commit d306fb1fe813115d2ee5da11abb3fc949f4962ee (plugin 0.1.1) to `vendor/elephant-goldfish-model/`: `agents/`, `skills/*/SKILL.md` with `references/`, `resources/`, the Claude and Cursor plugin manifests and adapters, five harness docs, `README.md`, `AI_POLICY.md` and `LICENSE`. `VENDORED.md` records the commit, what was left out (site, tests, icons, other harness adapters) and how to update. The pin is also in the policy's `upstream` block, and the test suite fails if the license, personas or core skills go missing. `THIRD_PARTY_NOTICES.md` lists the vendored copy under Apache-2.0.

### Claude Code adapters

- `.claude/agents/egm-*.md`: ten subagent types generated from upstream `.claude-plugin/agents/`, with `${CLAUDE_PLUGIN_ROOT}` replaced by `vendor/elephant-goldfish-model`. Reviewer personas keep upstream's read-only tools `[Read, Grep, Glob]` and `omitClaudeMd: true`, so a Goldfish does not load this repo's CLAUDE.md.
- `.claude/commands/egm-{brainstorm,draft,review,resolve,lite,review-loop,drift-report,bootstrap}.md`: each tells the agent to read `docs/claude.md` and the skill from the vendored root, use the unprefixed project agent names, and follow ThumbGate's file layout.
- `.claude/skills/design-review/SKILL.md` and `.claude/commands/design-review.md`: ThumbGate's procedure, model-invocable so an agent about to touch a protected path picks it up.

### Cursor adapters

`.cursor/agents/egm-*.md` (eight reviewer subagents copied from upstream `.cursor-plugin/agents/`, `readonly: true`), `.cursor/rules/egm.mdc` (upstream's routing rule with EGM_ROOT set to the vendored folder, plus the ThumbGate layout) and `.cursor/commands/` with the same nine commands.

### Review evidence

A design doc lives at `docs/designs/<date>-<slug>.md` and must have `##` or `###` headings containing Problem, Plan (or Proposed design, Technical plan, Design), Alternative, and Files. Reports live in `docs/designs/reviews/<slug>/{comprehension,adversarial,readiness}.md`. Each starts with front matter:

```
---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/<doc>.md
doc_sha256: <sha256 of the doc text the reviewer read>
reviewer_run: <subagent id>
verdict: GO
blockers: 0
---
```

The three required reviews are the comprehension check (`egm-comprehension`, doc only, no standard), the adversarial review (`egm-design` with the feature-spec standard) and the go/no-go readiness check (`egm-implementation-readiness` with the implementation-readiness standard), as in upstream Stages 6, 7 and 9.

`doc_sha256` is the sha256 of the doc with CRLF normalized, the verdict block removed and trailing whitespace trimmed to one newline. Comprehension and adversarial may record an earlier revision, because their findings are resolved by editing the doc. Readiness must record the final revision, matching upstream, where readiness runs last.

### Stamp

`node scripts/design-review-gate.js stamp <doc> --author-run <id>` computes the hash, builds this block at the end of the doc, verifies the doc with the block in place, and writes the file only if verification passes:

```
<!-- design-review
verdict: GO
doc_sha256: <hash>
author_run: <Elephant session id>
stamped_at: <UTC time>
egm_commit: <pinned upstream commit>
review comprehension: docs/designs/reviews/<slug>/comprehension.md
review adversarial: docs/designs/reviews/<slug>/adversarial.md
review readiness: docs/designs/reviews/<slug>/readiness.md
-->
```

`verify <doc>` runs the same checks on a stamped doc and `hash <doc>` prints the hash reviewers record.

### Check

`node scripts/design-review-gate.js check --base <sha> --head <sha>`:

1. `git diff --numstat --no-renames base...head` lists changed files with added plus deleted lines.
2. A file is protected when it matches a glob in one of the policy's `areas` (gate-logic, release, billing) and no glob in `excludePaths` (`tests/**`, `**/*.md`).
3. No protected file, or fewer than `minChangedLines` (20) changed lines across protected files: pass with a note.
4. The `design-review-exempt` label (from `$PR_LABELS`): pass with a note.
5. Otherwise read `Design-Doc: <path>` lines from `$PR_BODY`. With no `$PR_BODY` (a push), read them from the commit messages in the range, and also count any design doc under `docs/designs/` (not under `reviews/`) that the range adds or edits, because a squash merge may drop the PR body.
6. Each linked doc is read at the head commit and verified: under `docs/designs/`, required sections present, verdict block present with `verdict: GO`, stamp hash equal to the current hash, `author_run` present, and for each required review: report exists, front matter has the right `review`, `reviewer` agent and `doc`, `verdict: GO`, `blockers: 0`, a 64-hex `doc_sha256` (equal to the current hash for readiness), a `reviewer_run` that is non-empty, differs from `author_run` and from the other reviews' runs, and a body of at least `minReportChars` (400) characters.
7. At least one linked doc must pass, and every protected file the change edits must appear by path in a passing doc's text. Otherwise fail.

Failures print `::error` annotations and a job summary naming each problem and the fix.

### Workflow

`.github/workflows/design-review.yml` runs on `pull_request` (opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review), on `push` to `main` and on `workflow_dispatch`, with `contents: read`. It checks out the head with full history and no persisted credentials, passes the PR body and labels through environment variables (never interpolated into the script), and on a PR extracts `scripts/design-review-gate.js` and `config/design-review-policy.json` from the base commit into `$RUNNER_TEMP` and runs those. If the base does not have them yet (this PR), it runs the PR's copy and says so in a notice. The job is named `design-review`; `scripts/ship-policy.js` `summarizeChecks` counts any failing check that is not optional, so the ship gate will not merge while it is red.

### Policy

`config/design-review-policy.json` holds the upstream pin, threshold, exempt label, doc and review roots, minimum report size, required sections, required reviews and the three path areas:

- gate-logic: `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `scripts/self-protection.js`, `scripts/*-gate.js`, `scripts/gate-*.js`, `scripts/gates/**`, `config/gates/**`, `hooks/**`, and the gate's own three files.
- release: `scripts/sync-version.js`, `scripts/release-*.js`, `scripts/check-version-truth.js`, `.github/workflows/publish-*.yml`, `deploy-railway.yml`, `mcp-registry-publish.yml`, `sentry-release.yml`, `.changeset/config.json`, `Dockerfile`, `railway.json`.
- billing: `scripts/*stripe*`, `scripts/*billing*`, `scripts/*checkout*`, `scripts/entitlement.js`, `scripts/license.js`, `src/**/*stripe*`, `src/**/*billing*`, `src/**/*checkout*`, `config/entitlement-public-keys.json`, `.github/workflows/*stripe*`.

The gate's own files are in gate-logic, so changing the gate needs a reviewed design too.

## Alternatives Considered

### Alternative A: Enable the upstream plugin through `.claude/settings.json`

`extraKnownMarketplaces` plus `enabledPlugins` would install upstream EGM on trust. Rejected: the version floats, cloud sessions may not reach the marketplace, Cursor would still need wiring, and CI could not pin the reviewer personas a GO refers to.

### Alternative B: Run the Goldfish in CI with an LLM

A workflow could call a model to review the doc. Rejected: no paid tools or API keys in PR workflows (project rule), and a model in CI would need the same isolation guarantees the harness already gives subagents.

### Alternative C: Make design-review a required status check in branch protection

Rejected for now: Igor turned required checks off on 2026-11-18 and allows direct pushes. The ship gate already waits for all checks, which covers the PR path; pushes get a red status as a signal.

### Alternative D: Reuse `scripts/egm-goldfish-packet.js` in the check

It validates packets by session ids, tool lists and context files. Rejected for the CI path: the workflow runs the gate alone from the base branch with Node builtins only, and the packet's inputs (tool lists, context files) are not recorded in a PR. The check enforces the parts that are recorded: distinct runs, not the author's run, read-only reviewer types.

### Alternative E: Require a design doc for every change

Rejected: most ThumbGate PRs are copy, docs and tests. The three areas carry the risk.

## Non-Functional Requirements

- Runtime: under 10 seconds on a PR (one `git diff`, a few `git show` reads).
- Security: no secrets; `contents: read`; untrusted PR text only through environment variables; the gate never executes PR code on a PR once it exists on `main`.
- Portability: Node 20 builtins and git only.

## Accepted trade-offs

- **Recorded evidence, not proof.** CI cannot prove a subagent ran. A fabricated report passes. The skill names fabrication explicitly, reports carry reviewer run ids, and reviewers' findings sit in git history for anyone to audit.
- **Threshold loophole.** A change split into sub-20-line PRs avoids the check. The skill forbids splitting to dodge it, and `minChangedLines` can be lowered to 0.
- **Bootstrap run.** This PR runs its own copy of the gate because `main` has none yet. Every later PR runs `main`'s copy.
- **Push signal only.** A direct push to `main` that lacks a design gets a red status after the fact; it cannot be stopped without required checks.
- **Glob breadth.** `scripts/*-gate.js` includes small gates such as `send-gate.js`. Accepted: those block agent actions and fall under gate logic.

## Open Questions

None blocking. Whether to lower the threshold to 0 is for Igor once the check has a few weeks of history.

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `vendor/elephant-goldfish-model/**` (Create)

Unmodified upstream subset listed in Technical Plan, plus `VENDORED.md`.

#### 2. `config/design-review-policy.json` (Create)

The policy described in Technical Plan, Policy.

#### 3. `scripts/design-review-gate.js` (Create)

Exports `areasFor`, `docHash`, `evaluate`, `globToRegExp`, `linkedDocs`, `loadPolicy`, `parseReport`, `parseVerdictBlock`, `stamp`, `stripVerdictBlock`, `verifyDoc`. CLI commands `check`, `hash`, `stamp`, `verify`; exit 0 pass, 1 fail, 2 usage. `evaluate` is pure: it takes the changed file list, body, labels, a `read(relPath)` function and the policy.

#### 4. `.github/workflows/design-review.yml` (Create)

As in Technical Plan, Workflow. Pinned action SHAs copied from `.github/workflows/docs-drift.yml`.

#### 5. `tests/design-review-gate.test.js` (Create) and `package.json` (Modify)

node:test cases: area matching and upstream pin; adapters present and read-only; not required (no protected file, under threshold); missing link; missing doc; stamped GO passes; stale after edit; stamp refuses NO-GO, blockers, a missing report, readiness on an old revision and the wrong reviewer type; earlier revisions allowed for comprehension and adversarial; self-grade and reused runs refused; missing section; uncovered protected file; exempt label; link parsing; doc outside `docs/designs/`; every stamped doc in the repo verifies; CLI against a real temporary git repo; the ship gate's `summarizeChecks` treats a red `design-review` as failing. `package.json` gains `test:design-review-gate` and adds it to `npm test`.

#### 6. Claude Code and Cursor adapters (Create)

`.claude/agents/egm-*.md` (10), `.claude/commands/egm-*.md` (8), `.claude/commands/design-review.md`, `.claude/skills/design-review/SKILL.md`, `.cursor/agents/egm-*.md` (8), `.cursor/commands/egm-*.md` (8), `.cursor/commands/design-review.md`, `.cursor/rules/egm.mdc`.

#### 7. Docs (Create or Modify)

`docs/ops/design-review.md` (how it works and the adoption scorecard), `THIRD_PARTY_NOTICES.md` (Apache-2.0 entry), `CLAUDE.md` and `AGENTS.md` (one rule each pointing at the skill), `.changeset/egm-design-review.md`.

#### 8. This doc and its reviews (Create)

`docs/designs/2026-12-01-design-review-gate.md` and `docs/designs/reviews/2026-12-01-design-review-gate/` (brief and three reports). The PR body carries `Design-Doc: docs/designs/2026-12-01-design-review-gate.md`.

### Verification Plan

1. `node --test tests/design-review-gate.test.js` passes locally and in the ship gate.
2. `node scripts/design-review-gate.js verify docs/designs/2026-12-01-design-review-gate.md` prints GO.
3. On the PR, the `design-review` check runs (bootstrap notice) and passes with this doc linked.
4. Negative proof on GitHub: before the link is added to the PR body, the same check fails; after adding it (the `edited` event) it passes.
5. After merge, the push run on `main` passes because the merged range adds this doc.
