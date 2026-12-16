# Person escape hatches: uninstall and break glass

## Problem

On 1.101.4 an agent that runs the ThumbGate uninstall command, or a package manager removing the `thumbgate` package, is hard-denied by the `self-protect-kill` floor gate, and the refusal only says the person should run it in a terminal. A person who asks their own Claude Code session to remove ThumbGate therefore sees a blocked command and no way forward inside the session. The break-glass command is likewise denied through Bash by `self-protect-config`, and its message omits the route the person actually has: typing `break glass: <reason>` in chat. A person must always be able to turn ThumbGate off, while an agent must never be able to do it silently.

## Goals and non-goals

Goal: the person can always switch ThumbGate off from inside their own Claude Code session, through a prompt only they can answer. Non-goals: no change to the kill, runtime-delete, env-override or hook-disable rules, no new grant store, no weakening in bypass-permissions, auto or autonomous mode, and no change to who may open break glass.

## Plan

In `evaluateSelfProtectHardFloor` (the floor that runs before every configured gate), add one narrow case. When exactly one floor gate matched, it is `self-protect-kill`, and the Bash command equals one of a fixed list of exact forms, return decision `ask` naming the full command. The shapes apply only to commands the kill rule already matches, so `--dry-run` (which the kill rule never matches) is not guarded and returns no decision, and `bunx thumbgate uninstall` is not matched by the kill rule today. The command is trimmed first. The forms are: `npx [-y|--yes] thumbgate[@version] uninstall`, `bunx thumbgate[@version] uninstall`, `thumbgate uninstall [--dry-run|--yes]`, and `npm|pnpm|yarn|bun uninstall|remove|rm|un [-g|--global] thumbgate [-g|--global]` (the flag before or after the package). A version is only letters, digits, dot, underscore and hyphen, so it cannot be a file, git or URL spec. The command must be at most 120 characters and is shown whole in the prompt. There is no environment prefix, wrapper, path, scope or extra flag, so the person approves exactly this string. What the string resolves to still depends on the person's PATH and project package settings; that residual risk is listed below.

