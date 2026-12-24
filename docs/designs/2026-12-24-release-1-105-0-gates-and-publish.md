# Gate and publish changes in 1.105.0

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-release-1-105-0-gates-and-publish/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to make and blocks the dangerous ones. This design covers the parts of release 1.105.0 that edit protected files: three gate files and one publish workflow. The code was written first, in small fixes on the release branch, and this document was written afterwards so the changes get a review before they ship.

Terms:

*   **Engine**: `scripts/gates-engine.js`. It returns a verdict for a tool call: allow, warn, ask or deny.
*   **Security baseline**: `scripts/security-baseline.js`, a second set of checks. `applyBaseline(engineOutput, input, options)` merges its verdict into the engine's. An engine deny always stands. If the baseline itself throws, the engine's verdict is used.
*   **Hold**: a pause a person's thumbs down puts on an action. The person releases it by typing a phrase such as "go ahead".
*   **Pax and Kiro**: two agents with their own adapters, `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`. Each runs the engine and turns the verdict into an exit code: 2 blocks, 0 lets the call through. Neither can show the person an approval prompt.
*   **VSIX**: the VS Code extension's package file. **ThumbGate build**: `thumbgate-<version>.tgz` on the GitHub release tagged `channel-github`.

## Problem

1.  **An agent could relax ThumbGate through its own shell.** `thumbgate holds off` was allowed for every agent. So was `echo "go ahead" | thumbgate kiro-capture`, which makes the agent's text look like the person's prompt. A one-line `node -e` script could call `releaseHolds` or `setHoldsEnabled` directly. The Kiro and Pax adapters also never ran the security baseline, so there an agent could run `holds release`, `gates off all` and `uninstall`.
2.  **A Kiro agent could delete the ThumbGate hooks file.** PR #6871, merged after 1.104.1, split a command into parts so that harmless reads of `.kiro/hooks` would pass. Forms such as `echo ''#; rm -rf .kiro/hooks`, a `for` loop, `$_` and `set --` then got past it.
3.  **The extension could be published before it can start.** From 1.105.0 the extension starts the ThumbGate build that has its own version number. A different workflow uploads that build. If the extension reached the stores first, it would fail to start. Also, when a VSIX for the version was already on the GitHub release, the workflow kept that file there but sent the stores a newly built one.

## Goals

*   No listed command that clears a hold or turns ThumbGate off runs when an agent proposes it, in any agent whose adapter runs these checks, Pax and Kiro included.
*   Kiro self-protection blocks at least everything 1.104.1 blocks.
*   The stores get an extension only when its ThumbGate build can be downloaded, and they get the same VSIX as the GitHub release.

## Non-Goals

*   A shell interpreter. Scripts on disk, variables that hide a command name and other indirect forms stay out of scope, as in `docs/designs/2026-12-08-person-only-break-glass.md`.
*   Bringing back the read-only convenience from #6871. That needs its own design.
*   The Gemini repair, installer and doctor changes in the same release. They edit no protected file.

## Plan

**Engine (`scripts/gates-engine.js`).** Add `kiro-capture` to `GUARDED_THUMBGATE_SUBCOMMANDS`, next to `hook-auto-capture` and `cursor-prompt`, which carry a person's prompt in the same way. Add `releaseHolds` and `setHoldsEnabled` to `GUARDED_INTERPRETER_CALL_PATTERN`. Nothing else in the engine changes.

**Baseline (`scripts/security-baseline.js`, not a protected path, listed for completeness).** The guard-tamper check treats `holds off` like `holds release`.

**Adapters (`scripts/kiro-hook-gate.js`, `scripts/pax-hook-gate.js`).** Both pass the engine's output through `applyBaseline` with their own host name before turning it into an exit code. The baseline answers some guard changes with "ask". `verdictToPax` lets an "ask" through with exit 0, and prints nothing unless the verdict also carries advice. That function, which both adapters share, now blocks an "ask" whose reason names `tg-sec-agent-self-unblock` or `tg-sec-guard-tamper`. Every other "ask" keeps its current behavior.

**Kiro self-protection (`scripts/kiro-hook-gate.js`).** Restore the 1.104.1 rule: deny a shell command that both names `.kiro` and contains a changing command. The splitting code from #6871 is removed.

**Publishing (`.github/workflows/publish-ide-marketplace.yml`).** If the VSIX for this version is already on the GitHub release, download it and publish that file. Then, before either store, request the ThumbGate build's address once a minute, up to 45 times. If it never answers, the job fails and neither store is updated.

## Alternatives

*   **Block every "ask" in Pax and Kiro.** Safer, but it would also block ordinary requests that go through today. Rejected for a release that is meant to fix, not to change policy.
*   **Repair the #6871 parser.** Each fix so far left another shell form open. Rejected for this release; the shipped rule is known.
*   **Trigger the extension workflow from the build workflow.** Cleaner than waiting, but it changes two workflows and their triggers just before a release. Worth doing later.
*   **Publish and accept a short gap.** Rejected: a person who updates in that gap gets an extension whose server does not start.

## Files

*   `scripts/gates-engine.js` (edit)
*   `scripts/kiro-hook-gate.js` (edit)
*   `scripts/pax-hook-gate.js` (edit)
*   `.github/workflows/publish-ide-marketplace.yml` (edit)
*   `scripts/security-baseline.js` (edit, not protected)
*   `tests/break-glass-person-only.test.js`, `tests/kiro-hooks.test.js`, `tests/pax-hook-gate.test.js`, `tests/ide-marketplace-extensions.test.js` (edit)

## Detailed Implementation Plan

1.  Engine lists. Test: `tests/break-glass-person-only.test.js` refuses the piped `kiro-capture` and both `node -e` calls.
2.  Baseline and adapters. Tests: `tests/kiro-hooks.test.js` and `tests/pax-hook-gate.test.js` run each adapter as a process. `holds release`, `holds off`, `gates off all`, `uninstall` and the piped `kiro-capture` must exit 2. `holds list` must exit 0.
3.  Kiro self-protection. Test: five indirect ways to delete the hooks file are all denied.
4.  Workflow. Test: `tests/ide-marketplace-extensions.test.js` checks that the retained file is downloaded and that the wait comes before `ovsx publish`. It reads the workflow text; it does not run it.
5.  Before merge: the four test files and the full suite pass. After release: read the publish run, then confirm both stores show 1.105.0.

**Rollback.** Gate changes: revert the commit and ship a patch release; people update with `thumbgate update` or the installer. Workflow: revert the commit. A version already on a store cannot be replaced, so a bad extension needs a new version number.

## Accepted trade-offs

*   **Reading `.kiro` together with a changing command is blocked again.** For example, `ls .kiro/hooks && rm /tmp/x` is denied. That is what 1.104.1 does. The agent can run the two commands separately.
*   **Every other "ask" still passes in Pax and Kiro, usually with no message.** That is today's behavior. Only the two guard-change gates are blocked. Deciding the rest needs its own design.
*   **The baseline is new for Pax and Kiro.** Its other denials now apply there too, so a command that passed before may be blocked. This matches Claude Code. It also adds the baseline's running time to each call.
*   **If the baseline throws, the engine's verdict is used.** This is how `applyBaseline` already works for the other agents.
*   **The wait can hold a runner for 45 minutes.** It costs nothing on a public repository. If the build is later than that, a person or agent re-runs the job.
*   **Not tested:** a live Kiro or Pax session, and the workflow against the real stores.
