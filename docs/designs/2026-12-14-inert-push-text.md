# Words that mention a force push are not a force push

Status: revision 1. Review process: `.claude/skills/design-review/SKILL.md`. Reports: `docs/designs/reviews/2026-12-14-inert-push-text/`.

Terms. "Person" is the human using the agent. "Gate" is an entry in `config/gates/*.json` with an `id`, a regex `pattern` and an `action`. "Push gate" is any built-in gate whose pattern starts with `git\s+push`: `force-push`, `deploy-force-push-main`, `push-without-thread-check`. "Inert push text" is the words `git push --force` (or `-f`) appearing only as data: in the body of a heredoc that feeds a non-interpreter such as `cat`, or inside the quotes of `echo`, `printf`, `gh` or `git commit`/`tag`/`notes`/`log`/`grep`, and not inside `$(...)` or backticks.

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

One predicate, `isInertGitPushText(gate, toolName, toolInput)` in `scripts/gates-engine.js`. It applies only to a built-in Bash gate (no `source`, or `source` of `harness`) whose pattern starts with `git\s+push`. It computes `textWithoutInertForcePushMentions(command)` and returns true when the gate's own regex no longer matches that text.

`textWithoutInertForcePushMentions` does two things, reusing existing helpers: it drops the bodies of heredocs that do not feed an interpreter (`stripNonInterpreterHeredocBodies`), then splits into shell segments (`splitSelfProtectShellSegments`) and, in a segment whose command word is `echo`, `printf` or `gh`, or `git` with subcommand `commit`, `tag`, `notes`, `log` or `grep`, replaces the contents of quotes with spaces. Double-quoted text that contains `$(` or a backtick is kept as is, because it can still run. Segments of any other command are untouched, so `bash -c "git push -f"`, `xargs`, `eval` and a bare `git push -f` all still match.

The predicate is called at three places: the pattern gate path in `matchGate`, the blocking-floor matcher, and a new `sentinelToolInput` wrapper around the two `evaluateWorkflowSentinel` calls (it hands the sentinel the cleaned command only when the command mentions `git push`). `canonicalRetryInput` cleans the command before canonicalizing it, so the flattened retry no longer contains the heredoc body.

Fail-safe direction: any error in cleaning returns "not inert", so the old matching applies.

## Alternatives

1. Anchor the gate regexes to command position (`(?:^|[;&|])\s*git\s+push`). Rejected: heredoc body lines start at line start, so the first case still matches, and the flattened retry makes it worse; also changes every gate's text and the learned-rule mutation code.
2. Add a per-gate `ignoreInQuotes` field in config. Rejected: more surface, and learned or user gates would need it too.
3. Warn instead of block for push gates. Rejected: force-push is a catastrophic hard block (CLAUDE.md "only catastrophic commands block by default").
4. Teach the hook to parse the command with a real shell parser. Rejected for now: a large dependency and a bigger change; the existing quote-aware splitter is enough for the four reproduced shapes.

## Risks

A bypass would be a real force push written so that the cleaner hides it. The cleaner only blanks quotes in text-only commands, only for `echo`, `printf`, `gh`, and five read or annotate git subcommands, and never where the quote can expand. `echo "x" ; git push -f` and `echo ok && git push -f` stay denied because each segment is judged alone. Tests cover these. `gh api -X POST ... -f field=value` carries no `git push`, so the gate is unaffected either way.

## Files

- `scripts/gates-engine.js` (edit: the predicate, the cleaner, the sentinel wrapper, `canonicalRetryInput`, the two call sites, export of the cleaner for tests)
- `tests/force-push-inert-text.test.js` (new: allowed text cases, still-blocked real pushes, expanding quotes kept)
- `tests/fixtures/field-reports/sessions.json` (edit: new session `2026-12-14-force-push-false-positive` replayed through the real hook)
- `docs/designs/2026-12-14-inert-push-text.md` and `docs/designs/reviews/2026-12-14-inert-push-text/` (this design and its reviews)
- `.changeset/inert-push-text.md` (new: patch note)

## Detailed Implementation Plan

1. Add `TEXT_ONLY_COMMAND_WORDS`, `TEXT_ONLY_GIT_SUBCOMMANDS`, `blankInertQuotedText`, `textWithoutInertForcePushMentions` after `splitSelfProtectShellSegments`, and `isInertGitPushText` next to them.
2. In `matchGate`, before the generic pattern branch, return unmatched when `isInertGitPushText` is true. In the blocking-floor matcher (the `else` branch that calls `patternMatchesCommand`), return null the same way.
3. Add `sentinelToolInput(toolName, toolInput)` and use it in both `evaluateWorkflowSentinel` calls.
4. In `canonicalRetryInput`, when the original mentions `git push`, canonicalize the cleaned text instead of the original.
5. Export `textWithoutInertForcePushMentions`.
6. Tests as listed under Files. Verify: `node --test tests/force-push-inert-text.test.js tests/field-report-regression.test.js tests/gates-engine.test.js tests/workflow-sentinel.test.js`. Baseline: `satisfyGate returns record` and `satisfyGate handles empty` fail on main before this change, and `run allows writes into private resume secrets vault` can fail when test files run in parallel (shared home directory), so it is judged alone.

## Accepted trade-offs

The cleaner is a heuristic over an existing quote-aware splitter, not a shell parser. A quoted push inside a text-only command is therefore treated as data, which is correct shell semantics; a command that executes quoted text through another program is not in the text-only list and stays matched.
