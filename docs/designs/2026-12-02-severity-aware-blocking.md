# Severity-aware blocking: critical mistakes block at the first thumbs-down

Status: revised after review round 1. Requested by Igor on 2 Dec 2026 ("get to 100/100 and A+" on the SaferAI self-assessment). The coordinator relayed the go-ahead the same day: "go ahead with the real block for the most serious mistakes, through design review". Follow-up to docs/designs/2026-12-02-risk-tolerance-register.md and ThumbGate#5609.

## Problem

`config/risk-tolerance.json` declares how many *uncovered* thumbs-downs a mistake class may have in a 30-day window before it needs a blocking control: 1 for critical, 2 for high, 3 for moderate (SaferAI criteria 2.1 "set a risk tolerance" and 2.2 "pair each risk indicator with a control"). In the register's words:

- a thumbs-down is **covered** when an enabled lesson check or a default hard-block gate (`config/gates/default.json`, action `block`) matches it;
- a class is **over tolerance** when its uncovered count reaches the threshold;
- a class is **controlled** when every thumbs-down in it is covered.

Nothing enforces the tolerance. Since #5609, `thumbgate session-start` only tells the agent which classes are over it.

Blocks come from `scripts/lesson-to-check.js`. Every thumbs-down with a command gets a check in `<feedbackDir>/lesson-checks.json`, and gates-engine loads it, warning by default. A check becomes blocking (`status: 'enabled'`) in two ways:

1. **Backtest.** A replay of 30 days of transcript calls shows false blocks under 2% over 50 or more scanned calls.
2. **Repeat rule.** The same command key was thumbed down `REPEAT_BLOCK_MIN` (3) times, and no measured backtest is noisy. `measuredNoisy` means: 50 or more scanned calls, at least one match, and 2% or more false blocks.

So a force push the person thumbed down once keeps running, with a warning, until it is thumbed down three times.

### The command key

`commandKey(command)` (scripts/proof-scorecard.js) takes the first command of a chain, lowercases it, and keeps up to 4 words. It stops at a quoted, `$`-prefixed or 60+ character word. It returns null for one word, and for two words when the command has more.

| Command | Key |
| --- | --- |
| `git push --force origin main` | `git push --force origin` |
| `git push origin main --force` | `git push origin main` |
| `cd /repo && git push --force` | `cd /repo` |
| `rm -rf dist` | `rm -rf dist` |

The check's pattern (`draftPattern`) matches the key's words at the start of a command, so it blocks exactly the key's family. Note row 2: the flag that made the command dangerous is not in its key. Note row 3: lesson-to-check keys a `cd`-prefixed command on the `cd` step.

## Plan

Make the repeat rule severity-aware, judged on the same text the block will cover.

1. **Severity of the family, not of the instance.** The severity is `commandSeverity(check.key)`: the key text matched against the critical and high command patterns that `loadTolerance` compiles from `commandPatterns`. The key is exactly what the drafted pattern blocks, so:
   - `git push --force origin` is critical;
   - `git push origin main` is high, even when the thumbed-down command ended in `--force`;
   - `cd /repo` is moderate.

   One thumbs-down can therefore never block the harmless form of a command (review B2) or every command run in a folder (review B1).
2. **Threshold.** `blockThreshold = min(REPEAT_BLOCK_MIN, tolerance[severity])`, with a floor of 1. If the tolerance is missing or not a number, it is `REPEAT_BLOCK_MIN`. In practice: critical 1, high 2, moderate 3, which is today's rule.
3. **Who may earn a severity block.** A lower threshold applies only when all of these hold. Otherwise the threshold is 3 and the check stays a normal repeat-rule check.
   1. **The thumbs-down recorded the command itself:** `toolInput.command`, `tool_input.command`, `command` or `failedCommand`. Not the `lastAction` fallback, which may be an unrelated earlier call, and not a command Clairic extracted from prose (review M2).
   2. **The key has at least 3 words.** A bare `git push` or `npm publish` key would block every use of the program (review M5).
   3. **No sibling has evidence against the pattern** (review M1). A sibling is a check in the same store with the same pattern. Disqualifying evidence is any of:
      - a sibling with `demotedAt`;
      - a sibling whose stored backtest is `measuredNoisy`;
      - a row for this pattern in `lesson-check-false-positives.jsonl`.
   4. **Counted thumbs-downs are recent.** Only thumbs-downs inside the policy's `windowDays` (30) count toward a severity threshold, as in the register (review M5). Older ones still count toward the repeat rule's 3, as today.
   5. **The rule is on, and there is no active acceptance for `command:<key>`.**
