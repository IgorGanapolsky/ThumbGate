# Fix four field-report bugs and gate npm releases on a field-report replay suite

## Problem

ThumbGate is a pre-action check for AI coding agents: before each tool call, a PreToolUse hook (`bin/cli.js gate-check`) compares the call with "gates" (rules) and either blocks it, warns, or lets it through. Since 1 Dec 2026 almost every gate only warns; only catastrophic commands, secrets and guard-killing block (`DEFAULT_HARD_BLOCK_GATE_IDS` in `scripts/gates-engine.js`).

On 7 Dec 2026 Igor pasted a report from a Claude Code session on his Mac (npm 1.90.0). The agent said ThumbGate "is misbehaving". Four defects, each reproduced on synthetic data (no ECI or customer data was read):

1. **Wrong hold wording.** After a thumbs-down, a warning said the call was "held until the person says go ahead". The default is warn-only, so the call ran. The agent believed it was blocked and stopped working. The text comes from `scripts/send-gate.js`, which words every hold as a refusal. The gates engine then turns the refusal into a warning (`warnOnlyResult`) but keeps the refusal text.
2. **Probe-storm counts its own warnings.** `scripts/probe-storm-gate.js` counts distinct calls that tripped a gate in 10 minutes and tells the agent to "stop and tell the person" at 8. It counted ThumbGate's own lesson and thumbs-down-hold advisories, on read-only commands, so ordinary work in the middle of an incident produced "15 different calls tripped guards".
3. **Wrong attribution and a false egress flag.** The thumbs-down lesson was attached to unrelated `cd /tmp` and `gh api` reads (the relevance check in `scripts/action-lesson-filter.js` matched loose words). A `curl` of an internal health URL was flagged "unauthorized network egress" because `isPlainHttpRead` in `scripts/gates-engine.js` accepts only a bare host or a one-segment health path and rejects any `-H` header.
4. **Feedback marked pruned.** `scripts/feedback-loop.js` set `pruned: true, pruneReason: high_entropy_contradiction` when a new thumb contradicted earlier memory (Bayesian `shouldPrune`). A pruned record is skipped by the lesson database and by hosted sync, so a real human thumbs-down could silently vanish.

The wider problem is that these keep shipping. Each earlier fix (Dec 1 hard-block cut, Dec 7 1.83.3) added unit tests for the exact message fixed, but nothing replays a whole agent session through the real hooks and checks invariants, so a later change re-broke the same behaviour. Igor asked "how are you allowing these terrible regressions to happen?".

Goals: fix the four defects; add a replay suite that runs Igor's reports as whole sessions through the real hooks and checks three invariants; make that suite a required step before any npm publish.

Non-goals: changing which gates block by default; changing the Bayesian update itself; a general rewrite of the lesson relevance matcher; production data (the suite uses synthetic sessions).

Terms: *advisory* is a warning line the agent sees while the call still runs. *Hold* is the state a thumbs-down writes to `send-gate-state.json`. *Own advisory* is a warning ThumbGate emits about the person's feedback (lesson, hold, learned rule), not about a risky call.

## Plan

### 1. Advisory wording (`scripts/send-gate.js`, `scripts/gates-engine.js`)

`send-gate.js` `deny(gate, message, advisoryMessage)` gains an optional third argument. Both `thumbs-down-hold` denials pass advisory text that says "This is advice, not a block: ThumbGate is letting this call run" and tells the agent to treat the thumbs-down as feedback. `warnOnlyResult` in `gates-engine.js` uses `result.advisoryMessage` when present, instead of the refusal text with a suffix. When the hold is a hard block (`THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold`, strict mode) the original refusal text is still returned, so wording follows what really happens. The other send-gate messages (raw URL, "I do not know", second bubble) already ask for a change and do not claim a hold.

### 2. Probe-storm (`scripts/probe-storm-gate.js`)

