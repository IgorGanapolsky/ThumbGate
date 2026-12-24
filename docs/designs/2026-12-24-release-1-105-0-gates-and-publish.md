# Gate and publish changes in 1.105.0

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-release-1-105-0-gates-and-publish/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to make and blocks the dangerous ones. This design covers the parts of release 1.105.0 that edit protected files, which are the paths in `config/design-review-policy.json` that need a reviewed design: three gate files and one publish workflow. Most of the code was written first, in small fixes on the release branch. This document came afterwards, and reviews of earlier drafts found problems. Some are fixed in the same change and the rest are listed as limits.

Terms:

*   **Engine**: `scripts/gates-engine.js`. It returns a verdict for a tool call: allow, warn, ask or deny.
*   **Security baseline**: `scripts/security-baseline.js`, a second set of checks. `applyBaseline(engineOutput, input, options)` merges its verdict into the engine's. An engine deny always stands. Claude Code already runs it; Pax and Kiro did not.
*   **Hold**: a pause a person's thumbs down puts on an action. The person releases it by typing a phrase such as "go ahead". `thumbgate holds release` clears current holds, `holds off` stops new ones and `holds list` only shows them. `thumbgate gates off all` is not a command today (the CLI answers "Unknown command"); the baseline refuses it as a precaution. `thumbgate kiro-capture` is the command Kiro runs with each prompt the person types.
*   **Override**: a person can switch off one named rule for a while, or allow one exact call. `applyPersonOverrides` in `scripts/admin-override.js` applies this to a deny. ThumbGate's own guard rules can never be overridden.
*   **Pax and Kiro**: two agents with their own adapters, `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`. Each runs the engine and turns the verdict into an exit code: 2 blocks, 0 lets the call through. Neither can show the person an approval prompt.
*   **VSIX**: the VS Code extension's package file, kept on the GitHub release tagged `v<version>`. **ThumbGate build**: `thumbgate-<version>.tgz`, on a different GitHub release tagged `channel-github`, uploaded by `.github/workflows/publish-github-tarball.yml`. **The stores**: Open VSX and the VS Code Marketplace.

## Problem

1.  **An agent could relax ThumbGate through its own shell.** `thumbgate holds off` was allowed for every agent. So was `echo "go ahead" | thumbgate kiro-capture`, which makes the agent's text look like the person's prompt. A one-line `node -e` script could call `releaseHolds` or `setHoldsEnabled` directly. The Kiro and Pax adapters also never ran the security baseline, so there an agent could also run `holds release`. (Plain `thumbgate uninstall` was already denied by the engine.)
2.  **A Kiro agent could delete the ThumbGate hooks file.** PR #6871, merged after 1.104.1, split a command into parts so that harmless reads of `.kiro/hooks` would pass. Five forms then got past it: `echo ''#; rm -rf .kiro/hooks`, a `for` loop, `$_`, `set --` and `D=$(echo .kiro/hooks); rm -rf "$D"`. No released version contains #6871.
3.  **The extension could be published before it can start.** From 1.105.0 the extension starts the ThumbGate build whose version equals the extension's. A different workflow uploads that build. If the extension reached the stores first, it would fail to start. Also, when a VSIX for the version was already on the `v<version>` release, the workflow kept that file there but sent the stores a newly built one.

## Goals

*   An agent in Pax or Kiro cannot run these, in the forms the tests cover: `holds release`, `holds off`, `gates off all`, `uninstall`, text piped into `kiro-capture`, or a `node -e` call to `releaseHolds` or `setHoldsEnabled`. They are denied. An agent in Claude Code or Cursor cannot run `holds off`, the piped `kiro-capture` or those `node -e` calls either.
*   In Pax and Kiro, a shell command with any finding in `ALWAYS_BLOCKED` (see the Plan) is blocked, wherever in the command it is.
*   When the baseline newly denies a call in Pax or Kiro and tells the person how to override it, that override works, except for ThumbGate's own guard rules and for a command that also hit one of the four checking limits. In Kiro this is the chat phrase or the dashboard. In Pax it is the dashboard only (see the trade-offs). An engine deny stays a deny there, as in 1.104.1.
*   Kiro self-protection blocks at least everything 1.104.1 blocks.
*   The stores get an extension only when its ThumbGate build can be downloaded, and they get the same VSIX as the `v<version>` release.

## Non-Goals

