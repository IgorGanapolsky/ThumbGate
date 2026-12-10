# Passive learning and foresight: learn from every session, warn before the repeat

Status: draft for Elephant-Goldfish review. Author: Claude (Elephant). Direction from Igor, 10 Dec 2026: ThumbGate must not depend on a person pressing a thumb. It should learn from what happens in every agent session, predict risky actions, suggest the next step, and improve itself. Thumbs stay as one signal among many.

## Problem

Today a lesson is born almost only when a person gives a thumbs-down (or when `scripts/session-analyzer.js` finds repeated "confusion" words in one transcript). Most mistakes never get a thumb: a test run fails three sessions in a row, a person rejects a tool call, a commit is reverted, a gate is overridden. These outcomes are already on disk (Claude Code transcripts under the home folder's `.claude/projects/`, and `audit-trail.jsonl` in the feedback folder), but nothing reads them as lessons, and nothing tells the next session "this has gone wrong before".

Two consequences. First, repeat mistakes (`lesson-effect.js` measures them per 100 lesson injections) are only fought for mistakes someone thumbed. Second, the product's value depends on a human chore, which is a weak reason to pay for Pro or Team.

Constraints from the CEO and the repo: no LLM call in the gate's hot path and no change to the gate's p95 latency budget (`config/gates/**`, `scripts/gates-engine.js` are not touched); new learned behaviour ships warn-only (Law 12); claims must be measured (`self-improve-loop` memory: Silmaril and FTC/SEC risk); transcripts of other projects on a shared machine must not be read.

## Goals and non-goals

Goals:
1. Capture mistakes from session outcomes with no thumb: failed commands, tool calls a person rejected, reverts, corrections in the person's own words, gate overrides.
2. Turn a mistake seen in two or more separate sessions into a lesson automatically.
3. At session start, show at most three short "foresight" lines: what has gone wrong repeatedly here, with a suggested first step.
4. Measure it: a walk-forward backtest that says how many repeat mistakes were flagged before they recurred, compared with thumbs alone.

Non-goals: auto-created or auto-tightened gates (gates stay with `thumbgate improve`); any LLM call; touching the PreToolUse path; reading transcripts outside the current project; cross-machine sync of signals; claiming fewer mistakes (the backtest shows anticipation; the existing shown-versus-held lesson holdout measures behaviour).

## Plan

A new module `scripts/passive-learn.js`, a new backtest `scripts/passive-learn-eval.js`, and a `thumbgate foresight` command wired into `thumbgate session-start`. All of it runs outside the gate: the scan runs detached from session start, and the briefing is read from a small cache file.

### 1. Signals (deterministic, no model)

`scanTranscript(file)` parses a Claude Code JSONL transcript (reusing `parseSessionJSONL`) and emits events `{ kind, fingerprint, sessionId, at, summary }`:

| kind | Trigger | Fingerprint |
| --- | --- | --- |
| `tool-failure` | A Bash `tool_result` with `is_error`, or text matching a fixed list (`N failed`, `FAIL`, `npm ERR!`, `Traceback`, `command not found`, `exit code` 1-255) | `fail:<command class>:<error class>`. Command class is the first two words after env assignments and `cd x &&`; error class is `test`, `build`, `missing`, `permission`, `other` |
| `rejected` | A `tool_result` saying the person declined or interrupted the call | `rejected:<tool name>:<command class or file folder>` |
| `revert` | A Bash `git revert`, `git reset --hard`, `git checkout -- <path>` or `git restore` after an Edit or Write in the same session | `revert:<first two path segments of the last edited file>` |
| `correction` | A person's message under 400 characters that starts with a correction cue (`no`, `stop`, `don't`, `wrong`, `undo`, `revert`, `I said`, `again`) | `correct:<three most salient words, sorted>` |
| `override` | `audit-trail.jsonl` row with `decision: override` | `override:<gateId>` |
| `thumb` | Existing negative rows of `feedback-log.jsonl` | `thumb:<first specific tag>` (or top words) |

`summary` is at most 120 characters and passes through `redactSecrets` before it is stored. Raw transcript text is never copied.

Scope and privacy: only transcripts of the current project are scanned (the folder name Claude Code derives from the working directory). A per-file cursor (size and mtime) in `passive-scan-state.json` makes a rescan read only new bytes. A scan stops after 2 s of work or 50 files and resumes next time.

Storage, all in the feedback folder: `passive-signals.jsonl` (append-only, one row per `(sessionId, fingerprint, kind)`), `passive-scan-state.json`, `passive-foresight.json` (the briefing cache), `passive-lessons-ledger.json` (fingerprints already promoted).

### 2. Prediction

`buildForesight(events, { now })` groups events by fingerprint. A fingerprint qualifies when it appears in at least 2 distinct sessions in the last 30 days. Score is the sum over those sessions of `0.5^(age in days / 14)`. The top 3 by score become the briefing. Each entry carries `sessions` (how many) of `window` (sessions scanned in the last 30 days), the last-seen date, and a suggested first step from a fixed template per kind, for example `tool-failure` / `test`: "run only the failing test file first and read its first error before editing"; `revert`: "state your plan for <folder> before editing; the last N edits there were reverted"; `override`: "gate <id> was overridden N times; check whether the rule or the action is wrong". Suggestions never run anything.

### 3. Lessons

A qualifying fingerprint with no ledger entry becomes a lesson through the existing `createLesson` (`scripts/lesson-inference.js`): `signal: negative`, confidence 60, tags `passive`, `auto-learned`, the kind, source `passive-learn`. At most 3 new lessons per scan. Lessons then reach agents through the existing retrieval and injection path (including its holdout arm in `lesson-effect.js`). No gate is created.

### 4. Session start

`thumbgate session-start` (`bin/cli.js` `sessionStart()`): (a) read `passive-foresight.json` synchronously and add up to 3 lines to the existing reminder block; (b) if the last scan is older than 1 hour, start `thumbgate foresight --scan` detached (same pattern as `selfImprove.startCycleInBackground`). Both are wrapped in try/catch and skipped when `THUMBGATE_FORESIGHT=0`. The lines are marked as predictions from past sessions.

### 5. Backtest

`passive-learn-eval.js` takes ordered sessions of events and replays them walk-forward: for session i, build the briefing from sessions before i, then count repeat events (a fingerprint in session i that also occurred earlier) that the briefing had flagged. Reports `coverage` (flagged repeats / repeats), `precision` (briefed fingerprints that recur in session i / briefed), and the same two numbers for a thumbs-only briefing. `thumbgate foresight --eval` runs it on the project's real transcripts; a fixture-based test pins the method. Claim language is limited to what this measures: "flagged before it recurred", not "prevented".

### 6. Command

`thumbgate foresight [--scan] [--eval] [--json]`: no flag prints the current briefing; `--scan` runs a scan and promotion now.

## Alternatives

- **LLM judge on every session.** Rejected: cost, nondeterminism, and the CEO's rule against a model near the gate. Deterministic fingerprints are testable and free. A model can later re-word a lesson off the hot path.
- **Extend `session-analyzer.js`.** It already makes lessons from confusion words, but it is a manual CLI per transcript with no cross-session memory. The new module reuses its parser and leaves its CLI alone.
- **Auto-create warn gates from signals.** Rejected for this slice: gate logic needs its own design and precision proof (`gate-precision-proof`); lessons are the safe first step.
- **Hook-time capture (PostToolUse).** Rejected: adds work near the hot path and is host-specific; transcripts cover Claude Code today, and `audit-trail.jsonl` covers gate events for every host.
- **Scan all projects.** Rejected: privacy on a shared machine.

## Files

- `scripts/passive-learn.js` (new): scan, fingerprints, prediction, lesson promotion, briefing lines, command entry.
- `scripts/passive-learn-eval.js` (new): walk-forward backtest.
- `bin/cli.js` (edit): `foresight` command, help text, and the session-start briefing and detached scan.
- `tests/passive-learn.test.js` (new): signal extraction, qualify rule, scope, redaction, promotion cap, session-start lines, backtest fixture.
- `package.json` (edit): `test:passive-learn` script added to the test chain.
- `config/product-facts.json`, `public/index.html`, `public/pricing.html` or the pricing source the facts file feeds (edit, copy only, after the slice ships): the claim "learns from your sessions without thumbs" with the measured backtest numbers.

None of `scripts/gates-engine.js`, `scripts/gate-*.js`, `hooks/**` or `config/gates/**` is edited.

## Detailed Implementation Plan

1. `passive-learn.js` exports `scanTranscript(file, { projectDir })`, `scanProject({ cwd, feedbackDir, budgetMs })`, `buildForesight(events, { now })`, `promoteLessons(foresight, { feedbackDir })`, `foresightLines(feedbackDir)`, `main(argv)`. Paths come from `getFeedbackPaths()` as `self-improve.js` does; the transcript root comes from `THUMBGATE_CLAUDE_PROJECTS_DIR` or the home folder's `.claude/projects`, and the project folder name is the working directory with `/` and `.` turned into `-`.
2. Tool results and tool calls are matched by `tool_use_id` so a failure is attributed to its command. Rejections are recognised by the fixed phrases Claude Code writes ("doesn't want to proceed", "Request interrupted by user for tool use"). Test fixtures use those shapes.
3. Idempotence: a signal row key is `sessionId|kind|fingerprint`; a rescan never doubles counts. The cursor resets when a file shrinks.
4. Failure handling: unreadable or malformed lines are skipped; any exception in a scan leaves the previous cache untouched; the command exits 0 on session start paths.
5. Session start reads at most one small JSON file; measured by a test that fails if the briefing path reads a transcript.
6. `passive-learn-eval.js` exports `evaluate(sessions, { topN: 3, minSessions: 2 })`; the command builds sessions by grouping stored signals by session in time order, and refuses to report numbers with fewer than 5 sessions ("not enough history").
7. Tests are written first for each table row, the 2-session qualify rule, the 30-day window and decay order, the per-scan lesson cap, the 120-character redacted summary, project scoping, the kill switch, and a backtest fixture where thumbs alone flag fewer repeats than all signals.
8. Rollout: ships on by default for the briefing and lessons because both are advisory text; `THUMBGATE_FORESIGHT=0` turns it off. Rollback is removing the two session-start blocks.

## Accepted trade-offs

- Fingerprints are coarse (command class, folder, three words). A wrong merge shows an unhelpful line, never blocks anything. The 2-session rule and the 3-line cap bound the noise; the backtest reports precision so the number is public.
- Claude Code transcripts only for now; other hosts contribute through the audit trail and thumbs.
- The backtest measures anticipation, not behaviour change.
