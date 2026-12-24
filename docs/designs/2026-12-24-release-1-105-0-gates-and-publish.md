# Gate and publish changes in 1.105.0

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-release-1-105-0-gates-and-publish/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to make and blocks the dangerous ones. This design covers the parts of release 1.105.0 that edit protected files, which are the paths in `config/design-review-policy.json` that need a reviewed design: three gate files and one publish workflow. Most of the code was written first, in small fixes on the release branch. This document came afterwards, and its first review found problems that are now fixed in the same change.

Terms:

*   **Engine**: `scripts/gates-engine.js`. It returns a verdict for a tool call: allow, warn, ask or deny.
*   **Security baseline**: `scripts/security-baseline.js`, a second set of checks. `applyBaseline(engineOutput, input, options)` merges its verdict into the engine's. An engine deny always stands. Claude Code already runs it; Pax and Kiro did not.
*   **Hold**: a pause a person's thumbs down puts on an action. The person releases it by typing a phrase such as "go ahead". `thumbgate holds release` clears current holds, `holds off` stops new ones and `holds list` only shows them. `thumbgate gates off all` switches every gate off. `thumbgate kiro-capture` is the command Kiro runs with each prompt the person types.
*   **Override**: a person can switch off one named rule for a while, or allow one exact call. `applyPersonOverrides` in `scripts/admin-override.js` applies this to a deny. ThumbGate's own guard rules can never be overridden.
*   **Pax and Kiro**: two agents with their own adapters, `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`. Each runs the engine and turns the verdict into an exit code: 2 blocks, 0 lets the call through. Neither can show the person an approval prompt.
*   **VSIX**: the VS Code extension's package file, kept on the GitHub release tagged `v<version>`. **ThumbGate build**: `thumbgate-<version>.tgz`, on a different GitHub release tagged `channel-github`, uploaded by `.github/workflows/publish-github-tarball.yml`. **The stores**: Open VSX and the VS Code Marketplace.

## Problem

1.  **An agent could relax ThumbGate through its own shell.** `thumbgate holds off` was allowed for every agent. So was `echo "go ahead" | thumbgate kiro-capture`, which makes the agent's text look like the person's prompt. A one-line `node -e` script could call `releaseHolds` or `setHoldsEnabled` directly. The Kiro and Pax adapters also never ran the security baseline, so there an agent could also run `holds release` and `gates off all`. (Plain `thumbgate uninstall` was already denied by the engine.)
2.  **A Kiro agent could delete the ThumbGate hooks file.** PR #6871, merged after 1.104.1, split a command into parts so that harmless reads of `.kiro/hooks` would pass. Five forms then got past it: `echo ''#; rm -rf .kiro/hooks`, a `for` loop, `$_`, `set --` and `D=$(echo .kiro/hooks); rm -rf "$D"`. No released version contains #6871.
3.  **The extension could be published before it can start.** From 1.105.0 the extension starts the ThumbGate build whose version equals the extension's. A different workflow uploads that build. If the extension reached the stores first, it would fail to start. Also, when a VSIX for the version was already on the `v<version>` release, the workflow kept that file there but sent the stores a newly built one.

## Goals

*   An agent in Pax or Kiro cannot run these, in the forms the tests cover: `holds release`, `holds off`, `gates off all`, `uninstall`, text piped into `kiro-capture`, or a `node -e` call to `releaseHolds` or `setHoldsEnabled`. They are denied. An agent in Claude Code or Cursor cannot run `holds off`, the piped `kiro-capture` or those `node -e` calls either.
*   A command that ThumbGate could not fully check is blocked in Pax and Kiro, not let through.
*   A person's override works in Pax and Kiro as it does in Claude Code.
*   Kiro self-protection blocks at least everything 1.104.1 blocks.
*   The stores get an extension only when its ThumbGate build can be downloaded, and they get the same VSIX as the `v<version>` release.

## Non-Goals

*   A shell interpreter. Scripts on disk, variables that hide a command name and calls to other internal functions (for example `runCli` in `scripts/unblock.js`) stay out of scope, as in `docs/designs/2026-12-08-person-only-break-glass.md`. The restored Kiro rule is a text match: it works when `.kiro` and the changing command both appear in the command.
*   Freehand and Hermes. Their adapters (`scripts/freehand-hook-gate.js` and `hermes-gate` in `bin/cli.js`) still run the engine without the baseline, so an agent there can still run `holds release`, `holds off` and `gates off all`. This is a known hole for the next release. The 1.105.0 notes must not say that every agent is covered.
*   Bringing back the read-only convenience from #6871. That needs its own design.
*   The Gemini repair, installer and doctor changes in the same release. They edit no protected file.

## Plan

**Engine (`scripts/gates-engine.js`).** Add `kiro-capture` to `GUARDED_THUMBGATE_SUBCOMMANDS`, next to `hook-auto-capture` and `cursor-prompt`, which carry a person's prompt in the same way. Add `releaseHolds` and `setHoldsEnabled` to `GUARDED_INTERPRETER_CALL_PATTERN`. Nothing else in the engine changes.

