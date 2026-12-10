# Passive learning and foresight: learn from every session, warn before the repeat

Status: revision 2, after round 1 of the Elephant-Goldfish review (`.claude/skills/design-review/SKILL.md`: an author, the "Elephant", and fresh reviewers, the "Goldfish"). Round 1: comprehension GO with 6 Majors; adversarial NO-GO with 2 Blockers (backtest design, injection and privacy channel) and 7 Majors. All are resolved below. Author: Claude (Elephant).

Direction from the owner and CEO (Igor Ganapolsky), 10 Dec 2026: ThumbGate must not depend on a person pressing a thumb. It should learn from what happens in every agent session, predict risky actions, suggest a next step, improve itself, and ship ready-made rule presets mapped to industry security standards that stay current through continuous research. Thumbs stay as one signal among many.

Terms used here. "Person" is the human using the agent. "Feedback folder" is ThumbGate's data directory returned by `getFeedbackPaths().FEEDBACK_DIR` in `scripts/feedback-loop.js` (default under `~/.thumbgate`). "Law 12" is the repo rule that new learned behaviour ships warn-only or opt-in first (`.claude/skills/safety-boundaries/SKILL.md` and `docs/ops/`). "Hot path" is the PreToolUse gate check (`scripts/gates-engine.js`, `scripts/hook-pre-tool-use.js`).

## Problem

