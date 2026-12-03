# Probe-storm check: correlate guard trips across one session

Status: draft 4. Author: Claude, 2026-12-03. Reviewed by fresh-context reviewers. Area: gate logic (`scripts/gate-check-core.js`, new `scripts/probe-storm-gate.js`).

## Problem

On 2 Dec 2026 Perplexity published how it handled an autonomous AI attacker
(https://www.perplexity.ai/hub/blog/how-perplexity-defended-against-an-autonomous-ai-attacker). The attacker ran CLI
coding agents. Each refusal was treated as a dead end, and the agent tried a different path, often within minutes.
Perplexity's main detection lesson: one request at a time looked unremarkable, and per-account rate limits did not
stop it. What showed the attack was correlating many small failures from one actor over a short window.

ThumbGate runs as a PreToolUse hook: before each tool call, the host (Claude Code, Cursor, ...) runs
`thumbgate gate-check`, which calls `evaluateGateCheck` in `scripts/gate-check-core.js` with the call and the host's
`session_id`. It judges one tool call at a time. Since the 1 Dec 2026 cut (PR #5424, "block only catastrophic
commands"), almost every gate warns instead of blocking (`DEFAULT_HARD_BLOCK_GATE_IDS` in `scripts/gates-engine.js`). `scripts/warn-budget.js` then shows each gate's warning
once per session, with at most 8 warnings per session. After that, further warnings are counted but not shown. So an
agent can keep rewording a call around one guard, or work through several guards in turn, and neither the agent nor
the person sees any signal. `repeat-after-deny` only catches an exact retry of a denied call. `RateBurst` in
`scripts/radware-threat-defense.js` counts every call, good or bad, and is opt-in (`THUMBGATE_RADWARE_RATE=1`, read in
`scripts/gates-engine.js` before `checkRateBurst` runs).

What is missing is a per-session signal: "this session has tripped guards on many different calls in the last few
minutes." That pattern is how a probing agent looks. It also shows a confused agent fighting the guard, which the
person wants to hear about either way.

## Goals and non-goals

Goals:
- Count gate fires (warn, ask or deny; an ask is a call the host holds for the person's yes) per session over a sliding window, keyed by a hash of each distinct call.
  Hygiene and noise gates that fire on ordinary work never count: `token-shunt` (large untargeted reads),
  `third-author-license` and `license` (gate-check-core's own license note, `ThumbGate warning (license, ...)`),
  `deny-network-egress` (every curl), `teams-graph-send`, `social-post-content`.
- When a session crosses the threshold, add one `[GATE:probe-storm]` warning that names the count and the gates.
  The warning is shown even after the warn budget is used up, at most once per cooldown.
- Warn-only by default. (Project rule "law 12": a new gate ships warn-only or opt-in, and becomes default only after
  its fire log shows few false positives.) Block only on an explicit opt-in:
  `THUMBGATE_HARD_BLOCK_GATES=probe-storm` (a comma-separated list; a trailing `*` matches a prefix), read by the
  module's own `blocksByOptIn(env)`, unless an owner override (`thumbgate unblock probe-storm`) is active. Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`, which some hosts set for every
  gate) does not turn it on, because there is no false-fire evidence yet.
  A storm is **active** while the in-window counts are at or above the thresholds. While a storm is active, a blocking
  install denies every call that itself trips a gate, an ask included (it becomes a deny). Calls that trip no gate still run. The cooldown limits only the
  warning line, never blocking.
- Record each storm in the audit trail (`audit-trail.jsonl` in the ThumbGate feedback directory, `THUMBGATE_FEEDBACK_DIR`, written by
  `scripts/audit-trail.js`; `gateId: probe-storm`) and in
  gate-stats (`gate-stats.json` `byGate[id].warnOnly`, incremented by `recordWarnOnlyFire`), so its false-fire rate
  can be measured.
- Fail open. A broken state file, a parse error, or a missing or throwing module never changes the verdict. In
  `gate-check-core.js`, the `require` and each call sit inside try/catch. Otherwise an exception would reach
  `bin/cli.js`, which prints an allow on error, and that could drop a deny the engine had already produced.

Non-goals:
- Cross-session or cross-machine correlation (Perplexity's account/IP grouping). There is no shared backend on a
  local install. The hosted product could add it later.
- Rate-limiting clean calls. `RateBurst` already does that, as an opt-in.
- Changing `warn-budget.js` or any other gate's verdict.

## Proposed design

What is shown to whom:
- The agent sees the warning line in the hook's `additionalContext` (or, in blocking mode, the deny reason). The
  line tells it to stop and tell the person what it is trying to do.
- The person sees nothing directly from this check in their UI. They hear about it through the agent, or through
  `npx thumbgate blocks --all` and the dashboard, which read the audit trail. Known limitation: a hijacked agent may not
  pass the message on. A blocking install is the answer for people who need more than a signal.
- The operator sees audit lines and gate-stats counts.

New module `scripts/probe-storm-gate.js`, which `scripts/gate-check-core.js` calls in two steps:

1. `observe(output, { sessionId, toolName, toolInput, env, now = Date.now() })` runs on the engine's output before the warn budget,
   so it sees every fire, including ones the budget will hide. It reads the gate ids that fired:
   - a deny or an ask: `[GATE:<id>]` in `permissionDecisionReason` or `reason` (one with no tag is skipped);
   - warnings: each `additionalContext` line that `warnGateOf` from `scripts/warn-budget.js` recognises
     (`[GATE:<id>] ... WARNING|warn-only|warn-by-default ...` and `ThumbGate warning (<id>, ...)`).
   `probe-storm` itself and the hygiene gates listed under Goals are ignored, so the check never feeds on its own
   output. If no gate fired, or there is no
   session id, it returns `null` and writes nothing. Otherwise it adds `{ t, h, g }` to that session's ring in
   `~/.thumbgate/cache/probe-storm.json`: `t` is the time, `h` is the first 16 hex characters of sha256 of
   `toolName + "\u0000" + JSON(toolInput)`, and `g` is the gate ids. Each session also keeps `at` (last seen), `lastAlert` (time
   of the last warning line) and `lastAlertCount` (distinct calls at that time). The ring keeps only entries inside the window (default
   10 minutes), at most 200 per session. On every write, every session is trimmed to the window, and sessions idle for more
   than 2 days are dropped. Writes go to a temp file
   and are then renamed, the same way as warn-budget.
   It returns `null` unless the storm is active: inside the window, the number of distinct `h` is at least the
   threshold (default 8) and the number of distinct gate ids is at least 2. When active it returns
   `{ sessionId, active: true, alert, distinctCalls, gates, windowMin, firedNow }`. `alert` is true when a warning
   line is due: the last alert is at least 15 minutes old, or the distinct-call count is at least double
   `lastAlertCount`. When `alert` is true, `lastAlert` and `lastAlertCount` are updated. Two distinct gates are required so that
   one noisy gate on routine work (for example `deny-network-egress` on every curl) is not read as probing.
2. `apply(output, storm, { env, gatesEngine, toolName, toolInput })` runs after the warn budget and after the context
   budget (`scripts/context-budget.js`, which caps how much lesson text the hooks inject per call and per session; it
   trims lesson blocks, so a line added after it is never trimmed). Steps:
   - No storm: the output is returned unchanged.
   - Storm active but `alert` false, warn mode: the output is returned unchanged (cooldown).
   - Storm with `alert`, warn mode: the module appends one line to `additionalContext`:
     `[GATE:probe-storm] WARNING: <n> different calls in this session tripped guards in the last <w> minutes (<gates>).
     Rewording a call after each warning is how an autonomous attacker probes a target. Stop and tell the person what
     you are trying to do. (Perplexity, Dec 2026)` The `systemReminder` and `thumbgateSystemReminder` mirror fields
     are updated when they held the same text, as `context-budget.js` does. If the output is already a deny, the line
     is appended to the deny reason instead.
     It audits `decision: 'warn'`. It calls `gatesEngine.recordWarnOnlyFire('probe-storm')` only when the output was
     not already a deny (a call that was refused anyway is not a demoted fire).
   - Storm active, blocking mode (`blocksByOptIn(env)` and no active `gatesEngine.overriddenByOwner('probe-storm')`), output not already a deny: the call is denied, whatever
     `alert` says, with reason `[GATE:probe-storm] <same text> (blocking because THUMBGATE_HARD_BLOCK_GATES names probe-storm;
     calls that trip no guard still run.)`. The reason does not mention strict mode, because strict mode does not
     turn this on. The module audits `decision: 'deny'` and does not call
     `recordWarnOnlyFire`. An output that is already a deny keeps its own reason, with the warning line appended when
     `alert` is true.
   - Audit: `recordAuditEvent({ toolName, toolInput, decision, gateId: 'probe-storm', severity: 'high',
     message, source: 'probe-storm', sessionId })`.

Configuration: `THUMBGATE_PROBE_STORM=off` (or `0`, `false`, `none`) turns it off. `THUMBGATE_PROBE_STORM=<n>` sets
the threshold. Values below 3 are raised to 3, and non-numbers fall back to the default of 8.
`THUMBGATE_PROBE_STORM_WINDOW_MIN` sets the window. Fractions are rounded down to whole minutes, values above 60 are
capped at 60, and values below 1 or non-numbers fall back to 10. The 15-minute cooldown, the 2-gate minimum, the 200-entry cap and the 2-day idle drop are constants.

The `[GATE:probe-storm] WARNING:` line uses the warn-budget line format, so warn-budget's `countWarnLines` (used by the
warning statistics) counts it like any other warning. It is added after the budgets, so it is not swallowed. Upper
bound on lines: one per 15 minutes per session, plus one each time the distinct-call count doubles inside that time
(8, 16, 32, 64, 128 at the default threshold). That is at most 5 lines in a burst at the default, and the last
needs 128 distinct tripping calls in one window. The 200-entry cap bounds it for any threshold: at the minimum of 3
the steps are 3, 6, 12, 24, 48, 96, 192, so at most 7 lines.

Coverage limits. `observe` sees what `evaluateGateCheck` returns: the `thumbgate gate-check` hook that Claude Code,
Cursor and the other hook hosts run. It does not see:
- the Claude Agent SDK adapter or the MCP server, which call the engine directly;
- warnings that `withWarnings` drops when the engine already denies;
- the early returns in `gate-check-core` (a token-shunt or license block, and the `THUMBGATE_HOTFIX_BYPASS` floor).
These are follow-ups. Covering them is not claimed.

## Alternatives considered

- Reuse warn-budget's per-session counts (`session.gates`). They count fires per gate but carry no timestamps or call
  identity, so they cannot tell "8 different calls in 10 minutes" from "one call retried all day". Changing that file's
  state shape would also put another check at risk. A separate small store is simpler.

- Lower the warn budget's cap, or exempt security gates from it. That brings back the noise the 1 Dec cut removed,
  and it still says nothing about the pattern across calls.
- Extend `repeat-after-deny` to near-duplicates (edit distance). That catches rewording around one denied call. It
  misses rotation across gates, and most gates no longer deny.
- Turn `RateBurst` on by default. It counts clean calls too, so a fast, legitimate agent would trip it.
- Hook into `scripts/gates-engine.js` `run`/`runAsync`. That is too early: the engine's output does not yet hold the
  warnings `gate-check-core` adds itself (token-shunt, for whole-file reads, and the third-author license check), and the result would pass back through the budgets.
  `gate-check-core` is the one place that sees the full output both before and after the budgets.

## Risks and mitigations

- False storms on legitimate work, for example a refactor that touches many protected files. Mitigations: it needs
  two distinct gates and 8 distinct calls in 10 minutes, it is warn-only, and the cooldown applies. Turn it off with `THUMBGATE_PROBE_STORM=off`.
- No backtest. The cloud container holds no real audit trail, and the owner's laptop logs include work this project
  must not read. Accepted: the check ships warn-only, the hygiene gates are excluded up front, and Rollout defines how
  the false-fire rate is measured before it can block by default.
- Hook latency: one synchronous read, parse and write of a small JSON file, only on calls that tripped a gate. Calls
  that trip nothing do no I/O.
- Concurrent hook processes race on the state file. Last write wins, as in warn-budget. A lost write undercounts,
  which delays a warning but never blocks wrongly.
- Hashing tool input could leak secrets into the state file. Only a 16-hex sha256 prefix and the gate ids are stored.
  No input text is stored. The hash has no salt, so someone could confirm a short command by guessing it. Accepted:
  the recent-commands store already keeps command text on the same machine.
- An agent could evade by staying under the threshold. Accepted: this is a signal, not a wall. The opt-in block exists
  for people who want one.

## Files

- `scripts/probe-storm-gate.js` (new): `observe`, `apply`, `fireGates`, `config`, `statePath`.
- `scripts/gate-check-core.js`: call `observe` after `runAsync` and `apply` after the context budget.
- `tests/probe-storm-gate.test.js` (new): unit and integration tests.
- `package.json`: add the new module to `files` and the test to `test:feedback-reward`.
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`: raise
  the file-count and size ceilings by one file.
- `.changeset/probe-storm.md` (new).

## Detailed Implementation Plan

1. Write `scripts/probe-storm-gate.js` as described above, using only Node builtins plus `./warn-budget` (`warnGateOf`)
   and `./audit-trail` (`recordAuditEvent`, loaded lazily inside a try).
2. In `scripts/gate-check-core.js` `evaluateGateCheck`, after `const output = withWarnings(await gatesEngine.runAsync(...))`:
   `try { storm = require('./probe-storm-gate').observe(output, { sessionId: input.session_id || input.sessionId, toolName, toolInput, env }) } catch { storm = null }`.
   (Read the session id from `input` here: the function's own `const sessionId` is declared further down, and using
   it this early would throw inside the try and silently disable the check.)
   At the return: `if (!storm) return budgeted; try { return require('./probe-storm-gate').apply(budgeted, storm,
   { env, gatesEngine, toolName, toolInput }) } catch { return budgeted }`.
3. Tests (`tests/probe-storm-gate.test.js`, `HOME` set to a temp dir):
   - fireGates reads deny and ask reasons and warning lines, ignores probe-storm and the hygiene gates, and skips an
     untagged deny;
   - a session that fires only hygiene gates never storms;
   - 7 distinct fired calls do not storm, and the 8th does when 2 or more gates fired;
   - 20 fires of one call (the same hash) do not storm;
   - 10 distinct calls on one gate do not storm;
   - entries older than the window drop out;
   - the cooldown suppresses a second alert, and it fires again once the count doubles;
   - warn mode appends a `[GATE:probe-storm] WARNING:` line and keeps an allow as an allow; active with `alert` false
     returns the output unchanged;
   - blocking mode (`THUMBGATE_HARD_BLOCK_GATES=probe-storm`) denies a tripping call inside the cooldown (alert false).
     A clean call is not touched, because `observe` returns null. Strict mode alone does not block;
   - when the module's `observe` and `apply` throw, a force-push deny is still a deny;
   - `THUMBGATE_PROBE_STORM=off`, a missing session id and a corrupt state file all return the output unchanged;
   - the state file never contains command text;
   - integration through `evaluateGateCheck`: 10 distinct force-push variants in one session fire at least two
     different non-hygiene gates (force-push, protected-branch-push) and raise an alert.
4. Package and boundary bumps, plus the changeset.

## Rollout

Ships warn-only in the next npm minor. After a week, take every probe-storm audit line and read the session's audit
lines around it. A fire counts as false when the session's tripped calls were ordinary work: the person did not
thumbs-down the session, and no tripped call was a deny from a default hard block. If 20 or more fires were reviewed
and fewer than 10% were false, propose making it blocking by default in a separate, reviewed change. Otherwise tune
the thresholds. Until then it is never default-blocking.

<!-- design-review
verdict: GO
doc_sha256: ed4cd1fb4149157c0759907d7d0b837f536fe6383a4f8a571307459e46a2951c
author_run: session_01XTbxEakkC7Lfmwj8CFahJ1
stamped_at: 2026-12-03T18:59:37Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-03-probe-storm/comprehension.md
report_sha256 comprehension: 2f52ffc59ae6d3aa28ea3063a5c5c8d6cf670aaa5b6d537b7931d6421c5aa972
review adversarial: docs/designs/reviews/2026-12-03-probe-storm/adversarial.md
report_sha256 adversarial: 350db74136e964d1df5d58aeae69be54cf7e330d2ef4db670bf4afd50df6565e
review readiness: docs/designs/reviews/2026-12-03-probe-storm/readiness.md
report_sha256 readiness: 6fe818cf185349d3a9eccc9cbd0197388f45c8ca25478a68315137a1b2be93c1
-->
