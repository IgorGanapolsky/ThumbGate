# Passive learning and foresight: learn from every session, warn before the repeat

Status: revision 3. Review history (`.claude/skills/design-review/SKILL.md`: an author, the "Elephant", and fresh reviewers, the "Goldfish"). Round 1: comprehension GO with 6 Majors; adversarial NO-GO with 2 Blockers (backtest design, injection and privacy channel) and 7 Majors, resolved in revision 2. Round 2: adversarial GO with 7 Majors (lesson-injection path, isolation reasoning, unexported symbols, correction-word channel, transcript shapes, backtest bias, per-project state), resolved in revision 3. Author: Claude (Elephant).

Direction from the owner and CEO (Igor Ganapolsky), 10 Dec 2026: ThumbGate must not depend on a person pressing a thumb. It should learn from what happens in every agent session, predict risky actions, suggest a next step, improve itself, and ship ready-made rule presets mapped to industry security standards that stay current through continuous research. Thumbs stay as one signal among many.

Terms used here. "Person" is the human using the agent. "Feedback folder" is ThumbGate's data directory returned by `getFeedbackPaths().FEEDBACK_DIR` in `scripts/feedback-loop.js` (default under `~/.thumbgate`). "Law 12" is the repo rule that new learned behaviour ships warn-only or opt-in first (`.claude/skills/safety-boundaries/SKILL.md` and `docs/ops/`). "Hot path" is the PreToolUse gate check (`scripts/gates-engine.js`, `scripts/hook-pre-tool-use.js`).

## Problem

