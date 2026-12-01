# Design-review gate: Elephant-Goldfish reviews for gate, release and billing changes

Status: approved for build (revision 6, after adversarial rounds 1 to 4 and readiness round 1). Author: Claude (Elephant). Date: 1 Dec 2026. Base: origin/main 9c834ad.
Brief: [concepts_brief.md](reviews/2026-12-01-design-review-gate/concepts_brief.md). Owner of the repository and of every policy decision cited here: Igor Ganapolsky (GitHub `IgorGanapolsky`).

## Overview

ThumbGate's riskiest code (the gates that block agent actions, the release path to npm and Railway, and Stripe billing) changes often and mostly without a written design. Google's Elephant-Goldfish Model (EGM, github.com/google/elephant-goldfish-model, Apache-2.0) splits design into an Elephant, a session with full project context that brainstorms and drafts a design doc, and Goldfish, fresh subagents with no conversation history that review the doc. This design adopts EGM for ThumbGate in two parts: the EGM skills and reviewer personas become usable from this repository in Claude Code and Cursor, and a CI check refuses a non-trivial change to those three areas unless the same change adds or edits a design doc that passed Goldfish review with a GO verdict.

## The Problem

1. Risky changes land without a design. `docs/designs/` held seven design docs on 1 Dec 2026 (`ls docs/designs/*.md`), against a git history in which `git log --oneline -- scripts/gates-engine.js scripts/billing.js scripts/sync-version.js` alone lists hundreds of commits. Design-level mistakes have shipped in exactly these areas: the gate defaults had to be cut back to catastrophic-only blocking after 34,183 blocks in 30 days, 26,248 of them from one financial-control gate (commit 76e050e, PR #5424, 1 Dec 2026; counts from the owner's 30-day gate stats), and a release whose npm publish failed the package size check was never published (`CHANGELOG.md`, the entry noting changes that ship in 1.46.0 instead). Both were choices a fresh reader of a written plan could have questioned. Run-time conduct failures such as claiming "deployed" without checking are out of scope; other hooks handle those.
2. EGM is not usable here today. Past reviews (`docs/reviews/egm-owner-admin-2026-11-13.md`) used a plugin installed on one Mac at `~/.claude/plugins/marketplaces/egm/`. Cloud sessions start from a fresh clone and have no plugin, and Cursor has no EGM wiring at all.
3. Nothing checks that a review happened. `scripts/egm-goldfish-packet.js` defines what a Goldfish review packet must look like, but nothing on a PR asks for one, and the ship gate (`.github/workflows/ship-gate.yml`, `scripts/ship-policy.js`) auto-merges PRs it classes as routine once tests pass.

## Goals

- A ThumbGate agent in Claude Code or Cursor can run brainstorm, draft, review and resolve from this repository with no install step.
- A PR that changes 20 or more lines of gate-logic, release or billing code, or any line of the gate's own machinery (`zeroThreshold` in Policy), fails the `design-review` check unless the PR changes a design doc's text, links it, and the doc carries a valid GO stamp backed by three Goldfish reviews recorded in the same PR.
- The ship gate never auto-merges such a PR while `design-review` is red or has not reported.
- The check is deterministic, uses only Node builtins and git, and needs no API keys or paid services.
- The gate script and its policy that judge a change come from the base commit, not from the change. Exception: when the base commit has no gate (the PR that installs it, or a PR into a branch cut before it), the change's own copy runs and the job says so.
- Success measures, read from git and Actions after 30 days. Compliance: share of merged PRs over the threshold that carry a stamped doc (target 100%); `design-review` issues opened by pushes to `main` (target 0 open for more than a day). Effect: stamped docs whose reports name a Blocker that was resolved (target at least one per month); outcome: reverts and follow-up hotfixes to protected paths within 7 days of a merge, compared with the 30 days before adoption (target lower). Compliance alone proves nothing; the outcome measure is the one that counts.

## Non-Goals

- Running an LLM in CI. Reviews run in the author's harness as subagents; CI checks the recorded evidence.
- Proving a reviewer really ran. See Accepted trade-offs.
- Reviewing code. A GO covers the design; tests and the ship gate still judge the code.
- Codex, Antigravity, Copilot and Windsurf adapters. Upstream ships those as an installable plugin.
- Stopping a deliberately subversive agent. Agents here act with the owner's GitHub credentials (the owner's standing instruction in the project settings, in force since 25 Nov 2026, is to merge every green PR without waiting, including human-review paths; it overrides the `needs-igor` wording in `config/ship-policy.json`). Such an agent can already edit workflow YAML, post commit statuses or push to `main`; no CI check in a repository can stop the owner's own identity. This gate targets the common failures: forgetting the design, skipping the fresh reader, and reusing an old approval. Where a cheap control closes a forgery route, it is included (see Workflow and Check).

## Critical User Journeys (CUJs)

### CUJ 1: Agent changes a gate

