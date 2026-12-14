# Words that mention a force push are not a force push

Status: revision 2 (round 1: comprehension GO with 5 Majors, adversarial NO-GO with 3 bypass Blockers; both resolved here by replacing the quote cleaner with an allow-list, see Plan and Accepted trade-offs). Review process: `.claude/skills/design-review/SKILL.md`. Reports: `docs/designs/reviews/2026-12-14-inert-push-text/`.

Terms. "Person" is the human using the agent. "Gate" is an entry in `config/gates/*.json` with an `id`, a regex `pattern` and an `action`. "Push gate" is any built-in gate whose pattern starts with `git\s+push`: `force-push`, `deploy-force-push-main`, `push-without-thread-check`. "Inert push text" is the words `git push --force` (or `-f`) appearing only as data in a command that provably cannot run them (defined exactly under Plan).

Pipeline, for readers new to the engine (`scripts/gates-engine.js`): `matchGate` tests each gate's regex against the command; `evaluateBlockingFloor` is the fast pass that denies the catastrophic hard-block gates (force-push is one; `push-without-thread-check` and `workflow-sentinel` are warn-by-default posture gates unless strict mode is on); `workflow-sentinel` (`scripts/workflow-sentinel.js`) scores the command text for predicted failure; `canonicalRetryInput` is a second pass that re-matches a canonical spelling of the command (so `/usr/bin/git push` and `"git" push` are caught) by flattening it onto one line with `; `. A gate with no `source`, or `source` of `harness`, is one shipped in `config/gates/*.json`; learned and user gates carry another `source` and are not touched. The field report is the Claude Enterprise grading file `thumbgate-grades-2026-12-14.md` in project files.

## Problem

A Claude Enterprise field report (14 Dec 2026, ThumbGate 1.101.1) scored usefulness 35/100. Its first concrete finding: the force-push gate blocked a command that only wrote a markdown file. It is a false positive on a hard block, the worst kind, because the person cannot override it and the agent loses the whole command.

Reproduced on 14 Dec 2026 with the real engine: each of these was denied by `force-push`, `deploy-force-push-main`, `push-without-thread-check` or `workflow-sentinel`, though none runs a push:

1. `cat > notes.md <<EOF` with a body line containing `git push --force`.
2. `echo "never run git push --force" > rules.md`.
3. `printf 'avoid git push -f' >> docs/x.md`.
4. `git commit -m "docs: explain why git push --force is blocked"`.

There are three causes. (a) The push gates are plain regexes over the raw command, with no notion of what is data. (b) `workflow-sentinel` classifies the same raw text. (c) `evaluateBlockingFloor` and the full run both do a second "canonical retry" pass (`canonicalRetryInput`) whose command is the original flattened onto one line with `; `, which puts a heredoc body back in command position.

## Goals and non-goals

Goals: the four commands above are allowed by the push gates and the sentinel; every real force push, in any position or wrapper, still denies; no change to the hard-block list or the posture rules.

Non-goals: the other findings in the report (duplicate MCP registration, lesson relevance, rule creation) are separate changes. No new gate, no new setting, no change to non-push gates (the same fix could later cover `rm -rf` mentions, but that widens the risk and is not done here).

## Plan

One predicate, `isInertGitPushText(gate, toolName, toolInput)` in `scripts/gates-engine.js`. It applies only to a built-in Bash gate whose pattern starts with `git\s+push`. It computes `textWithoutInertForcePushMentions(command)` and returns true when the gate's own regex no longer matches that text. Any error returns false (old matching).

The cleaner is an allow-list (revision 2; revision 1 cleaned any quote of a text command and the adversarial review found it hid a push behind `echo "..." | sh`, behind escaped quotes, and behind a heredoc into a shell). It returns the command unchanged unless it blanked something. It cleans only when ALL of these hold:

1. After removing document heredocs, the whole command has no pipe, backtick, `$(`, `<(`, `>(` or backslash outside quote contents. Otherwise unchanged.
2. A heredoc body is dropped only when its header line is exactly `cat` or `tee` writing to a document path (`.md .txt .log .json .jsonl .csv .yml .yaml .html .rst`) with a closing delimiter present. `bash <<EOF`, `source /dev/stdin <<EOF`, `cat <<EOF | bash` and `cat > r.sh <<EOF` keep their bodies.
3. Quotes are blanked only in a segment whose command word is `echo` or `printf`, `gh pr|issue|release ...`, or `git commit|tag|notes`. Segments come from the existing quote-aware splitter. A segment with an unbalanced quote, a backslash or `$'` outside quotes, or `$`/backtick inside double quotes is not blanked and the whole command comes back unchanged. `git grep`, `git log`, `gh alias`, `gh extension` and every other command are never blanked.
4. Every `>` or `>>` redirect target in a blanked segment is a document path, so text is never written into a script.