4. **Way out, and it works on existing blocks** (review M3).
   - **Acceptance.** An owned, unexpired acceptance turns a key off. It goes in `config/risk-tolerance.json` (repo) or `~/.thumbgate/risk-tolerance.json` (user):
     ```json
     "accepted": [{ "class": "command:git push --force origin", "reason": "release script force-pushes gh-pages", "owner": "IgorGanapolsky", "expires": "2027-01-31" }]
     ```
     The match is exact, per 4-word key, as in the register. More than 90 days ahead is ignored with a warning in `summary.warnings`.
   - **Switch.** `THUMBGATE_SEVERITY_BLOCK=0` turns the rule off on one machine.
   - **Release.** On every run, an enabled check with `promotedBy: 'severity'` whose count no longer reaches its current threshold goes back to warn. The reason is "severity block released: …". It is not demoted: no `demotedAt`, no sibling demotion and no false-positive row, because nothing showed it wrong.
5. **Same safety as the repeat rule.** (An *override* is an audit row where the person let a blocked call through with `thumbgate unblock`, or re-ran it and it was allowed; a *fire* is an audit row where the check blocked. `overridesSince` counts both since `enabledAt`.) A severity-earned block is `promotedBy: 'severity'`. The re-backtest and demotion branch that runs for `'repeat'` also runs for `'severity'`. The false-positive log row carries `promotedBy: 'severity'`. One block per pattern per store (`coveredBy`) and `thumbgate unblock` apply unchanged.
6. **Messages say why.**
   - The check message: "ThumbGate: `git push --force origin …` is a critical mistake (config/risk-tolerance.json) and the person thumbed it down once, so it is blocked now. Do it another way, or ask them first." The count is the real one ("twice" for high).
   - The capture note (`feedback-loop.js` `repeatEnforcementFor`) uses `blockThreshold` for the key instead of the fixed 3, so it no longer says "at 3 it becomes a block" for a high key.
7. **The register.** Register behaviour does not change; only two helpers are factored out of it for reuse. Once the check is enabled, the thumbs-down is covered, and the class moves from over tolerance to controlled.

### Cadence and rollout

- **When it runs.** `lesson-to-check` runs in two places:
  - the **capture fast path**: right after each thumbs-down, `feedback-loop.js` runs it with `calls: []` and `audit: []`, so there is no backtest and only count rules can enable;
  - the **daily self-improve cycle**, started detached by `session-start`, which runs the full backtest and override check.
- **How long an unbacked block can stand.** At most until the next daily cycle, or until a `thumbgate unblock` override is counted on that run.
- **Rollout.** Existing thumbs-downs count. On the first run after upgrade, a recorded critical command with a 3+ word key, thumbed down once in the last 30 days, becomes a block.

## Alternatives

- **A PreToolUse block that reads the register's over-tolerance list.** Rejected:
  - it is a second blocking path with its own false-block risk;
  - it is gate logic;
  - the register reads every store, which is too slow for each tool call.
- **Severity from the full head command.** Rejected: it judges a different string from the one the block covers (review B1, B2).
- **Fix lesson-to-check's `cd` keying in the same change.** Rejected for scope: it changes every existing check's id and key. Until then, `cd`-prefixed critical commands stay on the repeat rule.
- **Block critical tag classes.** Rejected: a prose mistake has no command to match.
- **`REPEAT_BLOCK_MIN = 1` for everything.** Rejected: it blocks moderate mistakes on one thumbs-down, against Igor's few-false-positives rule.

## Files

- scripts/lesson-to-check.js
- scripts/risk-register.js
- scripts/feedback-loop.js
- tests/lesson-to-check.test.js
- config/risk-tolerance.json
- docs/RISK_MANAGEMENT_SCORECARD.md
- .changeset/severity-aware-blocking.md
- docs/designs/2026-12-02-severity-aware-blocking.md
- docs/designs/reviews/2026-12-02-severity-aware-blocking/

None of these is in the design-review policy's gate-logic, release or billing lists. The review runs because the change makes new things block.

## Detailed Implementation Plan

- **`risk-register.js`**:
  - export `commandSeverity(text, policy)`, which tests `headCommand(text)` against `policy.severity.critical.patterns`, then `policy.severity.high.patterns`;
  - `severityOf` uses it, with no behaviour change;
  - export `activeAcceptance(classKey, policy, now, warnings)`, the lookup `buildRegister` does today, including the 90-day cap; `buildRegister` calls it.