An agent plans a 120-line change to `scripts/gates-engine.js`. It runs `/design-review`, which walks brainstorm, draft, three Goldfish reviews, resolve and stamp. The PR contains the new doc, the reports and the code, and its body has `Design-Doc: docs/designs/<date>-<slug>.md`. `design-review` passes. Because `scripts/gates-engine.js` is a human-review path in `config/ship-policy.json`, the ship gate labels it `needs-igor` instead of auto-merging; under the owner's standing approval (project instructions, 25 Nov 2026: agents merge every green PR themselves) an agent merges it once every check is green. For protected paths that are not human-review paths (most release scripts, `hooks/**`, `scripts/hook-pre-tool-use.js`, `scripts/entitlement.js`, `src/**/*checkout*`), the ship gate auto-merges routine PRs up to 600 lines: there, the Goldfish review is the only review before merge.

### CUJ 2: Agent forgets the design

The same change without a doc fails `design-review` with a message naming the protected files, the line count and the skill to run. The ship gate's merge step sees a red check and does not merge.

### CUJ 3: Doc edited after review

The author edits the stamped doc after readiness passed. The hash no longer matches the stamp, the check fails with "changed after it was stamped", and the author re-runs readiness and stamps again.

### CUJ 4: Hotfix

A 6-line fix to `scripts/billing.js` passes with a note that it is under the threshold. A 60-line emergency fix has no in-band bypass: the author either writes the design (a lite doc reviewed in minutes) or pushes to `main` directly, which turns `main` red and opens an issue that demands a follow-up design or a revert.

### CUJ 5: Reusing an old doc or old reviews

A later PR edits `scripts/gates-engine.js` by 80 lines and links this doc, which names that file. The check fails: the PR does not change the doc's reviewed text. Re-running `stamp` (which changes only `stamped_at`, outside the hash) or adding trailing whitespace changes nothing that counts, and none of the three old reports is part of the new change. Editing one status line and re-running readiness alone also fails: all three Goldfish run again for the new change, and earlier revisions they read must be commits of that change.

## Technical Plan (Architecture)

### Vendored EGM

Copy an unmodified subset of upstream commit d306fb1fe813115d2ee5da11abb3fc949f4962ee (plugin 0.1.1) to `vendor/elephant-goldfish-model/`: `agents/`, `skills/*/SKILL.md` with `references/`, `resources/` (document standards in `resources/document_standards/`), the Claude and Cursor plugin manifests and adapters, five upstream harness docs (`vendor/elephant-goldfish-model/docs/claude.md`, `cursor.md`, `codex.md`, `harnesses.md`, `getting_started.md`), `README.md`, `AI_POLICY.md` and `LICENSE`. `vendor/elephant-goldfish-model/VENDORED.md` records the commit, what was left out (site, tests, the PNG icon, other harness adapters; the small SVG icon the Cursor manifest names is kept) and how to update. `vendor/elephant-goldfish-model/MANIFEST.sha256` lists the sha256 of every vendored file, a test fails if any file differs, and the manifest's own hash is pinned in the policy (see Policy). The pin is also in the policy's `upstream` block. `THIRD_PARTY_NOTICES.md` lists the vendored copy under Apache-2.0.

### Claude Code adapters

- `.claude/agents/egm-*.md`: ten subagent types generated from upstream `.claude-plugin/agents/`, with `${CLAUDE_PLUGIN_ROOT}` replaced by `vendor/elephant-goldfish-model`. Eight are reviewers (`egm-comprehension`, `egm-design`, `egm-implementation-readiness`, `egm-zoom-out`, `egm-inventive-catalyst`, `egm-structural`, `egm-style`, `egm-codebase-details`) with upstream's read-only tools `[Read, Grep, Glob]` and `omitClaudeMd: true`, so a Goldfish does not load this repo's CLAUDE.md. Two are orchestrators that upstream ships for Claude only: `egm-synthesizer` and `egm-bootstrap-orchestrator`.
- `.claude/commands/egm-{brainstorm,draft,review,resolve,lite,review-loop,drift-report,bootstrap}.md`: each tells the agent to read the upstream harness doc `vendor/elephant-goldfish-model/docs/claude.md` and the skill from the vendored root, use the unprefixed project agent names, and follow ThumbGate's file layout.
- `.claude/skills/design-review/SKILL.md` and `.claude/commands/design-review.md`: ThumbGate's procedure (steps 1 to 8 in that file), model-invocable so an agent about to touch a protected path picks it up.

### Cursor adapters

