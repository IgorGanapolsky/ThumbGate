# Person escape hatches: uninstall and break glass

## Problem

On 1.101.4 an agent that runs the ThumbGate uninstall command, or a package manager removing the `thumbgate` package, is hard-denied by the `self-protect-kill` floor gate, and the refusal only says the person should run it in a terminal. A person who asks their own Claude Code session to remove ThumbGate therefore sees a blocked command and no way forward inside the session. The break-glass command is likewise denied through Bash by `self-protect-config`, and its message omits the route the person actually has: typing `break glass: <reason>` in chat. A person must always be able to turn ThumbGate off, while an agent must never be able to do it silently.

## Plan

In `evaluateSelfProtectHardFloor`, add one narrow case. When the only matched floor gate is `self-protect-kill` and the Bash command is a single plain segment that removes ThumbGate (the CLI uninstall subcommand, directly or through a package runner, or a package manager removing exactly the `thumbgate` package), and Claude Code will show the owner an approval prompt (`ownerSeesPrompt`: Claude Code transcript, not an autonomous run, a prompting permission mode), return decision `ask` with a message naming the exact command. Otherwise keep the deny, now with a how-to-approve hint: run it in your own terminal (type `!` first in Claude Code) or leave bypass mode and retry.

For the break-glass command through Bash keep the deny (the CLI refuses non-terminal callers, so a prompt would be a dead end) and append the person's two routes: type `break glass: <reason>` in chat, or run the command in their own terminal.

An agent cannot answer the Claude Code approval prompt, so uninstall stays a human decision. Chained commands, command substitution, `kill`, deleting the hook runtime, other packages in the same removal and bypass-permissions mode all stay denied.

## Alternatives

1. Allow uninstall for an agent with no prompt: rejected, an agent could switch off its own checks.
2. Make break glass an `ask` too: rejected, the CLI refuses non-terminal callers, so approval would still fail; the chat route is the real hatch.
3. A new grant store or dashboard button: rejected, an agent running as the person can use both (PR 5839 precedent) and it is out of scope.
4. Only improve the message: rejected for uninstall, because the person then leaves the session for a task the prompt can carry.

## Detailed Implementation Plan

1. Add `bashIsLoneUninstall(command)` before `evaluateSelfProtectHardFloor` in `scripts/gates-engine.js`: reject empty text and any of newline, `;`, `&`, `|`, backtick, `$`, parentheses, `<`, `>`; resolve the segment with `resolveSegmentCommand`; accept a package runner (`npx`, `bunx`, optional `-y`) followed by `thumbgate` and `uninstall` only, a bare `thumbgate uninstall` with at most one flag, or `npm|pnpm|yarn|bun` with `uninstall|remove|rm|un` and exactly the one package `thumbgate`.
2. In `evaluateSelfProtectHardFloor`, before the additive-hook branch, when `matched.length === 1`, the gate is `self-protect-kill` and the helper accepts: return `ask` if `ownerSeesPrompt(input)`, else set the how-to-approve hint. For `self-protect-config` with `bashRunsGuardedThumbgateCommand`, set the break-glass hint. The existing deny path appends the hint.
3. Add `tests/escape-hatches.test.js` (ask for lone forms, deny for chained, kill, runtime delete, extra packages, bypass mode, break-glass wording) and the field-report session `2026-12-16-escape-hatches-blocked` in `tests/fixtures/field-reports/sessions.json`.
4. Run `node --test` on the escape-hatch, field-report, break-glass, self-protect and uninstall tests. Release through the GitHub tarball channel. Roll back by reverting the commit.

## Files

- `scripts/gates-engine.js` holds the floor evaluation and the new helper.
- `tests/escape-hatches.test.js` covers the new behavior.
- `tests/fixtures/field-reports/sessions.json` gains the field-report session.
- `.changeset/person-escape-hatches.md` records the release note.
- `docs/designs/2026-12-16-person-escape-hatches.md` records this plan.
- `docs/designs/reviews/2026-12-16-person-escape-hatches/concepts_brief.md`, `docs/designs/reviews/2026-12-16-person-escape-hatches/comprehension.md`, `docs/designs/reviews/2026-12-16-person-escape-hatches/adversarial.md` and `docs/designs/reviews/2026-12-16-person-escape-hatches/readiness.md` record the assumptions and independent reviews.
