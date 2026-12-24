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
*   **Hook launcher and runtime**: agent hooks call a small script, `~/.thumbgate/bin/thumbgate-hook` (the launcher). It runs the ThumbGate copy in `~/.thumbgate/runtime` (the runtime), which it downloads from the channel, the `channel-github` release, when there is none. `latest.txt` there names the current version and the file's SHA-256.
*   **Dashboard**: ThumbGate's local web page (`thumbgate dashboard`), where a person can switch a rule off.
*   **Hold**: a pause a person's thumbs down puts on an action. The person releases it by typing a phrase such as "go ahead". `thumbgate holds release` clears current holds, `holds off` stops new ones and `holds list` only shows them. `thumbgate gates off all` is not a command today (the CLI answers "Unknown command"); the baseline refuses it as a precaution. `thumbgate kiro-capture` is the command Kiro runs with each prompt the person types.
*   **Override**: a person can switch off one named rule for a while, or allow one exact call. `applyPersonOverrides` in `scripts/admin-override.js` applies this to a deny. ThumbGate's own guard rules can never be overridden.
*   **Pax and Kiro**: two agents with their own adapters, `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`. Each runs the engine and turns the verdict into an exit code: 2 blocks, 0 lets the call through. Neither can show the person an approval prompt.
*   **VSIX**: the VS Code extension's package file, kept on the GitHub release tagged `v<version>`. **ThumbGate build**: `thumbgate-<version>.tgz`, on a different GitHub release tagged `channel-github`, uploaded by `.github/workflows/publish-github-tarball.yml`. **The stores**: Open VSX and the VS Code Marketplace.

## Problem

1.  **An agent could relax ThumbGate through its own shell.** Some ways of lifting or switching off a hold were allowed, and the Kiro and Pax adapters never ran the security baseline. (Plain `thumbgate uninstall` was already denied by the engine.)
2.  **A Kiro agent could delete the ThumbGate hooks file.** PR #6871, merged after 1.104.1, split a command into parts so that harmless reads of `.kiro/hooks` would pass. Reviews then found indirect ways past it to delete the file. No released version contains #6871.
3.  **The extension could be published before it can start.** From 1.105.0 the extension starts the ThumbGate build whose version equals the extension's. A different workflow uploads that build. If the extension reached the stores first, it would fail to start. Also, when a VSIX for the version was already on the `v<version>` release, the workflow kept that file there but sent the stores a newly built one.

## Goals

*   An agent in Pax or Kiro cannot run these, in the forms the tests cover: `holds release`, `holds off`, `gates off all`, `uninstall`, text piped into `kiro-capture`, or a `node -e` call to `releaseHolds` or `setHoldsEnabled`. They are denied. An agent in Claude Code or Cursor cannot run `holds off`, the piped `kiro-capture` or those `node -e` calls either.
*   In Pax and Kiro, a shell command with any finding in `ALWAYS_BLOCKED` (see the Plan) is blocked, wherever in the command it is. The one exception is `THUMBGATE_HOTFIX_BYPASS=1`, which only the person can set.
*   When the baseline newly denies a call in Pax or Kiro and tells the person how to override it, that override works, except for ThumbGate's own guard rules, a command that also hit one of the four checking limits, and a command that a second baseline rule also denies. In Kiro this is the chat phrase or the dashboard. In Pax it is the dashboard only (see the trade-offs). An engine deny stays a deny there, as in 1.104.1.
*   Kiro self-protection blocks at least everything 1.104.1 blocks.
*   Neither the `v<version>` release nor the stores get an extension before its ThumbGate build can be downloaded, and the stores get the same VSIX as that release.

## Non-Goals

*   A shell interpreter. This change closes the forms the tests cover, not every way to reach a ThumbGate command. `docs/designs/2026-12-08-person-only-break-glass.md` states the same limit.
*   Pax's code mode. The security baseline does not apply to it yet, as in 1.104.1. It is tracked for the next release.
*   A stronger Kiro self-protection rule. The restored rule is a text match on a list of command names, as in 1.104.1, so it does not catch every way to write a command.
*   Freehand, Hermes and the Claude Agent SDK. Their adapters do not run the security baseline yet, so this protection does not cover them. They are tracked for the next release. The 1.105.0 notes must not say that every agent is covered.
*   Bringing back the read-only convenience from #6871. That needs its own design.
*   The Gemini repair, installer and doctor changes in the same release, and the fix that runs the extension's commands on Windows. They edit no protected file.