The prompt is returned only when `ownerSeesPrompt(input)` holds (the hook payload's transcript is under `.claude`, it is not the plugin hook, `THUMBGATE_AUTONOMOUS` is unset, and `permission_mode` is `default`, `acceptEdits` or `auto`) and, in addition, `permission_mode` is not `auto`. An implementer must keep both conditions: `ownerSeesPrompt` alone admits `auto`. `auto` is excluded because the repo has no evidence that a person, not the classifier, answers a hook ask there; the existing `askOwner` makes the same exclusion. Anything else, including bypass-permissions mode, keeps the deny with a hint: run it in your own terminal (type `!` first in Claude Code) or leave bypass mode and retry.

For the break-glass command through Bash keep the deny (the CLI refuses non-terminal callers, so a prompt would be a dead end) and append the person's two routes: type `break glass: <reason>` in chat, or run the command in their own terminal. An agent cannot forge the chat route: it is read from the real UserPromptSubmit hook payload, and child agent sessions that quote it are refused (PR 5871).

An `ask` does not end the floor: the hook runs the remaining floor rules, so a later rule that refuses (for example the send gate or a repeat-after-deny check) still wins over the approval, and the person then sees that refusal instead of the prompt. A second matched floor gate also keeps the deny, because exactly one gate must match.

## Risks and limits

The approval prompt is Claude Code's own; a user-saved allow rule or "always allow" choice for that exact command would let it pass later, which is the person's own choice. Hosts without a prompt keep the deny. Residual risk: an agent that earlier planted a `thumbgate` shim on PATH or in `node_modules/.bin`, or a project `.npmrc` or `.yarnrc.yml` that redirects a package-manager script, could make an approved string run other code; planting needs a prior write that other floor gates watch, and the person remains the approver. Any published version or dist-tag is accepted as the version. The goal is therefore conditional: the prompt exists wherever Claude Code shows one, and elsewhere the person uses their own terminal. This is friction plus an audit signal, not authentication.

## Accepted trade-offs

- The new `ask` does not honor `THUMBGATE_APPROVAL_PROMPT=0` or CI the way `askOwner` does; a CI run has no `.claude` transcript so `ownerSeesPrompt` already denies it, and the person who turned approval prompts off is the same person asking to uninstall.
- The deny hint mentions leaving bypass mode even when the cause is auto mode or a non-Claude host; the terminal route in the same sentence applies to all of them.
- The break-glass hint depends on `self-protect-config` being the first matched gate, which holds because it is the only gate that matches that command.
- The caller-level rule that a later refusal wins over an `ask` already exists in the floor caller and is covered by its own tests; this change adds none for it. The field-report session is one entry in `tests/fixtures/field-reports/sessions.json` of the same shape as its neighbours (id, report, steps with tool, input and expect). The release note is `.changeset/person-escape-hatches.md` with front matter `"thumbgate": patch`.

## Alternatives

1. Allow uninstall for an agent with no prompt: rejected, an agent could switch off its own checks.
2. Make break glass an `ask` too: rejected, the CLI refuses non-terminal callers, so approval would still fail; the chat route is the real hatch.
3. A new grant store or dashboard button: rejected, an agent running as the person can use both (PR 5839 precedent) and it is out of scope.
4. Only improve the message: rejected for uninstall, because the person then leaves the session for a task the prompt can carry.
5. Accept any uninstall-shaped command after parsing: rejected, wrappers, env prefixes, paths and version specs can run something other than ThumbGate's uninstall.

## Detailed Implementation Plan

1. In `scripts/gates-engine.js` add `UNINSTALL_SHAPES` (the exact forms above) and `bashIsLoneUninstall(command)` before `evaluateSelfProtectHardFloor`.
2. In `evaluateSelfProtectHardFloor`, before the additive-hook branch, when `matched.length === 1`, the gate is `self-protect-kill` and the helper accepts: return `ask` if `ownerSeesPrompt(input)` and the mode is not `auto`, else set the how-to-approve hint. For `self-protect-config` with `bashRunsGuardedThumbgateCommand`, set the break-glass hint. The existing deny path appends the hint.
3. Add `tests/escape-hatches.test.js` with exact assertions: `ask` for the exact forms, including `--yes`, a pinned version, yarn, bun and pnpm; deny for chained commands, kill, runtime delete, extra packages, env prefixes, wrappers, paths, scopes, URL versions, bypass and auto modes, `THUMBGATE_AUTONOMOUS=1`, a payload with no `permission_mode`, the plugin hook and non-Claude transcripts; exactly 120 characters asks and 121 denies; the break-glass message contains the substrings `break glass: <reason>` and `own terminal`; and the field-report session `2026-12-16-escape-hatches-blocked` in `tests/fixtures/field-reports/sessions.json`.
4. Run `node --test` on `tests/escape-hatches.test.js`, `tests/field-report-regression.test.js`, `tests/break-glass-person-only.test.js`, `tests/break-glass-bash.test.js`, `tests/self-protect-enforcement.test.js`, `tests/self-protect-kill-separators.test.js`, `tests/hook-self-protection.test.js` and `tests/uninstall.test.js`. Release through the GitHub tarball channel. Roll back by reverting the commit and releasing again.

## Files

- `scripts/gates-engine.js` holds the floor evaluation and the new helper.
- `tests/escape-hatches.test.js` covers the new behavior.
- `tests/fixtures/field-reports/sessions.json` gains the field-report session.
- `.changeset/person-escape-hatches.md` records the release note.
- `docs/designs/2026-12-16-person-escape-hatches.md` records this plan.
- `docs/designs/reviews/2026-12-16-person-escape-hatches/concepts_brief.md`, `docs/designs/reviews/2026-12-16-person-escape-hatches/comprehension.md`, `docs/designs/reviews/2026-12-16-person-escape-hatches/adversarial.md` and `docs/designs/reviews/2026-12-16-person-escape-hatches/readiness.md` record the assumptions and independent reviews.

<!-- design-review
verdict: GO
doc_sha256: b97f2a8cd1606ff5614dd926cea32823e21366712ba90743577c64639d4a5829
author_run: session_01XTbxEZndXPTtFqNhqNyNj1
stamped_at: 2026-12-16T17:15:33Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-person-escape-hatches/comprehension.md
report_sha256 comprehension: 99b69fe800367f4286249fb4fb24cffe9d74f4f51b2c2049fe55ac7baaf913ca
review adversarial: docs/designs/reviews/2026-12-16-person-escape-hatches/adversarial.md
report_sha256 adversarial: 3c74806534fc327483a36f6e5de1568c81ad1d11a5b260cfd2d8e19e6d4c47ee
review readiness: docs/designs/reviews/2026-12-16-person-escape-hatches/readiness.md
report_sha256 readiness: 5212b7e61065f79a6d9453bfc81ceb147100d4a3a387d12a0ec2c88d23128ea5
-->