Today a lesson is born almost only when a person gives a thumbs-down, or when `scripts/session-analyzer.js` finds repeated "confusion" words inside one transcript. Most mistakes never get a thumb: a command fails in three sessions, a person rejects a tool call, an edit is reverted, a gate is overridden. These outcomes are already on disk (Claude Code transcripts under the home folder's `.claude/projects/`, and `audit-trail.jsonl` in the feedback folder), but nothing reads them as lessons and nothing tells the next session "this has gone wrong before".

Consequences: repeat mistakes (measured per 100 lesson injections by `scripts/lesson-effect.js`) are only fought for mistakes someone thumbed, and the product's value depends on a human chore, a weak reason to pay for Pro or Team.

Constraints: no model call near the hot path and no change to the gate's p95 latency budget (no gate, hook or `config/gates/**` file is edited); new learned behaviour is advisory only (Law 12); claims must be measured (FTC and SEC have fined unmeasured AI claims; see the `self-improve-loop` project note); transcripts of other projects on a shared machine are never read; text that an attacker can influence never becomes an instruction that is injected into later sessions.

## Goals and non-goals

Pillar 1, passive learning and foresight (this change):
1. Capture mistakes from session outcomes with no thumb.
2. Turn a mistake seen in 2 or more separate sessions into an advisory lesson automatically.
3. At session start, show at most 3 short foresight lines with a suggested first step.
4. Measure it with a backtest that is fair to simple baselines.

Pillar 2, standards presets and continuous research (designed here, built in a later change that gets its own review because it edits gate configuration): see "Pillar 2".

Non-goals now: auto-created or auto-tightened gates (those stay with `thumbgate improve`); any model call; touching the PreToolUse path; transcripts of other projects; cross-machine sync of signals; any claim of fewer mistakes (see "Backtest" and "Claims").

## Plan

New module `scripts/passive-learn.js`, new backtest `scripts/passive-learn-eval.js`, a `thumbgate foresight` command, and a session-start hook-in. The scan runs detached; the briefing reads one small cache file.

### 1. What is stored: classes and counts, never free text

No transcript text, tool output, file content or summary is stored or injected. A signal row is `{ kind, fingerprint, sessionId, at }` and nothing else. A fingerprint is built only from these bounded parts: kind, a command class, an error class, a folder or tool name, and (for corrections) up to 3 lowercase words. Each part is validated against `^[a-z0-9._-]{1,24}$` and dropped (the signal is skipped) if it does not match. The words in a correction fingerprint come only from messages the person typed (a transcript `user` event whose content is a string, never a `tool_result`), so a web page or command output cannot reach them. Lesson text and briefing lines are fixed templates filled with those parts and counts. A test feeds a hostile `tool_result` (instruction-shaped text, secrets, newlines) and asserts it never appears in signals, lessons or the briefing.

### 2. Signals (deterministic, no model)

| kind | Trigger | Fingerprint |
| --- | --- | --- |
| `tool-failure` | Bash `tool_result` with `is_error: true`, or a structured non-zero exit; never matched from prose text of a successful result | `fail:<command class>:<error class>`; error class is `test`, `build`, `missing`, `permission`, `other` from the first line of output matched against fixed patterns |
| `rejected` | A `tool_result` whose text equals one of the fixed phrases Claude Code writes when a person declines or interrupts a call (`REJECTION_PHRASES`, a constant covered by a test) | `rejected:<tool name>:<command class or top folder>` |
| `revert` | Bash `git revert`, `git reset --hard`, or `git checkout -- <path>` (not `git restore --staged`, not `git checkout -b`) within 20 tool calls after an Edit or Write in the same session | `revert:<first two path segments of the last edited file>` |
| `correction` | A person-typed message under 400 characters that starts with a cue: `stop`, `don't`, `do not`, `wrong`, `undo`, `revert`, `i said`, `i told you`, `that's not` (the bare words `no` and `again` are excluded: too common) | `correct:<w1>.<w2>.<w3>`: the first 3 distinct words of 4+ letters not in `TEXT_STOP` (`scripts/lesson-effect.js`), sorted. Two corrections count as the same mistake when they share 2 or more words |
| `override` | An `audit-trail.jsonl` row with `override.gateId` and `override.source` in the person-made set (reuses the rule of `humanOverridesByGate` in `scripts/self-improve.js`; agent `satisfy_gate` and routine `thumbgate unblock` by the agent never count) | `override:<gateId>` |
| `thumb` | Existing negative rows of `feedback-log.jsonl` | `thumb:<first specific tag>` using `specificTags` of `scripts/lesson-effect.js`; a row with no specific tag is skipped |

Command class is the first word, plus the second word when the first is one of `git npm pnpm yarn gh docker cargo go make node npx pip python pytest`; leading `VAR=value` words and `cd x &&` prefixes are skipped. Tool results are matched to their command through `tool_use_id`.

Red tests are normal in test-first work, so error class `test` is recorded and reported but never enters the briefing or a lesson.

### 3. Scope, reading and safety of the scan

- Project scope. The Claude Code project folder name is the working directory with every non-alphanumeric character turned into `-`. The scan reads only that folder and keeps a file only if the `cwd` field of its first events lies inside the repository root (this also covers worktrees, and guards against a wrong folder name). `audit-trail.jsonl` and `feedback-log.jsonl` rows are kept only when their recorded project matches (`eventProject` in `scripts/audit-trail.js`). Rows with no session id are skipped, not bucketed.
- Incremental reader. `parseSessionJSONL` reads a whole file, so it is not reused for scanning. A new reader keeps a byte offset per file in `passive-scan-state.json`, reads at most 8 MB per file per scan with `fs.read`, stops at the last complete line, and resets the offset if the file shrinks. The scan stops between chunks when 2 s are used or 50 files are done and continues next time. A file modified in the last 2 minutes is skipped (a live session must not count toward its own "2 sessions").
- Concurrency. A scan takes `passive-learn.lock` (create-exclusive, ignored when older than 10 minutes). State and cache files are written to a temporary file and renamed. Lesson promotion checks the ledger inside the lock, so two sessions cannot both promote.
- Retention. Signals older than 90 days are dropped on each scan. The files live in the feedback folder under names the export and sync code does not list (`hosted-feedback-sync`, `cloud-rules-export`, `lesson-wiki` read explicit files; a test asserts none of them names a `passive-*` file).
- Reset. `thumbgate foresight --reset` deletes the signal, state, cache and ledger files and removes lessons tagged `passive`.

### 4. Prediction

A fingerprint qualifies when it occurs in at least 2 distinct sessions within the last 30 days (a session is a transcript's `sessionId`; resumed sessions that share an id count once). Score is the sum over those sessions of `0.5^(age in days / 14)`; the 14-day half-life and 30-day window are starting values, stated in the backtest report, not claims. The top 3 become the briefing. Each line shows the count of sessions in which it occurred out of the number of project sessions scanned in the window, and a fixed-template suggestion, for example:

`ThumbGate foresight (from past sessions, not a rule): git push failed in 3 of 9 recent sessions (error class: permission). Suggested first step: check the remote and credentials before retrying.`

Suggestions are advice text from a per-kind table in the module; nothing is executed. The `override` template is "gate <id> was overridden by a person N times; review whether the rule is too strict".

### 5. Lessons

A qualifying fingerprint (error class not `test`) with no ledger entry becomes a lesson through `createLesson` (`scripts/lesson-inference.js`): `signal: negative`, confidence 60, fixed-template text, tags `passive`, `auto-learned` and the kind, `metadata: { source: 'passive-learn', reviewOrigin: 'automated', cohort: 'passive' }`. `createLesson` gains an option `updateRecent: false` so an automatic lesson never replaces the lesson the status bar shows (default unchanged). At most 3 new lessons per scan and 10 active passive lessons; the oldest unused one is retired when the cap is hit, and a lesson whose fingerprint has not recurred for 30 days is retired by the next scan. Because `reviewOrigin` is not `human`, `auto-promote-gates` (counts only human entries) and `thumbgate improve` ignore these lessons; a test asserts that. No gate is created. The existing repeat-miss metric counts only a person's later thumbs-downs, so automatic lessons cannot raise its numerator; they do enter its injection denominator, so the report splits the cohort by the `passive` tag. A test checks that a promoted lesson is returned by the same retrieval call the injection hook uses.

### 6. Session start

In `sessionStart()` of `bin/cli.js`: (a) read `passive-foresight.json` (one small file, no transcript) and add up to 3 lines to the reminder block; (b) if the last scan finished more than 1 hour ago (`finishedAt` in `passive-scan-state.json`; absent means never, which starts the first scan and shows no lines), start `thumbgate foresight --scan` detached, like `selfImprove.startCycleInBackground`. Both in try/catch; `THUMBGATE_FORESIGHT=0` turns both off. A test fails if the briefing path opens a transcript, and another asserts the cache read stays under 20 ms on a 100-entry cache.

### 7. Backtest (what it can and cannot show)

`passive-learn-eval.js` replays the project's sessions in time order and reports, per arm, `flagged` (repeat events the briefing named before they recurred) and `repeats`, with counts and 95% Wilson intervals:
- One shared definition of a repeat: a fingerprint in session i that also occurred in an earlier session. All arms are scored against the same repeat set.
- Arms: (a) all signals with the full qualify rule, (b) thumbs only, (c) a frequency-only baseline (the 3 most frequent fingerprints in the prior 30 days, no recency or kind logic), (d) all signals without the `tool-failure` kind.
- Held-out split: the half-life, window and qualify count are chosen on the first half of sessions and scored on the second half only. Precision is reported as `briefed fingerprints that recurred in the next 3 sessions / briefed`.
- No numbers are reported below 8 sessions or 10 repeats ("not enough history").
- Limits stated in the report: transcripts were recorded while earlier briefings or lessons may already have changed behaviour; a flagged repeat is not a prevented repeat. The fixture test pins the arithmetic and the split on invented data; it does not assert which arm wins.

### 8. Claims

Public copy may say what ships ("reads your own session outcomes, no thumb needed; shows up to 3 foresight lines at session start; advisory, off with `THUMBGATE_FORESIGHT=0`"). Backtest numbers appear on the site only with the sample size, interval and the sentence "flagged before it recurred, one project, not a controlled test", and only after the real-transcript run clears the minimums above. "Fewer mistakes" is claimed only after the shown-versus-held lesson holdout (`lesson-effect.js`) has data for the passive cohort.

### 9. Command

`thumbgate foresight [--scan] [--eval] [--reset] [--json]`: no flag prints the current briefing and per-kind signal counts (a kind at zero, such as `rejected` after a Claude Code wording change, is visible); `--scan` scans and promotes now.

## Pillar 2: standards presets and continuous research (design only)

Idea: ship ready-made presets of warn-only rules mapped to well-known security frameworks, and keep them current with research on new agent failure modes and CVEs.

- Crosswalk file `config/standards/<framework>.json`: for each control id (for example OWASP Top 10 for LLM Applications, OWASP agentic guidance, NIST AI RMF, CIS Controls, SOC 2 trust criteria) a status of `covered`, `partial` or `not-covered`, the ids of existing gates that back it, and for `covered` or `partial` a pointer to a test that proves a gate fires on a sample action. A test fails if a mapping names a gate that does not exist or has no passing proof sample; `not-covered` is listed openly.
- `thumbgate preset <framework>` turns on the warn-only subset for the controls marked `covered`/`partial` and prints the coverage table. It reuses today's gate enable path, so it edits gate configuration and needs its own design review before building.
- Language rule: "maps to" a control only where a gate and a proof exist; never "compliant", "certified" or "meets" (no standard body has audited ThumbGate). Each framework file carries the framework version and date it was read.
- Continuous research: a scheduled job (the existing weekly research automations) reads vendor advisories and the frameworks' change logs and opens a pull request that proposes crosswalk or warn-only gate additions with a source link and a proof sample. Nothing proposed goes live until its precision proof (`.claude/skills/gate-precision-proof/SKILL.md`) passes and the PR merges through `/ship`. Pro and Team get the presets and the proposed-update feed; the open-source core keeps the crosswalk format.
- Not built in this change; public copy does not mention it until it ships.

## Alternatives

- **Model-written lessons from each session.** Not chosen for this slice. The scan is off the hot path, so the hot-path rule does not forbid it; the reason is measurement. A deterministic baseline must exist first so any later model step can be scored against it with the same backtest (a candidate follow-up). Cost per session has not been measured.
- **Extend `session-analyzer.js`.** It makes lessons from confusion words inside one transcript through a manual command and has no cross-session memory. The new module borrows its transcript event shapes and leaves its command alone.
- **Auto-create warn gates from signals.** Not chosen: gate changes need a precision proof first (`.claude/skills/gate-precision-proof/SKILL.md`) and a design review; lessons are the safer first step.
- **Hook-time capture (PostToolUse).** Not chosen: it adds work near the hot path and is host-specific. Transcripts cover Claude Code, and the audit trail covers gate events for every host.
- **Scan all projects.** Not chosen: privacy on a shared machine.

## Risks

- Coarse fingerprints can merge unlike mistakes; the effect is an unhelpful line, never a block. Mitigation: 2-session rule, 3-line cap, per-kind counts in `--json`, precision in the backtest.
- Nagging: a line that is shown and ignored for 5 sessions is dropped from the briefing (tracked in the cache).
- Metric pollution: auto lessons are tagged and reported as their own cohort.
- Claude Code changes its transcript format: the per-kind counts expose zero-signal kinds; the scan never throws into the session.
- Poisoned input: nothing free-text is stored or injected (section 1).
- Disk: signals capped by 90-day retention; transcript reads capped at 8 MB per file per scan.

## Files

- `scripts/passive-learn.js` (new): reader, signals, prediction, promotion, briefing lines, command entry.
- `scripts/passive-learn-eval.js` (new): backtest.
- `scripts/lesson-inference.js` (edit): `createLesson` option `updateRecent` (default true).
- `bin/cli.js` (edit): `foresight` command, help text, session-start briefing and detached scan.
- `tests/passive-learn.test.js` (new): signals, hostile-input, scope, concurrency, promotion cap and retirement, human-only isolation, retrieval, session-start latency and no-transcript-read, backtest arithmetic.
- `package.json` (edit): `test:passive-learn` script, added to the test chain.
- `config/product-facts.json` and `public/pricing.html` (edit, copy only, after the code ships): the capability sentence from section 8.
- Pillar 2 files (`config/standards/*.json`, preset command) are not part of this change.

None of `scripts/gates-engine.js`, `scripts/gate-*.js`, `hooks/**` or `config/gates/**` is edited.

## Detailed Implementation Plan

1. `passive-learn.js` exports `readNewLines(file, state)`, `extractSignals(events, { sessionId })`, `scanProject({ cwd, feedbackDir, claudeProjectsDir, now, budgetMs })`, `buildForesight(rows, { now })`, `promoteLessons(foresight, { feedbackDir })`, `foresightLines(feedbackDir)`, `main(argv)`. The transcript root is `THUMBGATE_CLAUDE_PROJECTS_DIR` or `~/.claude/projects`.
2. Write tests first, one per table row, with fixtures in the Claude Code event shapes (`type: user|assistant`, `message.content` blocks `tool_use` and `tool_result` with `tool_use_id`, `is_error`, `cwd`, `sessionId`, `timestamp`).
3. Idempotence: a row key is `sessionId|kind|fingerprint`, loaded into a set under the lock before append; offsets only advance after rows are written.
4. Failure handling: malformed lines skipped; any exception leaves the previous cache untouched; session-start paths always exit 0.
5. Verify before coding the promotion path that `createLesson` entries with `feedbackId: null` reach the injection retrieval; if not, route through the function that does and note it in the PR.
6. Backtest: `evaluate(sessions, opts)` pure function; the command builds sessions from stored signals; run it on this repository's real transcripts on the owner's Mac (project folder only) and report the numbers with the minimums above.
7. Rollout: on by default (advisory text only); `THUMBGATE_FORESIGHT=0` off; `--reset` removes stored data and passive lessons.

## Accepted trade-offs

- Claude Code transcripts only for now; other hosts contribute through the audit trail and thumbs.
- Fingerprints are coarse; precision is measured and published instead of tuned away.
- The backtest measures anticipation; behaviour change waits for the holdout.