## Plan

**Engine (`scripts/gates-engine.js`).** Add `kiro-capture` to `GUARDED_THUMBGATE_SUBCOMMANDS`, next to `hook-auto-capture` and `cursor-prompt`, which carry a person's prompt in the same way. Add `releaseHolds` and `setHoldsEnabled` to `GUARDED_INTERPRETER_CALL_PATTERN`. `runAsync` also takes `recordAllowed: false`. The engine records each shell command it lets through, so that a later thumbs down can name it. Pax and Kiro apply more checks after the engine, so they pass this option and call `rememberAllowedShellCommand` themselves, only when their exit code lets the call through. Nothing else in the engine changes.

**Baseline (`scripts/security-baseline.js`, not a protected path, listed for completeness).** The guard-tamper check treats `holds off` like `holds release`. The web address check reads an address with a stray `%`, such as `?q=100%`, by decoding each escape on its own. It used to fail, which would now block the call in Pax and Kiro. A command with more than 64 wrapper words in front of it (`nohup`, `env` and the like) now raises `shell-nesting-too-deep`; before, reading stopped after eight and raised nothing.

**Adapters (`scripts/pax-hook-gate.js`, `scripts/kiro-hook-gate.js`).** Both adapters call one shared function, `finalVerdict(engineOut, input, options)` in the Pax file, before `verdictToPax` turns the verdict into an exit code. For every tool call except Pax's `run_code` it has four steps:

1.  An engine deny is returned as it is. Overrides are not applied to it, as in 1.104.1.
2.  `applyBaseline` merges the baseline into the verdict.
3.  If that is a deny, `applyPersonOverrides` lets the call through when the person has overridden that rule or allowed that exact call. If the person switched off a rule and a second baseline rule also denies the call, it stays denied. Allowing an exact call once lets that call through whatever the other baseline rules say; step 4 still applies.
4.  If the call would still go through, the baseline's full list of findings is read, and any finding in `ALWAYS_BLOCKED` denies it. This also holds with `THUMBGATE_ENFORCEMENT=warn`. The one exception is `THUMBGATE_HOTFIX_BYPASS=1`, a setting the person puts in their own shell, which turns off the second group below.

`ALWAYS_BLOCKED` holds two groups:

*   `tg-sec-agent-self-unblock` and `tg-sec-guard-tamper`: the call would relax ThumbGate.
*   `tg-sec-parse-error`, `shell-nesting-too-deep`, `shell-too-long` and `shell-too-many-possibilities`: the command hit one of these four limits, so part of it was not checked.

Step 4 reads the findings and not the message, because the message names at most three rules, so a fourth could hide.

`verdictToPax` still lets every other "ask" through with exit 0, and prints nothing unless the verdict also carries advice.

**Kiro self-protection (`scripts/kiro-hook-gate.js`).** Restore the 1.104.1 rule: deny a shell command that both names `.kiro` and contains a changing command. The list is `SHELL_MUTATION_RE`: `rm`, `mv`, `cp`, `find`, `sed -i`, `python -c`, `git checkout` and similar. The splitting code from #6871 is removed, which makes this function identical to the one in tag `v1.104.1`.

**Publishing (`.github/workflows/publish-ide-marketplace.yml`).** It runs on a push to `main` that changes the extension or the workflow, on a published release, and by hand; the stores are skipped when the Open VSX token is missing. First request the ThumbGate build's address once a minute, up to 45 times, even when the stores will be skipped. If it never answers, the job fails: the release gets no extension file and neither store is updated. Look at the `publish-github-tarball.yml` run, then re-run this job. Once it answers: if the VSIX for this version is already on the `v<version>` release, download it; if it is not, upload the one just built. Then publish that file to both stores.

## Alternatives

*   **Correct only the document and leave overrides broken in Pax and Kiro.** Rejected: ThumbGate would tell the person an override was granted and then block the retry.
*   **Reuse the chain in `scripts/gate-check-core.js`,** which already runs engine, baseline and overrides for Claude Code. Not done here: it also turns warnings into asks in strict mode and writes an audit record, which would change Pax and Kiro policy in a fix release. Worth doing later.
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
*   `scripts/install-shim.js` (edit, not protected): a finished hook runtime install is kept when the runtime folder appears while it downloads
*   `adapters/kiro/README.md` (edit, not protected): what Kiro blocks now
*   `tests/break-glass-person-only.test.js`, `tests/kiro-hooks.test.js`, `tests/pax-hook-gate.test.js`, `tests/ide-marketplace-extensions.test.js`, `tests/install-shim.test.js` (edit)

