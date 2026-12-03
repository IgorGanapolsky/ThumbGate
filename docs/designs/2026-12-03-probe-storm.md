# Probe-storm check: correlate guard trips across one session

Status: draft. Author: Claude (Elephant), 2026-12-03. Area: gate logic (`scripts/gate-check-core.js`, new `scripts/probe-storm-gate.js`).

## Problem

On 2 Dec 2026 Perplexity published how it handled an autonomous AI attacker
(https://www.perplexity.ai/hub/blog/how-perplexity-defended-against-an-autonomous-ai-attacker). The attacker ran CLI
coding agents. Each refusal was treated as a dead end, and the agent tried a different path, often within minutes.
Perplexity's main detection lesson: one request at a time looked unremarkable, and per-account rate limits did not
stop it. What showed the attack was correlating many small failures from one actor over a short window.

ThumbGate judges one tool call at a time. Since the 1 Dec 2026 cut, almost every gate warns instead of blocking
(`DEFAULT_HARD_BLOCK_GATE_IDS` in `scripts/gates-engine.js`). `scripts/warn-budget.js` then shows each gate's warning
once per session, with at most 8 warnings per session. After that, further warnings are counted but not shown. So an
agent can keep rewording a call around one guard, or work through several guards in turn, and neither the agent nor
the person sees any signal. `repeat-after-deny` only catches an exact retry of a denied call. `RateBurst` in
`scripts/radware-threat-defense.js` counts every call, good or bad, and is opt-in.

What is missing is a per-session signal: "this session has tripped guards on many different calls in the last few
minutes." That pattern is how a probing agent looks. It also shows a confused agent fighting the guard, which the
person wants to hear about either way.

## Goals and non-goals

Goals:
- Count gate fires (warn or deny) per session over a sliding window, keyed by a hash of each distinct call.
- When a session crosses the threshold, add one `[GATE:probe-storm]` warning that names the count and the gates.
  The warning is shown even after the warn budget is used up, at most once per cooldown.
- Warn-only by default (law 12). Block only when opted in: `THUMBGATE_HARD_BLOCK_GATES=probe-storm` or strict mode.
  While a storm is active, a blocking install denies only calls that themselves trip a gate. Clean calls still run.
- Record each storm in the audit trail (`gateId: probe-storm`) and in gate-stats `warnOnly`, so its false-fire rate
  can be measured.
- Fail open. A broken state file or parse error never changes the verdict.

Non-goals:
- Cross-session or cross-machine correlation (Perplexity's account/IP grouping). There is no shared backend on a
  local install. The hosted product could add it later.
- Rate-limiting clean calls. `RateBurst` already does that, as an opt-in.
- Changing `warn-budget.js` or any other gate's verdict.

## Proposed design

New module `scripts/probe-storm-gate.js`, which `scripts/gate-check-core.js` calls in two steps:

1. `observe(output, { sessionId, toolName, toolInput, env, now })` runs on the engine's output before the warn budget,
   so it sees every fire, including ones the budget will hide. It reads the gate ids that fired:
   - a deny: `[GATE:<id>]` in `permissionDecisionReason` or `reason`;
   - warnings: each `additionalContext` line that `warnGateOf` from `scripts/warn-budget.js` recognises.
   `probe-storm` itself is ignored, so the check never feeds on its own output. If no gate fired, or there is no
   session id, it returns `null` and writes nothing. Otherwise it adds `{ t, h, g }` to that session's ring in
   `~/.thumbgate/cache/probe-storm.json`: `t` is the time, `h` is the first 16 hex characters of sha256 of
   `toolName + JSON(toolInput)`, and `g` is the gate ids. The ring keeps only entries inside the window (default
   10 minutes), at most 200 per session. Sessions idle for more than 2 days are dropped. Writes go to a temp file
   and are then renamed, the same way as warn-budget.
   It returns a storm when, inside the window, the number of distinct `h` is at least the threshold (default 8) and
   the number of distinct gate ids is at least 2. The cooldown also has to allow it: the last alert must be at least
   15 minutes old, or the distinct-call count must have doubled since then. Two distinct gates are required so that
   one noisy gate on routine work (for example `deny-network-egress` on every curl) is not read as probing.
2. `apply(output, storm, { env, gatesEngine })` runs after the warn and context budgets:
   - No storm: the output is returned unchanged.
   - Storm, warn mode: the module appends one line to `additionalContext`:
     `[GATE:probe-storm] WARNING: <n> different calls in this session tripped guards in the last <w> minutes (<gates>).
     Rewording a call after each warning is how an autonomous attacker probes a target. Stop and tell the person what
     you are trying to do.` If the output is already a deny, the line is appended to the deny reason instead.
     It calls `gatesEngine.recordWarnOnlyFire('probe-storm')` and audits `decision: 'warn'`.
   - Storm, blocking mode (`gatesEngine.gateBlocks('probe-storm', env)`): the call that crossed the threshold is
     denied, and so is any later call in the window that trips a gate while the storm is active. The module audits
     `decision: 'deny'`.
   - Audit: `recordAuditEvent({ toolName, toolInput, decision, gateId: 'probe-storm', severity: 'high',
     message, source: 'probe-storm', sessionId })`.

Configuration: `THUMBGATE_PROBE_STORM=off` turns it off. `THUMBGATE_PROBE_STORM=<n>` sets the threshold (minimum 3).
`THUMBGATE_PROBE_STORM_WINDOW_MIN` sets the window (1 to 60 minutes).

The `[GATE:probe-storm] WARNING:` line uses the warn-budget line format, so `countWarnLines` and the stats read it the
same way. It is added after the budgets, so it is not swallowed. The cooldown bounds it to a few lines per hour at
most.

## Alternatives considered

- Lower the warn budget's cap, or exempt security gates from it. That brings back the noise the 1 Dec cut removed,
  and it still says nothing about the pattern across calls.
- Extend `repeat-after-deny` to near-duplicates (edit distance). That catches rewording around one denied call. It
  misses rotation across gates, and most gates no longer deny.
- Turn `RateBurst` on by default. It counts clean calls too, so a fast, legitimate agent would trip it.
- Hook into `scripts/gates-engine.js` `run`/`runAsync`. That is too early: the engine's output does not yet hold the
  warnings `gate-check-core` adds (token-shunt, license), and the result would pass back through the budgets.
  `gate-check-core` is the one place that sees the full output both before and after the budgets.

## Risks and mitigations

- False storms on legitimate work, for example a refactor that touches many protected files. Mitigations: it needs
  two distinct gates and 8 distinct calls in 10 minutes, it is warn-only, the cooldown applies, and fires are counted
  for law 12. Turn it off with `THUMBGATE_PROBE_STORM=off`.
- Concurrent hook processes race on the state file. Last write wins, as in warn-budget. A lost write undercounts,
  which delays a warning but never blocks wrongly.
- Hashing tool input could leak secrets into the state file. Only a 16-hex sha256 prefix and the gate ids are stored.
  No input text is stored.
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
   `const storm = probeStorm.observe(output, { sessionId, toolName, toolInput, env })`, inside a try that falls back to
   null. At the return: `return probeStorm.apply(budgetedOutput, storm, { env, gatesEngine, toolName, toolInput, sessionId })`.
3. Tests (`tests/probe-storm-gate.test.js`, `HOME` set to a temp dir):
   - fireGates reads deny reasons and warning lines, and ignores probe-storm;
   - 7 distinct fired calls do not storm, and the 8th does when 2 or more gates fired;
   - 20 fires of one call (the same hash) do not storm;
   - 10 distinct calls on one gate do not storm;
   - entries older than the window drop out;
   - the cooldown suppresses a second alert, and it fires again once the count doubles;
   - warn mode appends a `[GATE:probe-storm] WARNING:` line and keeps an allow an allow;
   - blocking mode (`THUMBGATE_HARD_BLOCK_GATES=probe-storm`) denies the crossing call;
   - `THUMBGATE_PROBE_STORM=off`, a missing session id and a corrupt state file all return the output unchanged;
   - integration through `evaluateGateCheck`: 8 distinct storm-shaped Bash calls in one session, using the
     cloud-metadata and force-push gates, end with a probe-storm line in the output.
4. Package and boundary bumps, plus the changeset.

## Rollout

Ships warn-only in the next npm minor. After a week, read `gate-stats byGate['probe-storm'].warnOnly` and the audit
lines. If the false-fire rate on routine sessions is low, consider adding it to the documented opt-in hard-block list.
It is never default-blocking without that evidence.