Calls: the pattern path in `matchGate`, the blocking-floor matcher, `sentinelToolInput` (hands the sentinel the cleaned command only for commands mentioning `git push`; unchanged commands pass through untouched) and `canonicalRetryInput` (canonicalizes the cleaned text, so the flattened retry has no heredoc body). Segment joins use `\n`.

## Alternatives

1. Anchor the gate regexes to command position (`(?:^|[;&|])\s*git\s+push`). Rejected: heredoc body lines start at line start, so the first case still matches, and the flattened retry makes it worse; also changes every gate's text and the learned-rule mutation code.
2. Add a per-gate `ignoreInQuotes` field in config. Rejected: more surface, and learned or user gates would need it too.
3. Warn instead of block for push gates. Rejected: force-push is a catastrophic hard block (CLAUDE.md "only catastrophic commands block by default").
4. Teach the hook to parse the command with a real shell parser. Rejected for now: a large dependency and a bigger change; the existing quote-aware splitter is enough for the four reproduced shapes.

## Risks

A bypass would be a real force push written so that the cleaner hides it. The allow-list above refuses every shape the adversarial review found: pipes into an interpreter, escaped quotes, command and process substitution, heredocs into an interpreter or into a script file, and writing a script then running it. Tests in `tests/force-push-inert-text.test.js` name each one. `echo ok; <push>` and `echo ok && <push>` and `git commit -m x && <push>` still deny because the real push segment is not text-only and is kept. Known limit, accepted: a push stored in a document and later executed by another command (`sh notes.md`) is not caught here, as it was not before this change for any content-free command.

## Files

- `scripts/gates-engine.js` (edit: the predicate, the cleaner, the sentinel wrapper, `canonicalRetryInput`, the two call sites, export of the cleaner for tests)
- `tests/force-push-inert-text.test.js` (new: allowed text cases, still-blocked real pushes, expanding quotes kept)
- `tests/fixtures/field-reports/sessions.json` (edit: new session `2026-12-14-force-push-false-positive` replayed through the real hook)
- `docs/designs/2026-12-14-inert-push-text.md` and `docs/designs/reviews/2026-12-14-inert-push-text/` (this design and its reviews)
- `.changeset/inert-push-text.md` (new: patch note)

## Detailed Implementation Plan

1. Add the allow-list constants, `blankInertQuotedText`, `segmentIsTextOnly`, `redirectsOnlyToDocuments`, `textWithoutInertForcePushMentions` after `splitSelfProtectShellSegments`, and `isInertGitPushText` next to them.
2. In `matchGate`, before the generic pattern branch, return unmatched when `isInertGitPushText` is true. In the blocking-floor matcher (the `else` branch that calls `patternMatchesCommand`), return null the same way.
3. Add `sentinelToolInput(toolName, toolInput)` and use it in both `evaluateWorkflowSentinel` calls.
4. In `canonicalRetryInput`, when the original mentions `git push`, canonicalize the cleaned text instead of the original.
5. Export `textWithoutInertForcePushMentions`.
6. Tests as listed under Files. Verify: `node --test tests/force-push-inert-text.test.js tests/field-report-regression.test.js tests/gates-engine.test.js tests/workflow-sentinel.test.js`. Baseline: `satisfyGate returns record` and `satisfyGate handles empty` fail on main before this change, and `run allows writes into private resume secrets vault` can fail when test files run in parallel (shared home directory), so it is judged alone.

## Accepted trade-offs

The cleaner is an allow-list over an existing quote-aware splitter, not a shell parser, so it declines (keeps the old match) on anything unusual rather than guessing; the cost is that an unusual harmless command is still blocked. The simplest alternative the review raised, allowing only a command that is exactly one echo/printf or heredoc-to-cat, is what the allow-list is, plus `;`/`&&` chains with a text-only part and git/gh text commands. Baseline test failures `satisfyGate returns record` and `satisfyGate handles empty` exist on main before this change and are not touched here. Quote-heavy commands that were falsely blocked before and use a backslash (`printf "a\n"` in double quotes) stay blocked; single-quoted `printf 'a\n'` is fine.
