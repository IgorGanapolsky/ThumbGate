# A heredoc that only writes a notes file is not a force push

Summary: a document heredoc is treated as text, not as a command, when the environment is plain.

Status: revision 6 (adds the environment guard from Codex review on PR 6274). Review process: `.claude/skills/design-review/SKILL.md`. Reports: `docs/designs/reviews/2026-12-14-inert-push-text/`. History: revisions 1 to 4 tried to treat quoted text in `echo`, `printf`, `git commit` and `gh` commands as inert too. Seven adversarial rounds each found a real bypass of that cleaner (pipe into `sh`, escaped quotes, heredoc into an interpreter, write-then-run, unquoted heredoc expansion, a header hidden in an open quote, quotes in a `#` comment, `>&file`, `printf -v 'a[$(..)]'`, `${x@P}`, `$[x]`, fragments joined by `printf -v`, and carriage returns that make the cleaner and bash pair quotes differently). The conclusion, recorded under Accepted trade-offs, is that no pattern cleaner for quoted text is safe on a hard block, so revision 5 keeps only the one case the shell itself makes inert.

Scope of relief: only the three push gates `force-push`, `deploy-force-push-main` and `push-without-thread-check` and the workflow sentinel stop matching the heredoc body. Other gates that match the bare words (`protected-branch-push`, the shared-tree push gates, `on-demand-careful-mode`) still do, so a note that mentions `git push origin main` can still be blocked; that is a follow-up. New limit: a document heredoc is now allowed where it used to be blocked, so writing a push into `x.md` and then running `bash x.md` is a two-step route the text gate no longer sees at step one; step two carries no push text. Accepted for the reason under Accepted trade-offs.

Terms. "Person" is the human using the agent. "Gate" is an entry in `config/gates/*.json` with an `id`, a regex `pattern` and an `action`. "Push gate" is a built-in gate whose pattern starts with `git\s+push`: `force-push` (a catastrophic hard block), `deploy-force-push-main`, `push-without-thread-check`. Pipeline in `scripts/gates-engine.js`: `matchGate` tests each gate's regex against the command; `evaluateBlockingFloor` denies the hard-block gates first; `workflow-sentinel` scores the command text for predicted failure; `canonicalRetryInput` re-matches a canonical spelling of the command (so `/usr/bin/git push` and `"git" push` are caught) by flattening it onto one line with `; `. A gate with no `source`, or `source` of `harness`, is one shipped in `config/gates/*.json`; learned and user gates are not touched.

## Problem

A Claude Enterprise field report (14 Dec 2026, ThumbGate 1.101.1; file `thumbgate-grades-2026-12-14.md` in project files) scored usefulness 35/100. Its first concrete finding: the force-push gate blocked a command that only wrote a markdown file. It is a false positive on a hard block the person cannot override.

Reproduced on 14 Dec 2026 with the real engine: `cat > notes.md <<EOF` with a body line containing the words of a force push is denied by `force-push`. Cause: the push gates are regexes over the raw command, and the canonical retry pass flattens the heredoc onto one line, which puts the body in command position.

## Goals and non-goals

Goal: a command that is exactly one heredoc into a document file is not matched by the push gates or the sentinel on the strength of its body text. Every real force push, alone or next to such a heredoc, still denies.

Non-goals: cleaning quoted text of `echo`, `printf`, `git commit` or `gh` (see Accepted trade-offs); the other findings in the report (duplicate MCP registration, lesson relevance, rule creation); any change to hard-block lists or posture.

## Plan

`textWithoutInertForcePushMentions(command)` in `scripts/gates-engine.js` returns the command unchanged unless ALL of these hold, in which case it returns only the header line:

0. The heredoc header must be line 1 of the command. A heredoc after `cd x &&` or a leading blank line is not recognised and the command is judged unchanged.
1. Line 1 matches `cat|tee [-a] [>|>>] <path> <<TAG` (never `<<-`: bash strips leading tabs from the closing line there, so a tab-indented TAG ends the body earlier than an exact match does, which hid a real push in round 5), where `<path>` is made only of letters, digits, `_ . / ~ -` and ends in `.md` (a markdown note is not run by any toolchain; `.txt`, `.log`, `.rst`, `.json`, `.yml`, `.yaml`, `.html` and `.csv` are left out because each can be read as config or executed, and the field report was about markdown). The path may not start with `-`, and TAG is a word, optionally in single or double quotes.
2. A later line equals TAG exactly (no trailing whitespace; a missing closing line means unchanged), and every line after it is blank.
3. The whole text is printable ASCII, tab and newline only (so no carriage return, NBSP, vertical tab, form feed, BOM or U+2028: JavaScript `\s` treats several of these as whitespace and bash does not, which let a tag such as `<<` NBSP `EOF` end the heredoc at different lines in each; round 6). Header whitespace is a space or tab, never `\s`.
4. If TAG is unquoted (the shell expands the body), the body contains no `$`, backtick or backslash. A quoted TAG body is never expanded by the shell, so any text is data.
5. The gate process environment cannot swap `cat` or `tee` (`shellEnvironmentKeepsCatAndTeeReal`): no `BASH_FUNC_cat%%` or `BASH_FUNC_tee%%` exported function, no `BASH_ENV`, `ENV`, `CLAUDE_ENV_FILE`, `ZDOTDIR` or `SHELLOPTS`, and `PATH` is set with every entry absolute and non-empty. An unset or empty `PATH` fails closed (command unchanged). Otherwise the cleaner returns the command unchanged. The cleaner takes the environment as a second argument for tests and defaults to `process.env`. This narrows the Codex P1 finding that an exported function or PATH shadow could run a push behind a heredoc header.

`isInertGitPushText(gate, toolName, toolInput)` applies it to built-in Bash gates whose pattern starts with `git\s+push`, and returns true when the gate regex no longer matches the cleaned text; any error returns false. It is called in `matchGate` and in the blocking-floor matcher. `sentinelToolInput` hands the sentinel the cleaned command only for commands mentioning `git push`. `canonicalRetryInput` canonicalizes the cleaned text, so the flattened retry has no heredoc body.

## Alternatives

1. Clean quoted text of echo, printf, git commit and gh as well (revisions 1 to 4). Rejected after four rounds of verified bypasses; round 5 found one more in this narrower design (`<<-` tab-stripped terminator), closed by not supporting `<<-`; round 6 found Unicode whitespace after `<<` (JavaScript and bash disagree on the tag), closed by accepting printable ASCII only.
2. Anchor the gate regexes to command position. Rejected: heredoc body lines start at line start, and the flattened retry makes it worse.
3. Warn instead of block for push gates. Rejected: force-push is a catastrophic hard block.
4. Parse commands with a real shell parser. Rejected for now: a large dependency; revisit if more false positives of the quoted-text kind reach the field reports.

## Risks

A bypass would be a real force push hidden by the cleaner. The only text removed is the body of a heredoc to `cat` or `tee` writing a document, with nothing after it. By shell semantics a quoted-tag body is never expanded or executed, and an unquoted-tag body without `$`, backtick or backslash has nothing to expand. The header path charset has no quote, space, `;`, `&`, `|`, `$` or backtick, so it cannot smuggle a second command. A command with anything else after the closing line is returned unchanged and judged in full. Known limit, accepted: a document written this way and executed by a later, separate command is not caught; that was already uncaught for any content-free command. A harmless `echo "..." > notes.md` that mentions a force push, and commit-message text that does, stay blocked until a safe approach exists.

## Files