*   A shell interpreter. This change closes the forms named here, not every way to reach a ThumbGate command. As in `docs/designs/2026-12-08-person-only-break-glass.md`, these stay open for all agents: scripts on disk, variables that hide a command name, calls to other internal functions, inline code that starts the CLI with a list of arguments, the CLI under a name other than `thumbgate` or `bin/cli.js`, and text piped into a shell from anything but a simple `echo`, `printf` or heredoc.
*   Pax's code mode. `run_code` sends Python, which only the engine reads, as in 1.104.1. The engine checks the snippet as one shell command, so most commands inside `shell("...")` are not blocked, dangerous ones included. This is not new, and it is tracked as an urgent bug. An earlier version of this change matched the snippet as text; it was removed because the pattern could hang on ordinary snippets.
*   A stronger Kiro self-protection rule. The restored rule is a text match on a list of command names. A command written with its full path, such as `/bin/rm`, is not matched. That is how 1.104.1 behaves.
*   Freehand, Hermes and the Claude Agent SDK. Their adapters (`scripts/freehand-hook-gate.js`, `hermes-gate` in `bin/cli.js` and `adapters/claude-agent-sdk/index.js`) still run the engine without the baseline, so an agent there can still run `holds release` and `holds off`. This is a known hole for the next release. The 1.105.0 notes must not say that every agent is covered.
*   Bringing back the read-only convenience from #6871. That needs its own design.
*   The Gemini repair, installer and doctor changes in the same release. They edit no protected file.

## Plan

**Engine (`scripts/gates-engine.js`).** Add `kiro-capture` to `GUARDED_THUMBGATE_SUBCOMMANDS`, next to `hook-auto-capture` and `cursor-prompt`, which carry a person's prompt in the same way. Add `releaseHolds` and `setHoldsEnabled` to `GUARDED_INTERPRETER_CALL_PATTERN`. Nothing else in the engine changes.

**Baseline (`scripts/security-baseline.js`, not a protected path, listed for completeness).** The guard-tamper check treats `holds off` like `holds release`. The web address check reads an address with a stray `%`, such as `?q=100%`, by decoding each escape on its own. It used to fail, which would now block the call in Pax and Kiro.

**Adapters (`scripts/pax-hook-gate.js`, `scripts/kiro-hook-gate.js`).** Both adapters call one shared function, `finalVerdict(engineOut, input, options)` in the Pax file, before `verdictToPax` turns the verdict into an exit code. For every tool call except Pax's `run_code` it has four steps:

1.  An engine deny is returned as it is. Overrides are not applied to it, as in 1.104.1.
2.  `applyBaseline` merges the baseline into the verdict.
3.  If that is a deny, `applyPersonOverrides` lets the call through when the person has overridden that rule or allowed that exact call. If the person switched off a rule and a second baseline rule also denies the call, it stays denied. Allowing an exact call once lets that call through whatever the other baseline rules say; step 4 still applies.
4.  If the call would still go through, the baseline's full list of findings is read, and any finding in `ALWAYS_BLOCKED` denies it. This also holds with `THUMBGATE_ENFORCEMENT=warn`. The one exception is `THUMBGATE_HOTFIX_BYPASS=1`, a setting the person puts in their own shell, which turns off the second group below.

`ALWAYS_BLOCKED` holds two groups:

*   `tg-sec-agent-self-unblock` and `tg-sec-guard-tamper`: the call would relax ThumbGate.
*   `tg-sec-parse-error`, `shell-nesting-too-deep`, `shell-too-long` and `shell-too-many-possibilities`: the command hit one of these four limits, so part of it was not checked. Without this, `thumbgate holds release` inside nine nested `bash -c` calls ran.

Step 4 reads the findings and not the message, because the message names at most three rules, so a fourth could hide.

`verdictToPax` still lets every other "ask" through with exit 0, and prints nothing unless the verdict also carries advice.

**Kiro self-protection (`scripts/kiro-hook-gate.js`).** Restore the 1.104.1 rule: deny a shell command that both names `.kiro` and contains a changing command. The list is `SHELL_MUTATION_RE`: `rm`, `mv`, `cp`, `find`, `sed -i`, `python -c`, `git checkout` and similar. The splitting code from #6871 is removed, which makes this function identical to the one in tag `v1.104.1`.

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
*   `adapters/kiro/README.md` (edit, not protected): what Kiro blocks now
*   `tests/break-glass-person-only.test.js`, `tests/kiro-hooks.test.js`, `tests/pax-hook-gate.test.js`, `tests/ide-marketplace-extensions.test.js` (edit)

## Detailed Implementation Plan