**Baseline (`scripts/security-baseline.js`, not a protected path, listed for completeness).** The guard-tamper check treats `holds off` like `holds release`.

**Adapters (`scripts/pax-hook-gate.js`, `scripts/kiro-hook-gate.js`).** One shared function, `withBaselineAndOverrides(engineOut, input, host)` in the Pax file, runs `applyBaseline` and then `applyPersonOverrides`, the order Claude Code uses. Both adapters call it before `verdictToPax`, also shared, turns the verdict into an exit code.

`verdictToPax` lets most "ask" verdicts through with exit 0, and prints nothing unless the verdict also carries advice. It now blocks an "ask" when the reason text contains one of these rule names:

*   `tg-sec-agent-self-unblock` or `tg-sec-guard-tamper`: the call would relax ThumbGate, for example `unset THUMBGATE_...`. Most such calls are already a deny.
*   `tg-sec-parse-error`, `shell-nesting-too-deep`, `shell-too-long` or `shell-too-many-possibilities`: part of the command was not checked. Without this, `thumbgate holds release` inside nine nested `bash -c` calls ran.

Pax's code mode (`run_code`) sends Python, not shell. The engine still reads the whole snippet as before. The baseline does not, because Python parsed as shell gives false blocks. Instead, `guardCommandInSnippet` checks each quoted string that contains "thumbgate" as a command. A command built from several strings is not caught.

**Kiro self-protection (`scripts/kiro-hook-gate.js`).** Restore the 1.104.1 rule: deny a shell command that both names `.kiro` and contains a changing command. The list is `SHELL_MUTATION_RE`: `rm`, `mv`, `cp`, `find`, `sed -i`, `python -c`, `git checkout` and similar. The splitting code from #6871 is removed.

**Publishing (`.github/workflows/publish-ide-marketplace.yml`).** If the VSIX for this version is already on the `v<version>` release, download it and publish that file. If it is not, upload the one just built and publish it. Then, before either store, request the ThumbGate build's address once a minute, up to 45 times. If it never answers, the job fails and neither store is updated; look at the `publish-github-tarball.yml` run, then re-run this job.

## Alternatives

*   **Correct only the document and leave overrides broken in Pax and Kiro.** Rejected: ThumbGate would tell the person an override was granted and then block the retry.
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
2.  Baseline and adapters. Tests: `tests/kiro-hooks.test.js` and `tests/pax-hook-gate.test.js` run each adapter as a process. `holds release`, `holds off`, `gates off all`, `uninstall` and the piped `kiro-capture` must exit 2. `holds list` must exit 0. Further tests in `tests/pax-hook-gate.test.js` cover nine nested shells, 210,000 characters of padding, code mode (three guard commands blocked, four ordinary snippets passed), a person's override in both adapters, and which "ask" verdicts block.
3.  Kiro self-protection. Test: five indirect ways to delete the hooks file are all denied.
4.  Workflow. Test: `tests/ide-marketplace-extensions.test.js` checks that the retained file is downloaded and that the wait comes before `ovsx publish`. It reads the workflow text; it does not run it.
5.  Before merge: the four test files and the full suite pass. After release: read the publish run, then confirm both stores show 1.105.0.

**Rollback.** Gate changes: revert the commit and ship a patch release; people update with `thumbgate update` or the installer. Workflow: revert the commit. A version already on a store cannot be replaced, so a bad extension needs a new version number.

## Accepted trade-offs

*   **Reading `.kiro` together with a changing command is blocked again.** For example, `ls .kiro/hooks && rm /tmp/x` is denied, and so is `find .kiro/steering -type f`, because `find` can delete. That is what 1.104.1 does. The agent can use `ls` or `cat` alone.
*   **Every other "ask" still passes in Pax and Kiro, usually with no message.** That is today's behavior. Only the rules listed in the Plan are blocked. Deciding the rest needs its own design.
*   **The baseline is new for Pax and Kiro.** Its other denials now apply there too, so a command that passed before may be blocked. The same rules already apply in Claude Code, and the person can override them. It also adds the baseline's running time to each call.
*   **A crash in the checks.** If the baseline cannot evaluate a command, it returns an "ask" (`tg-sec-parse-error`), which Pax and Kiro now block. An error outside that evaluation leaves the engine's verdict, as in Claude Code.
*   **Very long or deeply nested commands are now blocked in Pax and Kiro,** even harmless ones. The agent has to split them or put them in a file.
*   **The wait can hold a runner for 45 minutes.** It costs nothing on a public repository. The build workflow can itself take about that long, and a merge made with the default GitHub token does not start it until a daily check. In both cases this job fails safely and has to be re-run.
*   **The VSIX kept as a workflow artifact can differ from the published one.** It is uploaded before the retained file is fetched. The `v<version>` release has the published file.
*   **Not tested:** a live Kiro or Pax session, and the workflow against the real stores.