- `scripts/gates-engine.js` (edit: the cleaner, `isInertGitPushText`, `sentinelToolInput`, `canonicalRetryInput`, the two call sites, export of the cleaner for tests)
- `tests/force-push-inert-text.test.js` (new: allowed heredocs, still-blocked real pushes, executable shapes that keep the old match)
- `tests/fixtures/field-reports/sessions.json` (edit: new session `2026-12-14-force-push-false-positive` replayed through the real hook)
- `docs/designs/2026-12-14-inert-push-text.md` and `docs/designs/reviews/2026-12-14-inert-push-text/` (this design and its reviews)
- `.changeset/inert-push-text.md` (new: patch note)

## Detailed Implementation Plan

1. Add `DOCUMENT_TARGET`, `HEREDOC_TEXT_HEADER` and `textWithoutInertForcePushMentions` after `splitSelfProtectShellSegments`, and `isInertGitPushText` next to them.
2. In `matchGate`, before the generic pattern branch, return unmatched when `isInertGitPushText` is true. In the blocking-floor matcher, return null the same way.
3. Add `sentinelToolInput(toolName, toolInput)` and use it in both `evaluateWorkflowSentinel` calls.
4. In `canonicalRetryInput`, when the original mentions `git push`, canonicalize the cleaned text.
5. Export the cleaner. Tests as listed under Files. Verify with `node --test tests/force-push-inert-text.test.js tests/field-report-regression.test.js tests/gates-engine.test.js tests/workflow-sentinel.test.js`. Baseline on main: `satisfyGate returns record` and `satisfyGate handles empty` fail in `tests/*gate*.test.js` before this change; `run allows writes into private resume secrets vault` can fail when test files run in parallel (shared home directory) and passes alone.

## Accepted trade-offs

Inert here means inert under an unmodified shell, not provably inert. The environment guard reads only the gate process environment, not the shell that later runs the command. It does NOT see: functions or aliases a shell snapshot replays from `~/.bashrc` or `~/.zshrc`, absolute but writable `PATH` entries (`/tmp/x`, a repository `node_modules/.bin`), or zsh startup files beyond `ZDOTDIR`. A two-step bypass exists for an actor who may write such a function or binary first (the first command carries no push text, the second is a document heredoc whose body the shell then runs), and the cleaner is what stops that second command from blocking on its text. Accepted because that actor is already outside what a command-text gate can contain (the same actor can shadow `git` itself), the allowlist is limited to `.md`, and the alternative (no relief) keeps the false positive the field report reported. When the guard declines the original false positive returns; it fails closed. Not a goal: telling the user why, which is a follow-up. Source of the finding: Codex review thread on PR 6274 (https://github.com/IgorGanapolsky/ThumbGate/pull/6274).

Quoted text in `echo`, `printf`, commit messages and `gh` bodies that mentions a force push stays blocked. That keeps a hard block sound: every cleaner tried for it was bypassed, including through bash features that evaluate quoted text later (`printf -v`, `${x@P}`, `$[x]`) and through differences between JavaScript and bash in how quotes pair. Pre-existing and out of scope: `git -C x "push" --force` (a quoted `push`) already evades the raw gate regex without this change.

<!-- design-review
verdict: GO
doc_sha256: af3f953de09eef4650c027c8a3857778a373a1a89df725bf7eb654f2bdc4df9d
author_run: session_01XTbxEWPGkZqm9wwv53r8m4
stamped_at: 2026-12-14T18:39:39Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-inert-push-text/comprehension.md
report_sha256 comprehension: ef73a5f92f35f386cd7a6cfb7b1c58190b3b014e35e42b9127709ce0cf2fde46
review adversarial: docs/designs/reviews/2026-12-14-inert-push-text/adversarial.md
report_sha256 adversarial: e218fd0705868a33f7a4a724630d3a66533d9056149efa8bd7634c328ccd2780
review readiness: docs/designs/reviews/2026-12-14-inert-push-text/readiness.md
report_sha256 readiness: 58bf75abd201da5d601e8032d86af5bec391a2211d3ee058a65764b3503d3526
-->