`fireGates` drops *own advisories*: gate ids starting with `auto-`, `learned-`, `lesson-`, `thumbs-down-`, `repeat-after-deny`, `send-` (or exactly `thumbs-down`). A call whose only fires are own advisories records nothing. Real guards (for example `cloud-metadata-ssrf`) still count, and so do reads that trip them: in default mode almost every gate only warns, so skipping "read-only" calls would drop the reconnaissance signal the gate exists for (Perplexity's attacker mostly read). The threshold (8 distinct calls across 2 gates in 10 minutes) is unchanged.

### 3. Attribution and egress (`scripts/action-lesson-filter.js`, `scripts/lesson-hook-relevance.js`, `scripts/gates-engine.js`)

For a read-only call, `fitsAction` passes `termsOnly` to `lessonSharesAction`: a lesson shows only if it shares a file path or command term with the call, not merely two loose words. So `cd /tmp` and `gh api` reads stop drawing unrelated lessons, while a lesson naming the file being read still shows. In `isPlainHttpRead`, a header `Accept: <media type>` or `User-Agent: <up to 40 plain characters>` is allowed; any other header (Authorization, Cookie) or a value with `$`, quotes or parentheses is not. A health URL may have up to three prefix segments before `health`, `healthz`, `healthcheck`, `_health`, `readyz` or `livez` (or `health/ready|live|liveness|readiness`); each prefix segment must be a short lowercase word (2-20 letters and hyphens) or `v1`-style, so a random or long segment that could carry a secret out in the URL is rejected. Query strings, `@`, `$`, pipes to non-readers and all write flags still disqualify.

### 4. Never prune a person's feedback (`scripts/feedback-loop.js`)

When `shouldPrune` is true, `pruned` is set only if the capture's `reviewOrigin` is `automated` or `imported`. For `human` and the default `unverified` (an MCP capture carries no origin), the record is kept and gets `contradictionFlag: 'high_entropy_contradiction'` and `keptReason: 'human_feedback_never_pruned'`. The flag is stored in `memory-log.jsonl` and returned in the capture result's `memoryRecord`; it is not promoted differently from any other kept record (the contradiction is a review signal, not a veto). No surface lists flagged records yet and records pruned before this change are not restored: both are follow-ups, recorded below. The Bayesian update itself is unchanged. `reviewOrigin` is set by the caller of `captureFeedback` (the CLI and MCP tool pass `human` for typed thumbs, `automated` for agent-made feedback, `imported` for bulk imports); when absent it is `unverified`.

### 5. Field-report replay suite and release gate

`tests/fixtures/field-reports/sessions.json` holds sessions (tool calls and "thumbs down" events; each step has an expected decision and patterns the hook's `additionalContext` must or must not match; `{i}` in an input makes repeats distinct). `tests/field-report-regression.test.js` replays each through the real `gate-check` and `hook-auto-capture` commands in default mode and checks three invariants:

1. A call that runs never gets a message that claims a block (`is held`, `held until`, `refused`, `do not retry`, `route around`, `until the person says`), and every `thumbs-down-hold` advisory says "advice, not a block". A separate test confirms the hard-block text still says the call is held.
2. Probe-storm: no `[GATE:probe-storm]` line in sessions of reads and own advisories; `observe` returns nothing for own advisories; a positive control proves eight distinct trips of real guards, reads included, still storm.
3. Feedback: human, unverified and automated captures with a high-entropy contradiction: the first two are kept and flagged, only automated is pruned.

Further tests cover the egress classifier (including rejected long segments and header injection) and lessons on reads. The helper fails a step when the hook prints nothing, so a timeout cannot read as "allow". New reports are added by appending to the JSON file; a change to a fixture's expectations is reviewed like code. `npm run test:field-reports` runs it; it is part of `npm test`, and `publish-npm.yml` runs it in the existing "Run release safety checks" step before `npm pack` and the publish step. The workflow also triggers on direct pushes to `main`, so a red suite stops npm publication, not the merge itself.

## Alternatives

- **Rewrite the refusal text at warn time with a regex** (strip "held"/"refused"). Rejected: brittle, and a new refusal phrase would pass unnoticed. A per-gate advisory text states the real behaviour explicitly.
- **Keep counting own advisories but raise the probe-storm threshold.** Rejected: the signal would still be polluted and a larger incident would still trip it.
- **Prune only when the thumb is not human, decided by a new field.** Rejected: MCP captures have no origin; only an explicit `automated`/`imported` origin is a safe signal to prune.
- **Add the suite to CI only.** Rejected: CI can be bypassed by direct push to `main`, and publishing runs from the publish workflow, so the suite must run there.
- **Record live production sessions as fixtures.** Rejected for now: real transcripts contain private data; synthetic fixtures cover the reported behaviour.

## Files

- `scripts/send-gate.js` (advisory text on both holds)
- `scripts/gates-engine.js` (`warnOnlyResult`, `isPlainHttpRead`)
- `scripts/probe-storm-gate.js` (own advisories and reads)
- `scripts/action-lesson-filter.js` and `scripts/lesson-hook-relevance.js` (terms-only lessons on reads)
- `scripts/feedback-loop.js` (never prune human feedback)
- `tests/field-report-regression.test.js`, `tests/fixtures/field-reports/sessions.json` (new)
- `package.json` (`test:field-reports`, added to `test`)
- `.github/workflows/publish-npm.yml` (runs the suite before publish)
- `.changeset/field-report-fixes-dec7.md` (patch release note)

## Detailed Implementation Plan

1. Edit `send-gate.js` and `gates-engine.js` (advisory text, `warnOnlyResult`).
2. Edit `probe-storm-gate.js`: add `isOwnAdvisory` and filter own advisories in `fireGates`; export it.
3. Edit `action-lesson-filter.js` and `isPlainHttpRead`.
4. Edit `feedback-loop.js` at the `shouldPrune` branch.
5. Add the fixture and test file; add the npm script and the workflow step.
6. Run `node --test tests/field-report-regression.test.js`; confirm each case fails on the base commit and passes now; run the existing gate, probe-storm, egress and feedback tests.
7. Ship through `/ship` with `Design-Doc:` in the PR body; after merge, release with a changeset version PR; confirm the published version on npm and on Igor's Mac.

## Accepted trade-offs and follow-ups

- Records already pruned in people's logs are not restored; an un-prune command and a listing of `contradictionFlag` records are follow-ups.
- Egress: a health URL on any host with up to three short plain prefix segments is treated as a read. That is a small exfiltration channel (a few short words in the path); it is accepted because that is the shape of a real health check and the segments cannot hold a random secret.
- `observe` still counts some reads that trip a real guard; that is the intended recon signal.
- Direct pushes to `main` can merge with a red suite; only publishing is gated.

Risks: the advisory text is a promise about behaviour, so it must change if holds become blocking by default (the hard-block path keeps its refusal text, and the suite runs the default path only); a read-only call now shows only lessons sharing a file or command term, so a loosely related lesson about a read is not shown (accepted; tested both ways); own-advisory prefixes could hide a future real guard whose id starts with one of them (accepted: they are learned or messaging gates, and the test pins `lessons-learned-exfil` as counted).