1.  Engine lists. Test: `tests/break-glass-person-only.test.js` refuses the piped `kiro-capture` and both `node -e` calls.
2.  Baseline and adapters. Tests: `tests/kiro-hooks.test.js` and `tests/pax-hook-gate.test.js` run each adapter as a process. `holds release`, `holds off`, `gates off all`, `uninstall` and the piped `kiro-capture` must exit 2. `holds list` must exit 0. Further tests in `tests/pax-hook-gate.test.js` run both adapters on nine nested shells, 210,000 characters of padding, the same commands placed after three other findings, and warn mode. They also cover code mode (four ordinary snippets pass), a web address with a stray `%`, and a person's override, including that it does not open the guard, another baseline rule or an engine deny.
3.  Kiro self-protection. Test: five indirect ways to delete the hooks file are all denied.
4.  Workflow. Test: `tests/ide-marketplace-extensions.test.js` checks that the retained file is downloaded first and that the wait comes before both stores. It reads the workflow text; it does not run it.
5.  Before merge: the four test files and the full suite pass. After release: read the publish run, then confirm both stores show 1.105.0.

**Rollback.** Gate changes: revert the commit and ship a patch release; people update with `thumbgate update` or the installer. Workflow: revert the commit. A version already on a store cannot be replaced, so a bad extension needs a new version number.

## Accepted trade-offs

*   **Reading `.kiro` together with a changing command is blocked again.** For example, `ls .kiro/hooks && rm /tmp/x` is denied, and so is `find .kiro/steering -type f`, because `find` can delete. That is what 1.104.1 does. The agent can use `ls` or `cat` alone.
*   **Every other "ask" still passes in Pax and Kiro, usually with no message.** That is today's behavior. Only the rules in `ALWAYS_BLOCKED` are blocked. Some of the others, such as `tg-sec-dynamic-shell`, also mean that ThumbGate was unsure. Deciding the rest needs its own design.
*   **The baseline is new for Pax and Kiro.** Its other denials now apply there too, so a command that passed before may be blocked. The same rules already apply in Claude Code, and the person can override the ones that Claude Code lets them override. Two things Claude Code does are still missing here: strict mode does not turn warnings into asks, and there is no separate audit record for each baseline verdict. When step 4 turns an ask into a deny, the block log still shows the ask or, for some of these rules in warn mode, nothing. It also adds the baseline's running time to each call: under 0.1 seconds on commands up to 48,000 characters. The engine itself is slow on such commands (about 35 seconds at that length, the same in 1.104.x), which can pass a host's hook limit. That is tracked separately.
*   **A crash in the checks.** If the baseline cannot evaluate a command, that is a `tg-sec-parse-error` finding, which Pax and Kiro block.
*   **Very long or deeply nested commands, and others ThumbGate cannot finish reading, are blocked in Pax and Kiro,** even harmless ones, and a person cannot override that. The agent has to split them, or the person runs them.
*   **The first override hint does not work in Pax.** The block message suggests typing a phrase in the chat, and nothing in Pax passes typed prompts to ThumbGate. The other route in the same message, the dashboard, works.
*   **The baseline is evaluated twice** for a call that passes, which adds a little time.
*   **The wait can hold a runner for 45 minutes.** It costs nothing on a public repository. The build workflow can itself take about that long, and a merge made with the default GitHub token does not start it until a daily check. This job then fails, or never starts, and a person or agent has to run it by hand. Nothing broken is published in either case.
*   **The VSIX kept as a workflow artifact can differ from the published one.** It is uploaded before the retained file is fetched. The `v<version>` release has the published file.
*   **Not tested:** a live Kiro or Pax session, and the workflow against the real stores.

<!-- design-review
verdict: GO
doc_sha256: c52fee08571a2f8d445a9f69b6ee5924f7d7cbb7c5839961d9f8fc03a251e41d
author_run: e310fabf-5143-5230-ba67-9ecc040775e4
stamped_at: 2026-12-24T15:28:50Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/comprehension.md
report_sha256 comprehension: 6e87df3c31088b867c3b8bc94aaeff0502dceec9da368c95ebca606e4fcb10a1
review adversarial: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/adversarial.md
report_sha256 adversarial: f6d3d5ab2fbf758250f11a2b42edaebea48ff74c13e5e234fbc812eb496c92f9
review readiness: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/readiness.md
report_sha256 readiness: 80c0b46a0871b5c79acaf26922e6df47b44de5269c4078f786cebd59a38e59e8
-->