Today a lesson is born almost only when a person gives a thumbs-down, or when `scripts/session-analyzer.js` finds repeated "confusion" words inside one transcript. Most mistakes never get a thumb: a command fails in three sessions, a person rejects a tool call, an edit is reverted, a gate is overridden. These outcomes are already on disk (Claude Code transcripts under the home folder's `.claude/projects/`, and `audit-trail.jsonl` in the feedback folder), but nothing reads them as lessons and nothing tells the next session "this has gone wrong before".

Consequences: repeat mistakes (measured per 100 lesson injections by `scripts/lesson-effect.js`) are only fought for mistakes someone thumbed, and the product's value depends on a human chore, a weak reason to pay for Pro or Team.

Constraints: no model call near the hot path and no change to the gate's p95 latency budget (no gate, hook or `config/gates/**` file is edited); new learned behaviour is advisory only (Law 12); claims must be measured (FTC and SEC have fined unmeasured AI claims; see the `self-improve-loop` project note); transcripts of other projects on a shared machine are never read; text that an attacker can influence never becomes an instruction that is injected into later sessions.

## Goals and non-goals

Pillar 1, passive learning and foresight (this change):
1. Capture mistakes from session outcomes with no thumb.
2. Turn a mistake seen in 2 or more separate sessions into an advisory foresight entry automatically (no gate, no write to the lesson or feedback logs).
3. At session start, show at most 3 short foresight lines with a suggested first step.
4. Measure it with a backtest that is fair to simple baselines.

Pillar 2, standards presets and continuous research (designed here at outline level, built later under its own review and cost estimate because it edits gate configuration): see "Pillar 2".

Non-goals now: auto-created or auto-tightened gates (those stay with `thumbgate improve`); any model call; touching the PreToolUse path; transcripts of other projects; cross-machine sync of signals; any claim of fewer mistakes (see "Backtest" and "Claims").

## Plan

New module `scripts/passive-learn.js`, new backtest `scripts/passive-learn-eval.js`, a `thumbgate foresight` command, and a session-start hook-in. The scan runs detached; the briefing reads one small cache file.

### 1. What is stored: classes and counts, never free text

No transcript text, tool output, file content or summary is stored or injected. A signal row is `{ kind, fingerprint, sessionId, at }` and nothing else. A fingerprint is built only from these bounded parts: kind, a command class, an error class, a folder or tool name, and (for corrections) up to 3 lowercase words. Each part is validated against `^[a-z0-9._-]{1,24}$` and dropped (the signal is skipped) if it does not match. The words in a correction fingerprint come only from messages the person typed: a transcript `user` event whose content is a string, not a `tool_result`, not `isSidechain` (subagent prompts the agent wrote), not `isMeta`, and not containing `<system-reminder` or `<command-` (hook reminders and slash-command expansions). A word must match `^[a-z]{4,16}$` (no digits, so no tokens, hashes or ids) and the joined words must pass `containsSecret` (`scripts/secret-redaction.js`) as false. Pasted web or document text typed into a message can still carry a cue and words; the 400-character limit, the cue requirement and the 3-word cap bound that, and it only ever reaches the same person's own briefing as three plain words. Lesson text and briefing lines are fixed templates filled with those parts and counts. A test feeds a hostile `tool_result` (instruction-shaped text, secrets, newlines) and asserts it never appears in signals, lessons or the briefing.

### 2. Signals (deterministic, no model)

| kind | Trigger | Fingerprint |
| --- | --- | --- |
| `tool-failure` | Bash `tool_result` with `is_error: true` (Claude Code reports a non-zero exit this way, with the exit code in the text); never matched from the text of a result without `is_error` | `fail:<command class>:<error class>`; error class is `test`, `build`, `missing`, `permission`, `other` from the first line of output matched against fixed patterns |
| `rejected` | A `tool_result` whose text equals one of the fixed phrases Claude Code writes when a person declines or interrupts a call (`REJECTION_PHRASES`, a constant covered by a test) | `rejected:<tool name>:<command class or top folder>` |
| `revert` (known noisy: agent cleanup also reverts; counted only when the same path was edited, and reported separately in the backtest) | Bash `git revert`, `git reset --hard`, or `git checkout -- <path>` (not `git restore --staged`, not `git checkout -b`) within 20 tool calls after an Edit or Write in the same session | `revert:<first two path segments of the last edited file>` |
| `correction` | A person-typed message under 400 characters that starts with a cue: `stop`, `don't`, `do not`, `wrong`, `undo`, `revert`, `i said`, `i told you`, `that's not` (the bare words `no` and `again` are excluded: too common) | `correct:<w1>.<w2>.<w3>`: the first 3 distinct words of 4+ letters not in `TEXT_STOP` (`scripts/lesson-effect.js`, exported by this change), sorted. Two corrections count as the same mistake when they share 2 or more words |
| `override` | An `audit-trail.jsonl` row with `override.gateId` and `override.source` in the person-made set (`self-improve.js` exports a new `isHumanOverride(row)` that holds the person-made source set it already uses in `humanOverridesByGate`, so both share one definition; agent `satisfy_gate` and `thumbgate unblock` run by the agent never count; audit rows without a `sessionId` are skipped, which drops overrides made outside a session and is reported in `--json`) | `override:<gateId>` |
| `thumb` | Existing negative rows of `feedback-log.jsonl` | `thumb:<first specific tag>` using `specificTags` of `scripts/lesson-effect.js` (already exported); a row with no specific tag is skipped |

Command class is the first word, plus the second word when the first is one of `git npm pnpm yarn gh docker cargo go make node npx pip python pytest`; leading `VAR=value` words and `cd x &&` prefixes are skipped. Tool results are matched to their command through `tool_use_id`.

Red tests are normal in test-first work, so error class `test` is recorded and reported but never enters the briefing or a lesson.

### 3. Scope, reading and safety of the scan

- Per-project files. The feedback folder is shared by every project on the machine, so all passive files live in `<feedback folder>/passive/<key>/` where `<key>` is the project key (see "Implementation decisions", decision 1). Cache, state, lock, signals and ledger are therefore never shared between projects; a two-project test asserts project A's lines never appear in project B and that B's scan never rewrites A's files.

- Project scope. The Claude Code project folder name is the working directory with every non-alphanumeric character turned into `-`. The scan reads only that folder and keeps a file only if the `cwd` field of its first events lies inside the repository root (this also covers worktrees, and guards against a wrong folder name). `audit-trail.jsonl` and `feedback-log.jsonl` rows are kept only when their recorded project matches (`eventProject` in `scripts/audit-trail.js`). Rows with no session id are skipped, not bucketed.
- Incremental reader. `parseSessionJSONL` reads a whole file, so it is not reused for scanning. A new reader keeps a byte offset per file in `passive-scan-state.json`, reads at most 8 MB per file per scan with `fs.read`, stops at the last complete line, and resets the offset if the file shrinks. The scan stops between chunks when 2 s are used or 50 files are done and continues next time. A file modified in the last 2 minutes is skipped (a live session must not count toward its own "2 sessions").
- Concurrency. A scan takes `passive-learn.lock` (create-exclusive, ignored when older than 10 minutes). State and cache files are written to a temporary file and renamed. Entry creation checks existing entries inside the lock, so two sessions cannot both add one.
- Retention. Signals older than 90 days are dropped on each scan. The files live in the feedback folder under names the export and sync code does not list (`hosted-feedback-sync`, `cloud-rules-export`, `lesson-wiki` read explicit files; a test asserts none of them names a `passive-*` file).
- Reset. `thumbgate foresight --reset` deletes the project's `passive/<key>/` folder.

### 4. Prediction

A fingerprint qualifies when it occurs in at least 2 distinct sessions within the last 30 days (a session is a transcript's `sessionId`; resumed sessions that share an id count once). Score is the sum over those sessions of `0.5^(age in days / 14)`; the 14-day half-life and 30-day window are starting values, stated in the backtest report, not claims. The top 3 become the briefing. Each line shows the count of sessions in which it occurred out of the number of project sessions scanned in the window, and a fixed-template suggestion, for example:

`ThumbGate foresight (from past sessions, not a rule): git push failed in 3 of 9 recent sessions (error class: permission). Suggested first step: check the remote and credentials before retrying.`

Suggestions are advice text from a per-kind table in the module; nothing is executed. The `override` template is "gate <id> was overridden by a person N times; review whether the rule is too strict".

### 5. Foresight entries, not lessons (this change)

Round 2 found that `createLesson` writes only to `lessons.jsonl` and `recent-lesson.json`; the injection hook (`scripts/prompt-lessons.js`) reads `memory-log.jsonl`, and `auto-promote-gates.js` reads `feedback-log.jsonl` where every row counts toward warn and block thresholds, human or not. Writing automatic rows into either file would change gate behaviour. So this change creates no lessons and writes to neither file. A qualifying fingerprint (error class not `test`) becomes a foresight entry in its own cache (`foresight.json`) with the fixed template, shown by section 6. Entries retire when the fingerprint has not recurred for 30 days, or after being shown in 5 sessions without recurring. No gate is created and no existing store is written, so existing metrics and the status bar are untouched.

Follow-up, not built here: feed qualifying entries into `memory-log.jsonl` with `reviewOrigin: automated` once a test shows `auto-promote-gates` and the lesson-effect denominators ignore that origin. A test in this change already asserts that passive rows fed to `auto-promote-gates` create no gate, so the follow-up starts from a guard.

### 6. Session start

In `sessionStart()` of `bin/cli.js`: (a) read `passive-foresight.json` (one small file, no transcript) and add up to 3 lines to the reminder block; (b) if the last scan finished more than 1 hour ago (`finishedAt` in `passive-scan-state.json`; absent means never, which starts the first scan and shows no lines), start `thumbgate foresight --scan` detached, like `selfImprove.startCycleInBackground`. Both in try/catch; `THUMBGATE_FORESIGHT=0` turns both off. A test fails if the synchronous briefing path opens a transcript (the detached scan does), and another asserts the cache read stays under 20 ms on a 100-entry cache; the added `sessionStart()` time with the spawn is measured once and written in the PR.

### 7. Backtest (what it can and cannot show)

`passive-learn-eval.js` replays the project's sessions in time order and reports, per arm, `flagged` (repeat events the briefing named before they recurred) and `repeats`, with counts and a 95% cluster bootstrap interval (resampling fingerprints, because repeats cluster by fingerprint and session):
- Repeat definition: a fingerprint in session i that also occurred in an earlier session. Each arm is scored on its own signal universe (thumbs-only on thumb repeats, all-signals on all repeats) and the report also shows a union view where every arm is scored on the all-signals repeat set; the thumbs-only arm loses the union view by construction and the report says so. The comparison to read is `flagged` of `repeats` inside each universe against the frequency baseline.
- Arms: (a) all signals with the full qualify rule, (b) thumbs only, (c) a frequency-only baseline (the 3 most frequent fingerprints in the prior 30 days, no recency or kind logic), (d) all signals without the `tool-failure` kind.
- Held-out split: the half-life, window and qualify count are chosen on the first half of sessions and scored on the second half only. Precision is reported as `briefed fingerprints that recurred in the next 3 sessions / briefed`.
- Below 20 sessions or 30 repeats no interval or comparison is reported, only descriptive counts ("not enough history"). The first run on this repository is descriptive, not a comparison. The qualify rule needs 2 earlier sessions, so arm (a) is partly flagged because a fingerprint was already frequent; the frequency baseline (c) is the check on that.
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
- Claude Code changes its transcript format: the per-kind counts expose zero-signal kinds; the scan never throws into the session.
- Poisoned input: nothing free-text is stored or injected (section 1).
- Lesson-store and gate isolation: this change writes to neither (section 5).
- Disk: signals capped by 90-day retention; transcript reads capped at 8 MB per file per scan.

## Files

- `scripts/passive-learn.js` (new): reader, signals, prediction, promotion, briefing lines, command entry.
- `scripts/passive-learn-eval.js` (new): backtest.
- `scripts/lesson-effect.js` (edit): export `TEXT_STOP` (no behaviour change).
- `scripts/self-improve.js` (edit): export `isHumanOverride(row)` and use it inside `humanOverridesByGate` (same behaviour; existing tests cover it).
- `bin/cli.js` (edit): `foresight` command, help text, session-start briefing and detached scan.
- `tests/passive-learn.test.js` (new): signals, hostile-input, scope, concurrency, retirement, rows fed to `auto-promote-gates` create no gate, per-project isolation, hostile sidechain/meta/system-reminder events, session-start latency and no-transcript-read, backtest arithmetic.
- `package.json` (edit): `test:passive-learn` script, added to the test chain.
- `config/product-facts.json` and `public/pricing.html` (edit, copy only, after the code ships): the capability sentence from section 8.
- Pillar 2 files (`config/standards/*.json`, preset command) are not part of this change.

None of `scripts/gates-engine.js`, `scripts/gate-*.js`, `hooks/**` or `config/gates/**` is edited.

## Detailed Implementation Plan

1. `passive-learn.js` exports `readNewLines(file, state)`, `extractSignals(events, { sessionId })`, `scanProject({ cwd, feedbackDir, claudeProjectsDir, now, budgetMs })`, `buildForesight(rows, { now })`, `retireEntries(foresight, { now })`, `foresightLines(feedbackDir)`, `main(argv)`. The transcript root is `THUMBGATE_CLAUDE_PROJECTS_DIR` or `~/.claude/projects`.
2. Write tests first, one per table row, with fixtures in the Claude Code event shapes (`type: user|assistant`, `message.content` blocks `tool_use` and `tool_result` with `tool_use_id`, `is_error`, `cwd`, `sessionId`, `timestamp`).
3. Idempotence: a row key is `sessionId|kind|fingerprint`, loaded into a set under the lock before append; offsets only advance after rows are written.
4. Failure handling: malformed lines skipped; any exception leaves the previous cache untouched; session-start paths always exit 0.
5. Verify the transcript event shapes against real Claude Code transcripts on the owner's Mac (key names only, project folder only) and record the Claude Code version in the test fixtures' header; fixtures are hand-sanitized copies of those shapes.
6. Backtest: `evaluate(sessions, opts)` pure function; the command builds sessions from stored signals; run it on this repository's real transcripts on the owner's Mac (project folder only) and report the numbers with the minimums above.
7. Rollout: on by default (advisory text only); `THUMBGATE_FORESIGHT=0` off; `--reset` deletes the project's `passive/<key>/` folder.

## Implementation decisions (from the round 3 readiness reviews)

These decisions override any earlier wording in sections 1 to 9. In particular the files are `passive/<key>/{signals.jsonl,state.json,foresight.json,scan.lock}` (earlier `passive-*.json` names are the same files), `<key>` is the project key of decision 1, and a test asserts that none of `hosted-feedback-sync`, `cloud-rules-export` and `lesson-wiki` lists the `passive/` folder.

1. Project identity. `projectKey` is `resolveLocalProject(cwd).projectKey` from `scripts/project-identity.js`; the `<key>` in `passive/<key>/` is that value, the toplevel is found by a separate `git rev-parse --show-toplevel` in `process.cwd()` (the scan does nothing when that fails or when `projectKey` is `unassigned`; a home-folder session is never scanned). Transcript folders: every folder under the Claude projects root whose name starts with the toplevel path encoded (each non-alphanumeric character becomes `-`) is a candidate, which covers sessions started in subdirectories and in `.claude/worktrees/*`; a file is kept only when the `cwd` of its first events lies inside the toplevel or inside a worktree sharing its `--git-common-dir`. Several checkouts of one project share one `passive/<key>/` folder on purpose. Audit and feedback rows are kept when `matchesProject(row, projectKey)` (exported by the same module) is true; rows with no project fall under that function's own rules, so unassigned rows match only an unassigned project. No edit to `audit-trail.js`.
2. Files in `passive/<key>/`: `signals.jsonl` (rows `{kind, fingerprint, sessionId, at}`), `state.json` (`{ files: { <path>: { offset, size, mtimeMs, sessionIds: [] } }, finishedAt, sessionsInWindow: [ { sessionId, at } ] }`), `foresight.json` (`{ builtAt, entries: [ { fingerprint, kind, sessions, firstSeen, lastSeen, shown, line } ] }`), `scan.lock`. The dedupe set is rebuilt from `signals.jsonl` under the lock. Section 5's `foresight.json` and section 6's cache are the same file.
3. Fingerprint parts are normalised before validation: lowercase, internal spaces and `/` become `.`, `_` becomes `-`, truncated to 24 characters, then checked against `^[a-z0-9._-]{1,24}$`; a part that is empty or still fails drops the signal. Fingerprints are joined with `:`; a thumb tag containing `:` fails and is dropped.
4. Constants are written in the module and covered by tests: `REJECTION_PHRASES = ["doesn't want to proceed with this tool use", "request interrupted by user for tool use", "the user doesn't want to take this action"]` (compared lowercase after trimming; the owner-Mac shape check may add phrases; a phrase change shows as a zero count in `--json`). Error classes are tested in this order on the first 5 non-empty lines of the output after dropping a leading `Exit code N` line: `test` (`/\b\d+ (tests? )?failed|\bFAIL\b|AssertionError/`), `build` (`/error TS\d+|SyntaxError|Cannot find module|build failed|npm ERR!/i`), `missing` (`/command not found|No such file|ENOENT|not found/i`), `permission` (`/permission denied|EACCES|403|401|authentication failed/i`), else `other`. Suggestion templates per kind: `tool-failure` "check the previous error and run the smallest command that reproduces it before retrying"; `rejected` "ask before running this kind of call; a person declined it in earlier sessions"; `revert` "state your plan for <folder> before editing; edits there were reverted before"; `correction` "you corrected this before (words: <w1> <w2> <w3>); confirm the approach first"; `override` as in section 4; `thumb` "a thumbs-down on <tag> recurred".
5. Briefing denominator: "N of M" where M is the number of distinct project sessions in `state.sessionsInWindow` within 30 days (any session scanned, with or without a signal). A session is "shown" when `thumbgate session-start` prints the line (a `--json` or plain `foresight` print does not count); `shown` is incremented in `foresight.json` there.
6. Session start wiring. In `sessionStart()` the lines are appended to `reminderLines` right after the self-review line (`if (selfReviewLine) reminderLines.push(...)`), using `getFeedbackPaths().FEEDBACK_DIR`. The detached scan is a new `startScanInBackground(cliPath)` in `passive-learn.js` (spawn of `foresight --scan --quiet`, detached, stdio ignored), like `startCycleInBackground`; the scan takes `scan.lock` itself and exits quietly when it is held.
7. Matching details: cue matching lowercases, normalises curly apostrophes, and ignores leading whitespace; the `revert` window is 20 tool calls counted in the same transcript, in file order; `isHumanOverride(record)` takes the whole audit record and reads `record.override`; the latency test asserts the cache read is under 20 ms and under 5% of a 300 ms pad measured in the same run, to stay machine-independent.
8. Backtest selection: grid half-life {7, 14, 28} days x qualify count {2, 3}; chosen by highest `flagged/repeats` on the first half, ties to the smaller half-life then the smaller qualify count; cluster bootstrap 2000 resamples with a fixed seed (a small LCG written in the module) so tests are deterministic; arm (a) means the chosen setting, arm (c) takes the 3 most frequent fingerprints in the prior 30 days.
9. Phasing, each phase leaving the repository green: (1) reader, signals and tests; (2) prediction, entries and `foresight` command; (3) session-start wiring and the export edits; (4) backtest; (5) copy, only after phase 4 numbers exist. Phases 1 to 4 need only synthetic fixtures; a shape check against real transcripts on the owner's Mac is one extra step, and if the Mac is unreachable the PR says the fixtures are unverified against a live install.

10. Phase 1 includes the two export edits (`TEXT_STOP`, `isHumanOverride(record)`); `--eval` is added in phase 4 and prints "not built" before it. `--quiet` suppresses output for the detached scan.
11. Revert fingerprint: path relative to the toplevel (an absolute Edit `file_path` is made relative; a path outside the toplevel drops the signal), first two segments joined with `.`; `git revert` and `git reset --hard` have no path, so they use the last edited file in the 20-call window (counted in transcript order); with no edit in the window the signal is skipped. `git checkout -- <path>` counts only when `<path>` equals an edited file in the window. `rejected` part three: command class for Bash, top folder for Edit and Write, none for other tools.
12. Sessions list: `state.json` keeps `sessions: [ { sessionId, at } ]` for 90 days (`at` = timestamp of the session's first event; prediction age and backtest order both use it, and sessions without any signal are included). The briefing denominator counts those within 30 days; `evaluate` uses the full list.
13. Briefing skeleton for every kind: `<what> in <N> of <M> recent sessions<detail>. Suggested first step: <template>.` with `<what>` = `<command class> failed` (tool-failure), `a <tool> call was declined` (rejected), `edits under <folder> were reverted` (revert), `you corrected "<w1> <w2> <w3>"` (correction), `gate <id> was overridden by a person` (override), `a thumbs-down on <tag>` (thumb); `<detail>` is ` (error class: <class>)` for tool-failure and empty otherwise. The earlier example line is illustrative.
14. `shown` counts a `session-start` print whose hook `source` is `startup` (not resume or compact) and resets to 0 when the fingerprint recurs. The count lives in a separate `shown.json` in the same folder, written by `session-start` with create-exclusive-and-rename and no waiting, so it never contends with the scan's lock. A failed or lock-blocked scan still writes `attemptedAt`; a new scan is started when both `finishedAt` and `attemptedAt` are over 1 hour old.
15. Correction tokenisation: lowercase, split on non `[a-z]`, keep words of 4 to 16 letters not in `TEXT_STOP` and not a cue word; cue matching normalises curly apostrophes and ignores leading whitespace. The backtest grid chooses half-life and qualify count only for the report; production stays at 14 days, 30 days and 2. The package script is `test:passive-learn` appended to the `test` chain after `test:self-improve`; copy edits are one sentence in the `config/product-facts.json` feature list and the Pro and Team feature bullets in `public/pricing.html`. The scan creates `passive/<key>/` with `mkdir -p` (mode 0700). The latency test asserts only the 20 ms cache-read bound.

16. Hook input. `sessionStart()` reads stdin once; the foresight block is inserted after the carryover block (after the `carryover.carryoverReminder` push), where `hookInput` is already parsed, so decision 6's anchor moves from "right after the self-review line" to "right after the carryover lines". A missing or unparseable `source` counts as not `startup`.
17. `shown.json` is `{ "<fingerprint>": { "count": <int>, "resetAt": "<ISO time of the last recurrence seen when count was reset>" } }`. `entries[].shown` in `foresight.json` is dropped. Function `applyShown(entries, shown, now)` (pure, tested) hides an entry whose count is 5 or more with `resetAt` not older than the entry's `lastSeen`; a newer `lastSeen` than `resetAt` means the fingerprint recurred, so the count is treated as 0 (the scan never writes `shown.json`). `attemptedAt` is written by `startScanInBackground` into `attempt.json` before the spawn (`session-start` owns that file; the scan owns `state.json`).
18. Naming: the session list is `state.sessions` (replacing `sessionsInWindow`), and `state.files[].sessionIds` is dropped. `test:passive-learn` is added in phase 1 and decision 9's "export edits" phrase belongs to phase 1. Files also gain `passive/<key>/shown.json`, `attempt.json`, and `startScanInBackground` plus `--quiet` (in `passive-learn.js` and the `foresight` command). The `thumb` kind may yield little because feedback rows often carry no session id; `--json` shows its count. The `permission` class is coarse (`403` or `401` in unrelated output): accepted, an unhelpful line is the only cost.

## Accepted trade-offs

- Claude Code transcripts only for now; other hosts contribute through the audit trail and thumbs.
- Fingerprints are coarse; precision is measured and published instead of tuned away.
- The backtest measures anticipation; behaviour change waits for the holdout.

<!-- design-review
verdict: GO
doc_sha256: 0626bba11b758b7b8aa8eeba12919466a337afe351f43a8f59883c99a4f834b9
author_run: session_01XTbxEWfjDDxZA8KKHshRhG
stamped_at: 2026-12-10T23:18:45Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-10-passive-learning-foresight/comprehension.md
report_sha256 comprehension: 69289ed5cf1fd58ab63f538c0c4b35476ce4fe39167796a62e70030a7f0a845a
review adversarial: docs/designs/reviews/2026-12-10-passive-learning-foresight/adversarial.md
report_sha256 adversarial: d0e6e3a2f3dc5fa26c2b99da24eb15b63844bd5493a87dbd267e5eb5649a7577
review readiness: docs/designs/reviews/2026-12-10-passive-learning-foresight/readiness.md
report_sha256 readiness: a700d506cff75d105eedb06cc05ecd73bbbc9b2eb8eb8dbdef00aac6ab864154
-->