`.cursor/agents/egm-*.md` (the eight reviewer subagents copied from upstream `.cursor-plugin/agents/`, `readonly: true`; upstream has no Cursor orchestrators), `.cursor/rules/egm.mdc` (upstream's routing rule with EGM_ROOT set to the vendored folder, plus the ThumbGate layout) and `.cursor/commands/` with the same nine commands.

### Review evidence

A design doc lives at `docs/designs/<date>-<slug>.md` and must have `##` or `###` headings containing Problem, Plan (or Proposed design, Technical plan, Design), Alternative, and Files. Reports live in `docs/designs/reviews/<slug>/{comprehension,adversarial,readiness}.md`. Each starts with front matter:

```
---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/<doc>.md
doc_sha256: <sha256 of the doc text the reviewer read>
reviewer_run: <id of the reviewer's subagent run>
verdict: GO
blockers: 0
---
```

The three required reviews follow upstream `egm-review` (`vendor/elephant-goldfish-model/skills/egm-review/SKILL.md`): the comprehension check is its Stage 6 (`egm-comprehension`, persona `agents/comprehension.md`, doc only, no standard), the adversarial review is its Stage 7 design critic (`egm-design`, persona `agents/design_critic.md`, standard `resources/document_standards/feature-spec-standard.md`), and the go/no-go readiness check is its Stage 9 (`egm-implementation-readiness`, persona `agents/implementation_readiness.md`, standard `resources/document_standards/implementation-readiness-standard.md`). Readiness also receives the adversarial report and states whether each Blocker and Major was resolved.

Run ids: `author_run` is the Elephant's session id (in Claude Code on the web, the session URL's `session_…` id; in Cursor, the chat id). `reviewer_run` identifies the reviewer's own subagent run: the harness-issued agent or task id, or a sha256 prefix of it written as `subagent:<16 hex>` when the raw id should not be published. Example: `subagent:3f9c0a1b2c3d4e5f`.