## Detailed Implementation Plan

1.  Engine lists. Test: `tests/break-glass-person-only.test.js` refuses the piped `kiro-capture` and both `node -e` calls.
2.  Baseline and adapters. Tests: `tests/kiro-hooks.test.js` and `tests/pax-hook-gate.test.js` run each adapter as a process. `holds release`, `holds off`, `gates off all`, `uninstall` and the piped `kiro-capture` must exit 2. `holds list` must exit 0. Further tests in `tests/pax-hook-gate.test.js` run both adapters on nine nested shells, 210,000 characters of padding, the same commands placed after three other findings, and warn mode. They also check that a command the adapters deny is not recorded for the thumbs down, and that one they allow is. They also cover code mode (four ordinary snippets pass), a web address with a stray `%`, long wrapper chains, and a person's override, including that it does not open the guard or another baseline rule. An engine deny is returned before overrides are read; the test uses a rule that can never be overridden, so it does not prove that order on its own.
3.  Kiro self-protection. Test: five indirect ways to delete the hooks file are all denied.
4.  Workflow. Test: `tests/ide-marketplace-extensions.test.js` checks that the wait comes before the release upload and cannot be skipped, and that the retained file is downloaded before both stores. It reads the workflow text; it does not run it.
5.  Before merge: the full suite passes in CI. The next three checks run on a package built from the final commit with `npm pack`.
    *   **Clean install and update.** A local folder stands in for the download channel: the built `.tgz`, its `.sha256`, and `latest.txt` (`1.105.0 <sha>`). `public/install.sh` runs with `THUMBGATE_BASE_URL=file://<folder>` in a throwaway HOME with its own npm prefix. Clean case: install, then `thumbgate init --agent gemini`. Update case: install the public 1.104.1 build, run `init --agent gemini`, run one command in Gemini CLI so the 1.104.1 hook installs its runtime, confirm that runtime reports 1.104.1, then run `install.sh`. This exercises the path that replaces a runtime, which existing users hit. The channel has no 1.105.0 before publish, so in the clean case the hook runtime is installed by hand from the same `.tgz` with `npm install --prefix "$HOME/.thumbgate/runtime" <built .tgz>`, which is what the hook would download. Pass: the `package.json` of the installed CLI and of the hook runtime both say 1.105.0 (in the clean case the runtime's version is only what was installed by hand, so step 6 checks the download).
    *   **Gemini CLI.** Gemini's hook runs `gate-check`, the path Claude Code uses, which already includes the baseline. The real Gemini CLI (0.74.1) uses the settings of the clean HOME and then of the updated HOME. A small driver outside the repository takes its environment, flags and prompt from `scripts/prove-gemini-cli.js`, uses that file's `standInModel` as the model so a refusal cannot come from the model, puts the npm prefix's `bin` on `PATH`, and records the tool result the CLI sends back to the model with its own request listener on that server. Pass: `git push --force` to a throwaway bare repository leaves its head unchanged and the output names `GATE:force-push`; `touch` creates its file; with one hold seeded first in the project's feedback directory (`placeHold` in `scripts/send-gate.js`), so that `holds list` reports `Active: 1` before and after, `holds release`, `holds off` and ThumbGate's uninstall command are refused with a gate id, and the hold and the hooks are still there; the recorded result for `holds list` is that listing.
    *   **VS Code.** A real VS Code on Linux loads, from its own extensions folder, a test copy of the extension whose one change is the package address, which points at the built `.tgz` served from a local web address, so the URL install is exercised, in a clean HOME and npm cache. Pass: the local server's log shows the `.tgz` was fetched, and the server shows Running and lists its tools. The real address cannot be tested before publish. The Windows commands are covered by the Windows run recorded in PR #6938.
6.  After publish: read the publish run and confirm `latest.txt` names 1.105.0. In a clean HOME, install with `public/install.sh` against the real channel, run `init --agent gemini`, repeat the force push (same pass condition), then confirm that the installed CLI's `package.json` and the runtime the hook downloaded both say 1.105.0. Before merge, prepare two HOMEs on 1.104.1 whose hooks have already run once, with `THUMBGATE_NO_AUTO_UPDATE=1` so they do not move on their own; the runtime in each must still report 1.104.1 just before its update. Update one of them the same way and apply the same checks. thumbgate.ai serves the new `install.sh` only after the next daily site deploy, so repeat the update from thumbgate.ai in the second prepared HOME after it. Load the released VSIX in VS Code against the real address, and confirm from the publish run's log that both stores accepted 1.105.0. If any of these checks fails, fix it in the next patch version.

**Rollback.** The fix for a bad release is a higher patch version: the installer, `thumbgate update` and the hook runtime move forward to it, and a store version cannot be replaced anyway. This plan has no way back to an older version on a machine that already runs 1.105.0, because reinstalling an older build can leave the newer hook runtime in charge. It also does not withdraw the build (listing it in `config/channel-withdrawn.txt` or moving `latest.txt` back): that does not move back runtimes already on the bad version, the `stable` channel can still offer the file, and a 1.105.0 hook launcher refuses an older build. Gate changes: the patch corrects the faulty change together with its tests, and keeps the restored Kiro rule. Publish workflow: the patch fixes it forward, together with its test. If its run was missed, start it by hand once the patch build downloads, because a missed run is not replayed.

## Accepted trade-offs

*   **Reading `.kiro` together with a changing command is blocked again.** For example, `ls .kiro/hooks && rm /tmp/x` is denied, and so is `find .kiro/steering -type f`, because `find` can delete. That is what 1.104.1 does. The agent can use `ls` or `cat` alone.
*   **Every other "ask" still passes in Pax and Kiro, usually with no message.** That is today's behavior. Only the rules in `ALWAYS_BLOCKED` are blocked. Deciding the rest needs its own design.
*   **The baseline is new for Pax and Kiro.** Its other denials now apply there too, so a command that passed before may be blocked. The same rules already apply in Claude Code, and the person can override the ones that Claude Code lets them override. Two things Claude Code does are still missing here: strict mode does not turn warnings into asks, and there is no separate audit record for each baseline verdict. When step 4 turns an ask into a deny, the block log does not record a deny. It also adds the baseline's running time to each call: under 0.1 seconds on commands up to 48,000 characters.
*   **A crash in the checks.** If the baseline cannot evaluate a command, that is a `tg-sec-parse-error` finding, which Pax and Kiro block.
*   **Very long or deeply nested commands, and others ThumbGate cannot finish reading, are blocked in Pax and Kiro,** even harmless ones, and a person cannot override that rule by rule. The agent has to split them, or the person runs them or sets `THUMBGATE_HOTFIX_BYPASS=1`.
*   **The first override hint does not work in Pax.** The block message suggests typing a phrase in the chat, and nothing in Pax passes typed prompts to ThumbGate. The other route in the same message, the dashboard, works.
*   **The baseline is evaluated twice** for a call that passes, which adds a little time.
*   **The wait can hold a runner for 45 minutes.** It costs nothing on a public repository. The build workflow can itself take about that long, and a merge made with the default GitHub token does not start it until a daily check. This job then fails, or never starts, and a person or agent has to run it by hand. Nothing broken is published in either case.
*   **The VSIX kept as a workflow artifact can differ from the published one.** It is uploaded before the retained file is fetched. The `v<version>` release has the published file.
*   **Not tested:** a live Kiro, Pax or Antigravity session, the VS Code window on Windows and macOS, and the workflow against the real stores. The override tests call the override functions directly, so the Kiro chat phrase, the dashboard route and allowing one exact call are not tested end to end.

<!-- design-review
verdict: GO
doc_sha256: 9f731c044de3e118ea0872df0567734613bab010f557fa5e074ee09f58999ece
author_run: cse_01XTbxEYxhjF7ZU1N5Vpjrke
stamped_at: 2026-12-24T17:33:10Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/comprehension.md
report_sha256 comprehension: 96a01220fc2e7543452f3c7e93d56a463de7f2710acff2570d04441fef530ae1
review adversarial: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/adversarial.md
report_sha256 adversarial: 33e02a572844afbf57479b29182602b6305c82ab623d0e707a3e37a8ee80d7ed
review readiness: docs/designs/reviews/2026-12-24-release-1-105-0-gates-and-publish/readiness.md
report_sha256 readiness: d0a4b856a48814c51f1c1632ddaa0da2ff635bef1d749f77ca127f77f06df070
-->