- **`lesson-to-check.js` constants and helpers**:
  - `directCommand(down)`: `toolInput.command || tool_input.command || command || failedCommand`, as a trimmed string of 4+ characters, else null.
  - `severityPolicy(env)`: returns null when `THUMBGATE_SEVERITY_BLOCK === '0'`; otherwise a lazy `require('./risk-register').loadTolerance({ env })`, caught and returning null on error. It runs once per run.
  - `blockThreshold(key, policy, now, warnings)`: returns `{ threshold, severity }`. `REPEAT_BLOCK_MIN` and moderate when the policy is null, the key is null, the key has fewer than 3 words or starts with `tool:`, or an acceptance is active. Otherwise `min(REPEAT_BLOCK_MIN, max(1, Number(tolerance[severity]) || REPEAT_BLOCK_MIN))`.
  - `siblingEvidenceAgainst(data, check, falsePositives)`: true on any of the three signals in Plan item 3.3. Add `loadFalsePositives(dir)` if it does not exist.
  - `recentCount(key, downs, since)`: `repeatCount` restricted to downs with `at >= since`.
- **`runLessonToCheck`**:
  - Compute `policy` once.
  - Per thumbs-down:
    - `const sev = (command && directCommand(down)) ? blockThreshold(key, policy, now, summary.warnings) : { threshold: REPEAT_BLOCK_MIN, severity: 'moderate' }`;
    - `const eligible = sev.threshold < REPEAT_BLOCK_MIN && !siblingEvidenceAgainst(...)`;
    - `const recent = eligible ? recentCount(key, downs, now - policy.windowDays * DAY) : 0`.
  - **Not-enabled branch.** After the existing repeat rule fails, if `eligible && recent >= sev.threshold && !measuredNoisy(evidence)`, enable with `promotedBy = 'severity'`, set `summary.severityEnabled += 1`, and write the severity message.
  - **Enabled branch.**
    - If `promotedBy === 'severity'` and not (`eligible && recent >= sev.threshold`), set status `warn` with a release reason and `releasedAt`, without `demote()`.
    - Otherwise run the existing override and re-backtest logic for `'repeat'` or `'severity'`.
  - `logFalsePositive` already spreads `promotedBy`.
  - `summary.warnings` starts as `[]`.
- **`feedback-loop.js` `repeatEnforcementFor`**:
  - export `blockThresholdFor(key, { env, now })` from lesson-to-check;
  - the advice note reads "has N of T thumbs-downs; at T it becomes a block";
  - the live note says "(critical)" or "(high)" when `promotedBy === 'severity'`.
- **`docs/RISK_MANAGEMENT_SCORECARD.md`**: row "KRI/KCI pairs and pause commitment (2.2.3, 2.2.4)" cites the severity block as evidence and is re-scored.
- **`config/risk-tolerance.json`** `$comment`: one sentence saying lesson-to-check uses the tolerance as the block count for recorded commands whose key is in a severity family.
- **Tests** (node:test, temp stores, fast path `calls: []` and `audit: []` unless stated):
  1. One recorded `git push --force origin main` enables a check with `promotedBy: 'severity'` and key `git push --force origin`.
  2. **B2:** one `git push origin main --force` does not enable a block (key `git push origin main` is high: it warns at 1 and blocks at 2).
  3. **B1:** one `cd /repo && git push --force origin main` does not enable a block, and no enabled pattern matches `cd /repo && ls`.
  4. `npm run build` with tag `secret` warns at 1 and 2 and blocks at 3 (`promotedBy: 'repeat'`).
  5. **M2:** a critical command only in `lastAction`, or extracted by Clairic, does not earn a severity block.
  6. **M1:** a sibling with `demotedAt` on the same pattern stops a new severity block. So does a noisy backtest given through `calls`.
  7. **M3:**
     - an acceptance for `command:git push --force origin` releases an enabled severity block to warn, without `demotedAt`;
     - `THUMBGATE_SEVERITY_BLOCK=0` does the same;
     - an expired acceptance does not.
  8. **M5:** two high thumbs-downs 40 days apart do not block. A 2-word key (`npm publish`) does not severity-block.
  9. `git push --force-with-lease origin main` is not critical.
  10. Overrides demote a severity block, and the false-positive row has `promotedBy: 'severity'`.

## Accepted trade-offs

- **No backtest on first block.** A critical block from one thumbs-down has no backtest when transcripts are missing (cloud runs, a new machine). That is the declared tolerance. The ways out are `thumbgate unblock` (audited, 1-hour TTL), an acceptance, or the switch. Overrides past 2% demote the block on the next daily cycle.
- **Critical commands that never qualify** stay on the repeat rule and the session-start notice:
  - `cd`-prefixed commands;
  - commands whose dangerous flag falls after word 4;
  - quoted or `$` arguments (`psql -c "drop table …"` has no key);
  - `env FOO=1 …` prefixes, which the severity patterns do not strip.

  Broad force-push, `rm -rf`, reset and publish coverage already comes from the default hard-block gates.
- **Free-plan gate limit.** A severity block uses a learned-gate slot like any other lesson check. When the free plan's cap is full, the capture note says it is saved but not enforced (existing behaviour).