`doc_sha256` is the sha256 of the doc after three steps: CRLF and CR become LF, the stamp block is removed, and whitespace at the end of the file is replaced by a single newline. The stamp block is the last line that is exactly `<!-- design-review` through the next `-->`, with nothing but whitespace after it; an earlier quotation of the format (as in this doc's Stamp section) is ordinary text and is hashed. Lines inside the file are not changed. Comprehension and adversarial may record an earlier revision, because their findings are resolved by editing the doc, but on a PR each earlier hash must equal the hash of a revision of the doc committed in this change (`git log <merge-base>..<head> -- <doc>`), so the author commits the doc before each review round and old reviews of an old revision do not count. Readiness must record the final revision, matching upstream, where readiness runs last.

### Stamp

The stamp block is an HTML comment at the end of the doc. `node scripts/design-review-gate.js stamp <doc> --author-run <id>` computes the hash, builds the block, verifies the doc with the block in place (including earlier revisions against local git history), and writes the file only if verification passes:

```
<!-- design-review
verdict: GO
doc_sha256: <hash>
author_run: <Elephant session id>
stamped_at: <UTC time>
egm_commit: <pinned upstream commit>
review comprehension: docs/designs/reviews/<slug>/comprehension.md
report_sha256 comprehension: <sha256 of that report>
review adversarial: docs/designs/reviews/<slug>/adversarial.md
report_sha256 adversarial: <sha256>
review readiness: docs/designs/reviews/<slug>/readiness.md
report_sha256 readiness: <sha256>
-->
```

`verify <doc>` runs the same per-doc checks on a stamped doc (earlier revisions are checked across the whole history, not just one change; only `check` knows the change's range) and `hash <doc>` prints the hash reviewers record.

### Check

`node scripts/design-review-gate.js check --base <sha> --head <sha>`:

1. `git diff --numstat --no-renames base...head` lists changed files with added plus deleted lines (binary files count 0).
2. A file is protected when it matches the policy's `alwaysProtect` paths, or matches a glob in one of the `areas` (gate-logic, release, billing) and no glob in `excludePaths` (`tests/**`, `**/*.md`).
3. No protected file, or fewer than `minChangedLines` (20) changed lines across protected files and no file in `zeroThreshold`: pass with a note. Any change to a `zeroThreshold` file needs a design however small. If the change touches the vendored copy, every vendored file must match `MANIFEST.sha256` and the manifest must match `upstream.manifestSha256`; otherwise fail.
4. Otherwise read `Design-Doc: <path>` lines (one per line) from `$PR_BODY`. With no `$PR_BODY` (a push), read them from the commit messages in the range, and also count any design doc under `docs/designs/` (not under `reviews/`) that the range adds or edits, because a squash merge may drop the PR body.
5. Each linked doc is read at the head commit and verified: its hashed text differs from its text at the merge base of base and head (or it is new), and all three reports the stamp names are added or edited in the same range; it is under `docs/designs/`; required sections present; stamp present with `verdict: GO`; stamp hash equal to the current hash; `author_run` present; `egm_commit` equal to the pinned upstream commit; and for each required review: report exists, its sha256 equals the stamp's `report_sha256`, front matter has the right `review`, `reviewer` agent and `doc`, `verdict: GO`, `blockers` present and `0`, a 64-hex `doc_sha256` (equal to the current hash for readiness, a committed revision for the others on a PR), a `reviewer_run` that is non-empty and differs from `author_run` and from the other reviews' runs, and a body of at least `minReportChars` (400) characters.
6. At least one linked doc must pass, and every protected file the change edits must be named in a passing doc by its exact path, as a whole token (`scripts/billing.js` does not match `scripts/billing.json`). Globs in the doc do not count, so a broad doc cannot become a standing pass. Otherwise fail.

Failures print `::error` annotations and a job summary naming each problem and the fix. There is no label, flag or environment variable that skips the check.

### Workflow

`.github/workflows/design-review.yml` runs on `pull_request` (opened, synchronize, reopened, edited, ready_for_review), on `push` to `main` and on `workflow_dispatch`. It checks out the head with full history and no persisted credentials, and passes the PR body through an environment variable (never interpolated into the script). For both PRs and pushes it extracts `scripts/design-review-gate.js` and `config/design-review-policy.json` from the base commit (PR base, or `before` on a push) into `$RUNNER_TEMP` and runs those, so the change under test never supplies its own gate or policy. Only when the base commit has no gate (this PR, or a PR into a branch cut before it) does it run the change's copy, with a notice. On a push whose check fails, a second step opens or updates one issue labelled `design-review` (`issues: write`).

On `pull_request`, GitHub takes the workflow YAML from the PR itself (including a fork PR from a trusted outside author in `config/ship-policy.json` `trustedForkAuthors`), so a PR could rewrite this YAML. `.github/workflows/**` is a human-review path in `config/ship-policy.json`, so the ship gate does not auto-merge such a PR, and `ship-gate.yml`, `scripts/ship-policy.js`, `config/ship-policy.json` and this workflow are in the gate-logic area here, so rewriting them needs its own reviewed design. An agent merging under the standing approval can still merge a PR that weakened the YAML; that is the Non-Goal above, recorded again in Accepted trade-offs.

Ship gate terms, from `config/ship-policy.json`: a PR is **routine** when the policy's `evaluatePr` finds no human-review path, size or secret reason, and the ship gate may then merge it without a human; an **optional check** is one named in `optionalChecks`, ignored when judging merge readiness. `design-review` is not optional, and this change adds it to a new `expectedChecks` list: `summarizeChecks` reports an expected check that has not reported as pending, and counts an expected name only from a check run of the workflow named in `expectedCheckWorkflows` ("Design review"), and only a `SUCCESS` conclusion as a pass (skipped and neutral fail). A commit status posted under that name (`POST /repos/{owner}/{repo}/statuses/{sha}`), a same-named job in another workflow, or a check run with no workflow name (created through the Checks API by an App), is reported as failing. This closes cheap substitution; it also means anyone who can post such a status can turn the check red (a denial of service, not a bypass). A new workflow that copies the name "Design review" could still stand in; that needs a YAML change, covered below. The merge step polls every 30 seconds for `checkWaitMinutes` (12) and merges only when the state is green, so a pending, missing or red `design-review` blocks the merge. A run cancelled by a newer run of the same check counts only as its newest run (existing behaviour).

### Policy

`config/design-review-policy.json` holds the upstream pin, threshold, doc and review roots, minimum report size, required sections, required reviews, `alwaysProtect`, `excludePaths` and the three path areas:

- gate-logic: `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/hook-pre-tool-use.js`, `scripts/self-protection.js`, `scripts/*-gate.js`, `scripts/gate-*.js`, `scripts/gates/**`, `config/gates/**`, `hooks/**`, `adapters/**/*-gate.js`, the ship gate (`scripts/ship-policy.js`, `config/ship-policy.json`, `.github/workflows/ship-gate.yml`), and this gate's own three files `scripts/design-review-gate.js`, `config/design-review-policy.json` and `.github/workflows/design-review.yml`.
- release: `scripts/sync-version.js`, `scripts/release-*.js`, `scripts/check-version-truth.js`, `scripts/deploy-policy.js`, `scripts/deploy-gcp.sh`, `.github/workflows/publish-*.yml`, `.github/workflows/deploy-railway.yml`, `.github/workflows/deploy-verify.yml`, `.github/workflows/mcp-registry-publish.yml`, `.github/workflows/npm-published-versions.yml`, `.github/workflows/sentry-release.yml`, `.changeset/config.json`, `Dockerfile`, `railway.json`.
- billing: `scripts/*stripe*`, `scripts/*billing*`, `scripts/*checkout*`, `scripts/entitlement.js`, `scripts/license.js`, `src/**/*stripe*`, `src/**/*billing*`, `src/**/*checkout*`, `config/entitlement-public-keys.json`, `.github/workflows/*stripe*`.
- release also covers the npm publish scripts `scripts/.npmignore`, `scripts/publish-decision.js`, `scripts/verify-npm-githead.js`, `scripts/check-npm-published-versions.js` and `scripts/npm-oidc-cli-floor.js`; gate-logic also covers the other auto-merge paths `.github/workflows/agent-automerge.yml`, `.github/workflows/dependabot-automerge.yml`, `.github/workflows/merge-branch.yml` and `.github/workflows/contributor-pr-dispatch.yml`.
- `zeroThreshold`: every `alwaysProtect` path, this gate's three files and the ship gate's three files. Any edit, even one line, needs a reviewed design.
- `config/ship-policy.json` `humanReviewPaths` gains `.claude/agents/**`, `.cursor/**`, `vendor/elephant-goldfish-model/**`, `config/design-review-policy.json` and `scripts/design-review-gate.js`, and `fastTests` gains `tests/design-review-gate.test.js`, so the manifest and adapter tests run on every PR.
- `alwaysProtect` (counted as gate-logic even though most are Markdown): `vendor/elephant-goldfish-model/**` (including `MANIFEST.sha256`), `.claude/agents/egm-*.md`, `.claude/commands/egm-*.md`, `.claude/commands/design-review.md`, `.claude/skills/design-review/**`, `.cursor/agents/egm-*.md`, `.cursor/commands/egm-*.md`, `.cursor/commands/design-review.md`, `.cursor/rules/egm.mdc`. These define what a Goldfish is told, how agents run the review, and what GO means. The policy's `upstream.manifestSha256` pins the manifest's own hash, so editing a vendored file and regenerating the manifest in the same PR fails. Upstream update procedure: one change replaces the vendored files, regenerates `MANIFEST.sha256`, and moves `upstream.commit` and `upstream.manifestSha256` in the policy; the gate then accepts the head policy's manifest pin and, for a linked doc's `egm_commit`, the head policy's `upstream.commit` as well as the base one, because the policy is in the change and is a `zeroThreshold` path covered by that change's own reviewed design. Docs stamped under the old pin keep their old `egm_commit`; the same change re-runs `stamp` on them (their text is unchanged, so their reports still match) or the dogfood test fails, which is intended (it lists every doc reviewed with the old personas).

## Alternatives Considered

### Alternative A: Enable the upstream plugin through `.claude/settings.json`

`extraKnownMarketplaces` plus `enabledPlugins` would install upstream EGM on trust. Rejected: the version floats, cloud sessions may not reach the marketplace, Cursor would still need wiring, and CI could not pin the reviewer personas a GO refers to.

### Alternative B: Run the Goldfish in CI with an LLM

A workflow could call a model to review the doc. Rejected on technical grounds: PR workflows carry no model API keys (and fork PRs never get secrets), a hosted model adds a paid dependency to every PR, and a model in CI would need the same isolation the harness already gives subagents.

### Alternative C: Make design-review a required status check in branch protection

Rejected on technical grounds: a required status check binds only pull requests, and direct pushes to `main` are allowed (the `main governance` ruleset in `config/main-branch-ruleset.json` has no pull-request or required-status rule; prior state in `docs/ops/branch-protection-before-2026-11-18.json`). It would also block every unrelated PR whenever this check is broken. With `expectedChecks`, the ship gate refuses to merge while the check is red or missing, which covers the PR path; pushes get a red status plus an issue.

### Alternative D: Reuse `scripts/egm-goldfish-packet.js` in the check

It validates packets by session ids, tool lists and context files. Rejected for the CI path: the workflow runs the gate alone from the base commit with Node builtins only, and tool lists and context files are not recorded in a PR. What the check does enforce is what is recorded: distinct reviewer runs, none equal to the author's run, and the expected reviewer type name. Read-only tools are a property of the adapters (`.claude/agents/egm-*.md`, `.cursor/agents/egm-*.md`), checked by `tests/design-review-gate.test.js`, not by the CI check.

### Alternative E: Require a design doc for every change

Rejected: most ThumbGate PRs are copy, docs and tests. The three areas carry the risk.

### Alternative F: Run the check from `pull_request_target`

That would take the YAML from the base too. Not chosen now: for `pull_request_target`, `GITHUB_SHA` is the base branch tip, so its check runs may not be reported on the PR head commit that `scripts/ship-policy.js checks` reads, and `expectedChecks` could wait forever. GitHub documents that on `pull_request_target` the workflow runs from the base branch. A `pull_request_target` or `workflow_run` job could instead create a check run on the PR head SHA with base-branch YAML, which would close the YAML gap for a non-subversive author; that needs `checks: write` and is the planned follow-up. The human-review path on `.github/workflows/**` covers YAML edits instead.

### Alternative G: Authenticated exemption label

Check who applied a `design-review-exempt` label through the issue-events API. Rejected: agents act under the owner's own GitHub identity, so the actor check cannot tell them apart. No in-band bypass exists; CUJ 4 describes the hotfix path.

## Non-Functional Requirements

- Runtime: under 10 seconds on a PR (one `git diff`, one `git log` per linked doc, a few `git show` reads).
- Security: no secrets; `contents: read` (plus `issues: write` for the push issue); untrusted PR text only through environment variables; the gate script and policy come from the base commit except on first install.
- Portability: Node 20 builtins and git only.

## Accepted trade-offs

- **Recorded evidence, not proof.** CI cannot prove a subagent ran; the author writes every input the gate checks. A fabricated report passes. The design-review skill (`.claude/skills/design-review/SKILL.md`, "Honest limits") calls fabrication by name; reports carry reviewer run ids and hashes, and every finding sits in git history for audit. The check is a strong nudge with an audit trail, not a cryptographic guarantee.
- **Threshold and relocation loopholes.** A change split into sub-20-line PRs, or logic moved into a new unprotected file with a small `require` in a protected one, avoids the check. The skill forbids both; `minChangedLines` can be lowered to 0.
- **`src/api/server.js` and `package.json` are not protected.** Both hold release and billing surfaces (the Stripe webhook route; the npm `files` list), and both change in most PRs. Protecting them would make the check fire on most work and train people to rush it. Consequence: the npm package-size failure cited in Problem is not caught by this gate (`tests/package-boundary.test.js` catches it). Revisit by moving the billing routes into a `src/**/*billing*` module.
- **Workflow YAML comes from the PR, and agents merge human-review PRs.** A PR that weakens this workflow and an agent that merges it under the standing approval defeat the check. Covered only by the gate-logic area (such a PR needs its own reviewed design) and by the Non-Goal; the base-YAML check run in Alternative F is the follow-up.
- **Required sections are a nudge.** Heading words such as "plan" and "files" are easy to satisfy; the real structure check is the comprehension Goldfish.
- **The older `pr-manager` merger does not wait for `design-review`.** `.github/workflows/agent-automerge.yml` and `.github/workflows/merge-branch.yml` call `scripts/pr-manager.js`, which judges only checks that have already reported (skipped counts as passed in `config/merge-quality-checks.json`) and can post `/trunk merge` before `design-review` registers. This is a race, not a bypass of a red check. Follow-up: have `pr-manager` reuse `summarizeChecks` with `expectedChecks`; until then the push run on `main` still turns red and opens a `design-review` issue.
- **Report paths are not confined to `reviewRoot`.** The stamp names report paths and each must carry the right front matter and be in the change; any path with that front matter would do. Low value to an honest author; a follow-up may confine it.
- **`stamp` checks earlier revisions across all history**, while CI limits them to `merge-base..head`, so a local stamp can pass and CI fail. CI is the authority.
- **Auto-merged protected paths.** For protected paths outside `humanReviewPaths` (listed in CUJ 1) the author's own Goldfish review is the whole review before an auto-merge.
- **Bootstrap run.** This PR runs its own copy of the gate because `main` has none yet. The ship gate's merge step also reads `scripts/ship-policy.js` from `main`, so `expectedChecks` is not enforced for this PR itself; it is on human-review paths and is merged only after `design-review` is green.
- **Push signal only, with gaps.** A direct push to `main` without a design gets a red status and an issue after the fact; it cannot be refused without required checks. Releases are not blocked on it; that is a separate decision for the owner. A push made with `GITHUB_TOKEN` (a ship-gate merge when `GH_PAT` is unset, or a bot commit) starts no workflow run, so it gets no push check at all; and `workflow_dispatch` checks only `HEAD~1..HEAD`. A scheduled sweep over `main` would close both; not built here.
- **Earlier revisions after a squash.** On a push to `main` the earlier-revision check is skipped, because the squash commit holds only the final doc. The PR run already checked it.
- **Glob breadth.** `scripts/*-gate.js` includes small gates such as `send-gate.js`. Accepted: those block agent actions and fall under gate logic.

## Open Questions

None blocking. Whether to lower the threshold to 0, and whether release workflows should refuse a range with a red `design-review`, are for the owner once the check has a few weeks of history.

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `vendor/elephant-goldfish-model/**` (Create)

Unmodified upstream subset listed in Technical Plan, plus `VENDORED.md` and `MANIFEST.sha256`.

#### 2. `config/design-review-policy.json` (Create)

The policy described in Technical Plan, Policy.

#### 3. `scripts/design-review-gate.js` (Create)

Exports `areasFor`, `docCovers`, `docHash`, `evaluate`, `globToRegExp`, `linkedDocs`, `loadPolicy`, `parseReport`, `parseVerdictBlock`, `splitStamp`, `stamp`, `stripVerdictBlock`, `verifyDoc`, `verifyVendor`. CLI commands `check`, `hash`, `stamp`, `verify`; exit 0 pass, 1 fail, 2 usage. `evaluate` is pure: it takes the changed file list, body, a `read(relPath)` function, the policy, an optional `revisions(doc)` function returning the set of revision hashes committed in the change, and `readBase(relPath)`, which reads a file at the merge base (used for the "doc text changed" rule). Doc paths with a `..` segment are refused.

#### 4. `.github/workflows/design-review.yml` (Create)

As in Technical Plan, Workflow. Pinned action SHAs copied from `.github/workflows/docs-drift.yml`.

#### 5. `scripts/ship-policy.js`, `config/ship-policy.json`, `tests/ship-policy.test.js`, `tests/ship.test.js` (Modify)

`summarizeChecks` adds every name in `policy.expectedChecks` that has no check run to `pending`, and marks it failing when it comes from a commit status, from a check run whose workflow name is not the one in `expectedCheckWorkflows` (including an empty name), or when its newest run concluded anything but `SUCCESS`. `config/ship-policy.json` gains `"expectedChecks": ["design-review"]` and `"expectedCheckWorkflows": {"design-review": "Design review"}`. Tests: the existing green cases in both test files include a passing `design-review` (`scripts/ship.js` reads the same summary through `classifyPrState`, so `npm run ship` also waits for it); a new case shows a missing one is pending.

#### 6. `tests/design-review-gate.test.js` (Create) and `package.json` (Modify)

node:test cases: area matching, `alwaysProtect` and the upstream pin; vendored files match `MANIFEST.sha256`; adapters present and read-only; not required (no protected file, under threshold); missing link; missing doc; stamped GO passes; stale after edit; report edited after the stamp; untouched old doc refused; stamp refuses NO-GO, blockers, a missing report, readiness on an old revision and the wrong reviewer type; earlier revisions must be committed; self-grade and reused runs refused; missing section; uncovered protected file; whole-token and glob coverage; no label bypass; link parsing; doc outside `docs/designs/`; every stamped doc in the repo verifies and no reviewer run is reused across docs; CLI against a real temporary git repo (fails without a doc, passes under the threshold; on a push with no PR body, a range that adds a stamped doc and its reports passes and a range with only an unstamped draft doc fails); an upstream update accepts the new `egm_commit` only when the policy changes in the same change; the ship gate's `summarizeChecks` treats a red `design-review` as failing. `package.json` gains `test:design-review-gate`, adds it to `npm test`, and keeps `config/design-review-policy.json` and the new commands out of the npm package (`files` negations).

#### 7. Claude Code and Cursor adapters (Create)

`.claude/agents/egm-*.md` (10), `.claude/commands/egm-*.md` (8), `.claude/commands/design-review.md`, `.claude/skills/design-review/SKILL.md`, `.cursor/agents/egm-*.md` (8), `.cursor/commands/egm-*.md` (8), `.cursor/commands/design-review.md`, `.cursor/rules/egm.mdc`.

#### 8. Docs (Create or Modify)

`docs/ops/design-review.md` (how it works and the adoption scorecard), `THIRD_PARTY_NOTICES.md` (Apache-2.0 entry), `CLAUDE.md` and `AGENTS.md` (one rule each pointing at the skill), `.changeset/egm-design-review.md`.

#### 9. This doc and its reviews (Create)

`docs/designs/2026-12-01-design-review-gate.md` and `docs/designs/reviews/2026-12-01-design-review-gate/` (brief and three reports). The PR body carries `Design-Doc: docs/designs/2026-12-01-design-review-gate.md`.

### Protected files in this change

The gate requires each protected file this change edits to be named here by exact path:

- .claude/agents/egm-bootstrap-orchestrator.md
- .claude/agents/egm-codebase-details.md
- .claude/agents/egm-comprehension.md
- .claude/agents/egm-design.md
- .claude/agents/egm-implementation-readiness.md
- .claude/agents/egm-inventive-catalyst.md
- .claude/agents/egm-structural.md
- .claude/agents/egm-style.md
- .claude/agents/egm-synthesizer.md
- .claude/agents/egm-zoom-out.md
- .claude/commands/design-review.md
- .claude/commands/egm-bootstrap.md
- .claude/commands/egm-brainstorm.md
- .claude/commands/egm-draft.md
- .claude/commands/egm-drift-report.md
- .claude/commands/egm-lite.md
- .claude/commands/egm-resolve.md
- .claude/commands/egm-review-loop.md
- .claude/commands/egm-review.md
- .claude/skills/design-review/SKILL.md
- .cursor/agents/egm-codebase-details.md
- .cursor/agents/egm-comprehension.md
- .cursor/agents/egm-design.md
- .cursor/agents/egm-implementation-readiness.md
- .cursor/agents/egm-inventive-catalyst.md
- .cursor/agents/egm-structural.md
- .cursor/agents/egm-style.md
- .cursor/agents/egm-zoom-out.md
- .cursor/commands/design-review.md
- .cursor/commands/egm-bootstrap.md
- .cursor/commands/egm-brainstorm.md
- .cursor/commands/egm-draft.md
- .cursor/commands/egm-drift-report.md
- .cursor/commands/egm-lite.md
- .cursor/commands/egm-resolve.md
- .cursor/commands/egm-review-loop.md
- .cursor/commands/egm-review.md
- .cursor/rules/egm.mdc
- .github/workflows/design-review.yml
- config/design-review-policy.json
- config/ship-policy.json
- scripts/design-review-gate.js
- scripts/ship-policy.js
- vendor/elephant-goldfish-model/.claude-plugin/agents/bootstrap_orchestrator.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/codebase_details.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/comprehension.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/design_critic.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/implementation_readiness.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/inventive_catalyst.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/structural.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/style.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/synthesizer.md
- vendor/elephant-goldfish-model/.claude-plugin/agents/zoom_out.md
- vendor/elephant-goldfish-model/.claude-plugin/marketplace.json
- vendor/elephant-goldfish-model/.claude-plugin/plugin.json
- vendor/elephant-goldfish-model/.cursor-plugin/agents/codebase_details.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/comprehension.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/design_critic.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/implementation_readiness.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/inventive_catalyst.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/structural.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/style.md
- vendor/elephant-goldfish-model/.cursor-plugin/agents/zoom_out.md
- vendor/elephant-goldfish-model/.cursor-plugin/assets/icon.svg
- vendor/elephant-goldfish-model/.cursor-plugin/marketplace.json
- vendor/elephant-goldfish-model/.cursor-plugin/plugin.json
- vendor/elephant-goldfish-model/.cursor-plugin/rules/egm.mdc
- vendor/elephant-goldfish-model/AI_POLICY.md
- vendor/elephant-goldfish-model/LICENSE
- vendor/elephant-goldfish-model/MANIFEST.sha256
- vendor/elephant-goldfish-model/README.md
- vendor/elephant-goldfish-model/VENDORED.md
- vendor/elephant-goldfish-model/agents/bootstrap_orchestrator.md
- vendor/elephant-goldfish-model/agents/codebase_details.md
- vendor/elephant-goldfish-model/agents/comprehension.md
- vendor/elephant-goldfish-model/agents/design_critic.md
- vendor/elephant-goldfish-model/agents/implementation_readiness.md
- vendor/elephant-goldfish-model/agents/inventive_catalyst.md
- vendor/elephant-goldfish-model/agents/structural.md
- vendor/elephant-goldfish-model/agents/style.md
- vendor/elephant-goldfish-model/agents/synthesizer.md
- vendor/elephant-goldfish-model/agents/zoom_out.md
- vendor/elephant-goldfish-model/docs/claude.md
- vendor/elephant-goldfish-model/docs/codex.md
- vendor/elephant-goldfish-model/docs/cursor.md
- vendor/elephant-goldfish-model/docs/getting_started.md
- vendor/elephant-goldfish-model/docs/harnesses.md
- vendor/elephant-goldfish-model/resources/README.md
- vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md
- vendor/elephant-goldfish-model/resources/document_standards/heilmeier-standard.md
- vendor/elephant-goldfish-model/resources/document_standards/implementation-readiness-standard.md
- vendor/elephant-goldfish-model/resources/document_standards/re-implementation-standard.md
- vendor/elephant-goldfish-model/resources/document_standards/zoom-out-standard.md
- vendor/elephant-goldfish-model/resources/execution_instructions.md
- vendor/elephant-goldfish-model/skills/egm-bootstrap/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-bootstrap/references/templates.md
- vendor/elephant-goldfish-model/skills/egm-bootstrap/references/worker-return.schema.json
- vendor/elephant-goldfish-model/skills/egm-brainstorm/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-draft/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-draft/references/design_doc.md
- vendor/elephant-goldfish-model/skills/egm-drift-report/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-lite/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-resolve/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-review-loop/SKILL.md
- vendor/elephant-goldfish-model/skills/egm-review/SKILL.md

### Verification Plan

1. `node --test tests/design-review-gate.test.js tests/ship-policy.test.js` passes locally and in the ship gate.
2. `node scripts/design-review-gate.js verify docs/designs/2026-12-01-design-review-gate.md` prints GO.
3. Locally, `PR_BODY='' node scripts/design-review-gate.js check --base origin/main --head HEAD` fails and the same with the `Design-Doc:` line passes.
4. On the PR, `design-review` runs the PR's copy (bootstrap notice): red while the body lacks the link, green after the body is edited (the `edited` event re-runs it).
5. After merge, the push run on `main` passes because the merged range adds this doc.

<!-- design-review
verdict: GO
doc_sha256: 29566b591fc5ddb13da55c0ada4cabb704182f10c19f14c33a5fedc680702c14
author_run: session_01XTbxEaDoN1o2Dd8sWpo3Mf
stamped_at: 2026-12-01T19:21:10Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-01-design-review-gate/comprehension.md
report_sha256 comprehension: 79ca90b3284609a23b2cc749baf2720bf092fb0799fe5c46a9bf0c876fa53d51
review adversarial: docs/designs/reviews/2026-12-01-design-review-gate/adversarial.md
report_sha256 adversarial: 4f8ae9573a01f5a4848f42f51ea9bfef7bbf19bb34d0309bc3626a3632fdb61e
review readiness: docs/designs/reviews/2026-12-01-design-review-gate/readiness.md
report_sha256 readiness: 0fa6301748784696abbdc3d66005c19a2ae6d982e445c8e9b34a43cdf974fd42
-->
