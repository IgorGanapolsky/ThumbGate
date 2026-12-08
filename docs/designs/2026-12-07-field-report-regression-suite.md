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

`fireGates` drops *own advisories*: gate ids starting with `auto-`, `learned-`, `lesson-`, `thumbs-down-`, `send-` (or exactly `thumbs-down`); `repeat-after-deny` still counts, since retrying a denied call is the probing pattern. A call whose only fires are own advisories records nothing. Real guards (for example `cloud-metadata-ssrf`) still count, and so do reads that trip them: in default mode almost every gate only warns, so skipping "read-only" calls would drop the reconnaissance signal the gate exists for (Perplexity's attacker mostly read). The threshold (8 distinct calls across 2 gates in 10 minutes) is unchanged.

### 3. Attribution and egress (`scripts/action-lesson-filter.js`, `scripts/lesson-hook-relevance.js`, `scripts/gates-engine.js`)

For a read-only call, `fitsAction` passes `termsOnly` to `lessonSharesAction`: a lesson shows only if it shares a file path or command term with the call, not merely two loose words. So `cd /tmp` and `gh api` reads stop drawing unrelated lessons, while a lesson naming the file being read still shows. In `isPlainHttpRead`, only two headers are allowed, each from a fixed shape: `Accept:` one of `application/json`, `text/plain`, `text/html`, `application/xml`, `*/*`; `User-Agent:` a single product token such as `curl/8.4.0` (`name/digits.dots`). Any other header or value (free text, Authorization, Cookie, `$`, quotes) makes the call not-plain. A health URL may have up to three prefix segments before `health`, `healthz`, `healthcheck`, `_health`, `readyz` or `livez` (or `health/ready|live|liveness|readiness`); each prefix segment must be a short lowercase word (2-20 letters and hyphens) or `v1`-style. Random-looking, long, digit-bearing or uppercase segments are rejected. Query strings, `@`, `$`, pipes to non-readers and all write flags still disqualify.

### 4. Never prune a person's feedback (`scripts/feedback-loop.js`)

When `shouldPrune` is true, `pruned` is set only if the capture's `reviewOrigin` is `imported` (bulk imports). For `human`, `automated` and `unverified` the record is kept and gets `contradictionFlag: 'high_entropy_contradiction'` and `keptReason: 'human_feedback_never_pruned'`. The flag is stored in `memory-log.jsonl` and returned in the capture result's `memoryRecord`; it is not promoted differently from any other kept record (the contradiction is a review signal, not a veto). No surface lists flagged records yet and records pruned before this change are not restored: both are follow-ups, recorded below. The Bayesian update itself is unchanged. `reviewOrigin` is set by the caller: the MCP server marks a capture `human` only when it carries the `user-prompt-thumbs` tag or the owner relayed it, `imported` when requested, and otherwise `automated`; direct callers and hosted sync may leave it `unverified`. An agent that relays a person's thumbs-down through MCP without the tag is therefore `automated`, which is the reported symptom, so the rule below prunes nothing but `imported`.

### 5. Field-report replay suite and release gate

`tests/fixtures/field-reports/sessions.json` holds sessions (tool calls and "thumbs down" events; each step has an expected decision and patterns the hook's `additionalContext` must or must not match; `{i}` in an input makes repeats distinct). Each step has `tool` and `input` (a tool call) or `thumbsDown: true` (runs `hook-auto-capture` with the prompt "thumbs down"), `expect` (`allow` or `deny`), optional `contextMatches` / `contextForbids` (regexes on the hook's `additionalContext`) and optional `repeat`. The three sessions are `2026-12-07-held-but-not-held` (action hold, then reads, health curls and 12 distinct reads), `2026-12-07-post-hold-wording` (chat post hold) and `2026-12-01-ordinary-work-never-denied` (ordinary commands, never denied). Each session runs in a temp `HOME` and `THUMBGATE_FEEDBACK_DIR`, with strict mode, hard-block, send-gate, probe-storm and warn-budget env vars unset, the outbound-send evidence gate satisfied through `gate-satisfy.js`, and one fixed `session_id`. `tests/field-report-regression.test.js` replays each through the real `gate-check` and `hook-auto-capture` commands in default mode and checks three invariants:

1. A call that runs never gets a message that claims a block (the exact regex in the test: `is held`, `are held`, `held until`, `refused until`, `are refused`, `is refused`, `refused`, `blocked` (unless "not blocked"), `denied`, `will not run`, `cannot proceed`, `until the person says`, `do not retry`, `route around`, `do not switch to another chat`), and every `thumbs-down-hold` advisory says "advice, not a block". A separate test confirms the hard-block text still says the call is held.
2. Probe-storm: no `[GATE:probe-storm]` line in sessions of reads and own advisories; `observe` returns nothing for own advisories; a unit-level positive control (at `observe`, not through the hook) proves eight distinct trips of real guards, reads included, still storm.
3. Feedback: a seeded prior memory (`bayesian` prior 0.1, uncertainty 0.9, 5 observations, in `memory-log.jsonl`) makes the next capture a high-entropy contradiction: human, unverified and automated captures are kept and flagged; only imported is pruned.

Further tests cover the egress classifier (including rejected long segments and header injection) and lessons on reads. The helper fails a step when the hook prints nothing, so a timeout cannot read as "allow". New reports are added by appending to the JSON file; a change to a fixture's expectations is reviewed like code. `npm run test:field-reports` runs it; it is part of `npm test`, and `publish-npm.yml` runs it in the existing "Run release safety checks" step before `npm pack` and the publish step. The publish workflow runs on pushes to `main` that change `package.json`, `package-lock.json`, `server.json` or the workflow, and on release and manual dispatch, so a red suite stops npm publication, not the merge itself.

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
4. Edit `feedback-loop.js` at the `shouldPrune` branch (prune only `imported`).
5. Add the fixture and test file; add the npm script and the workflow step.
6. Run `node --test tests/field-report-regression.test.js`; confirm each case fails on the base commit and passes now; run the existing gate, probe-storm, egress and feedback tests.
7. Ship through `/ship` with `Design-Doc:` in the PR body; after merge, release with a changeset version PR; confirm the published version on npm and on Igor's Mac.

## Accepted trade-offs and follow-ups

- Records already pruned in people's logs are not restored; an un-prune command and a listing of `contradictionFlag` records are follow-ups.
- Egress: a health URL on any host with up to three short plain prefix segments is treated as a read. That is a small exfiltration channel (a few short words in the path); it is accepted because that is the shape of a real health check. The bound is up to about 60 lowercase letters per request to any host, enough for a secret encoded as lowercase text; header values are a fixed allowlist and add nothing.
- `observe` still counts some reads that trip a real guard; that is the intended recon signal.
- Direct pushes to `main` can merge with a red suite; only publishing is gated.

Risks: the advisory text is a promise about behaviour, so it must change if holds become blocking by default (the hard-block path keeps its refusal text, and the suite runs the default path only); a read-only call now shows only lessons sharing a file or command term, so a loosely related lesson about a read is not shown (accepted; tested both ways); own-advisory prefixes could hide a future real guard whose id starts with one of them (accepted: they are learned or messaging gates, and the test pins `lessons-learned-exfil` as counted).

<!-- design-review
verdict: GO
doc_sha256: 29c62e2d6cef5acf0e40f72b5a59cedfc29d66fd9a8fd3dc9c0d8f261da70fab
author_run: session_01XTbxEWWNtyScBL9Qf4GoFF
stamped_at: 2026-12-08T00:49:20Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-07-field-report-regression-suite/comprehension.md
report_sha256 comprehension: 760afb539de2e69d8cd09d4bf0b83b2fa6226e0ca2d3e6656a898511e8bf5543
review adversarial: docs/designs/reviews/2026-12-07-field-report-regression-suite/adversarial.md
report_sha256 adversarial: 12ad7c769ac95a67d47e446aa79755fef0dfdb7f9869d3aa0199b7a979a213d3
review readiness: docs/designs/reviews/2026-12-07-field-report-regression-suite/readiness.md
report_sha256 readiness: 5451a98adfa02ebee9c4a5c0e6e5af6c770dd2e283f69fecc27ed39babf579c7
-->
