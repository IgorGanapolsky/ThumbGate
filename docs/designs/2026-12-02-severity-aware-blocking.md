# Severity-aware blocking: critical mistakes block at the first thumbs-down

Status: rev 3, after adversarial rounds 1 and 2 and readiness round 1. Requested by Igor on 2 Dec 2026 ("get to 100/100 and A+" on the SaferAI self-assessment). The coordinator relayed the go-ahead the same day: "go ahead with the real block for the most serious mistakes, through design review". Follow-up to docs/designs/2026-12-02-risk-tolerance-register.md and ThumbGate#5609.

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

## Goals and non-goals

Goals:

- A recorded **critical** command (force push, `rm -rf`, `git reset --hard`, `npm publish`, secret reads, SQL drops, money moves) blocks at the first thumbs-down. That is the declared critical tolerance of 1.
- The block covers exactly the family that was judged.
- The block cannot be earned by unrelated evidence.
- The owner can always turn it off with a recorded reason.

Non-goals:

- **High** classes stay on today's repeat rule (3), plus the session-start notice. Most high commands are the routine form of the program (`git push origin main`, `npx wrangler deploy`), and a thumbs-down on a push usually judges what was pushed (adversarial round 2, Major 2).
- No fix to lesson-to-check's `cd` keying.
- No tag-class blocking.
- No new PreToolUse path, and no gates-engine change.

## Plan

1. **Severity of the family, not of the instance.** Severity is `commandSeverity(check.key)`: the key text matched against the critical patterns that `loadTolerance` compiles from `commandPatterns`. The key is exactly what the drafted pattern blocks.
   - `git push --force origin` is critical.
   - `git push origin main` is not critical, even when the thumbed-down command ended in `--force`.
   - `cd /repo` is moderate.

   One thumbs-down can never block the harmless form of a command (round 1, B2) or every command in a folder (round 1, B1). Only `critical` takes the fast path. Every other severity keeps `REPEAT_BLOCK_MIN` (3).
2. **Threshold.** `min(REPEAT_BLOCK_MIN, tolerance.critical)`, with a floor of 1, and `REPEAT_BLOCK_MIN` if the value is missing or not a number. With the shipped config, that is 1.
3. **Qualifying thumbs-downs.** Only these count toward the critical threshold, both for the current thumbs-down and for the count (readiness M-3, round 2 Major 1):
   1. **The command comes from a direct field.** `directCommand(down)` is `toolInput.command`, `tool_input.command` or `command`. `failedCommand` also counts, unless the thumbs-down's text (`context`, `whatWentWrong` or `promptText`) is a claim complaint (`claim-gate-rules.isClaimComplaint`). The sync already drops `failedCommand` for claim complaints (claude-feedback-sync.js:314). Not the `lastAction` fallback, and not a command Clairic extracted (readiness B-1, round 1 M2).
   2. **The direct command's own key equals this check's key.** `commandKey(directCommand(d)) === key`.
   3. **It is recent.** `at` falls inside the policy's `windowDays` (30).
   4. **The key has at least 3 words** and is not a `tool:` key.
4. **No sibling evidence against the pattern** (round 1 M1). A sibling is another check in the *same store* with the same pattern; other stores are not consulted, which is intended. Sibling evidence is any of:
   - a sibling with `demotedAt`;
   - a sibling whose stored backtest is `measuredNoisy`;
   - a `lesson-check-false-positives.jsonl` row for this pattern from the last 90 days.

   The false-positive log is loaded once per store per run.
5. **Severity blocks are not demoted by overrides** (round 2 Major 3). `thumbgate unblock` still lets one call through for its TTL, and every override is audited. But the agent being blocked can unblock lesson gates, so one override must not end the block. These still apply:
   - A **measured noisy backtest** demotes the block, exactly as for repeat blocks. That evidence comes from the person's own let-through calls.
   - **`coveredBy`** still applies: one block per pattern per store.
6. **Ways out, owned by the person.** Both work on blocks that already exist.
   - **Acceptance.** An unexpired acceptance for `command:<key>` goes in `config/risk-tolerance.json` (repo) or `~/.thumbgate/risk-tolerance.json` (user). The match is exact per key, and at most 90 days ahead.
     ```json
     "accepted": [{ "class": "command:git push --force origin", "reason": "release script force-pushes gh-pages", "owner": "IgorGanapolsky", "expires": "2027-01-31" }]
     ```
   - **Switch.** `THUMBGATE_SEVERITY_BLOCK=0` on one machine.

   Both remove only the severity fast path. A key with 3 or more thumbs-downs still blocks under the repeat rule, as it does today (readiness M-2).
7. **Release.** A run with `release: true` (the default) releases an enabled check with `promotedBy: 'severity'` whose key has fewer than `REPEAT_BLOCK_MIN` thumbs-downs and no longer qualifies (acceptance, switch, window or sibling evidence). On release:
   - `status` becomes `'warn'`;
   - `releasedAt` is set, and `promotedBy` is deleted;
   - `reason` is `severity block released: <cause>`;
   - `message` becomes `ThumbGate lesson: the person thumbed down \`<key> …\` (severity block released: <cause>).`;
   - `summary.released` and `summary.changes` record it.

   It is not demoted: no `demotedAt`, no sibling change and no false-positive row. The capture fast path passes `release: false`. It loads one store, so its counts can be lower than the daily cycle's, and it must not undo a block the daily cycle made (readiness M-1).
8. **Stored fields.** Every check a run evaluates gets `severity` (`'critical'` or `'moderate'`) and `threshold` (the count that would block it). When enabled by this rule, it also gets `promotedBy: 'severity'`, `enabledAt`, and the message:

   > ThumbGate: \`<key> …\` is a critical mistake (config/risk-tolerance.json) and the person thumbed it down <once|twice|N times> in the last <windowDays> days, so it is blocked now. Do it another way, or ask them first.

   The count is the qualifying recent count.
9. **Capture note** (`feedback-loop.js` `repeatEnforcementFor`). It reads `threshold` and `promotedBy` from the stored checks for the key instead of recomputing them (readiness M-4):
   - advice: "has N of T thumbs-downs; at T it becomes a block", with T the smallest stored `threshold` greater than N, else 3;
   - live: adds "and it is a critical mistake" when `promotedBy === 'severity'`.
10. **The register.** Register behaviour does not change; `commandSeverity` and `activeAcceptance` are factored out of it. Once the check is enabled, the thumbs-down is covered, and a critical command class goes from over tolerance to controlled.

### Cadence, lifetime and rollout

- **When it runs.**
  - Capture fast path: right after a thumbs-down, with `calls: []`, `audit: []`, `release: false`. Count rules can enable; nothing is released or backtested.
  - Daily self-improve cycle, started detached by `session-start`: the full backtest, plus release.
- **Lifetime.** A severity block lasts until `windowDays` (30) after the latest qualifying thumbs-down. Then the daily cycle releases it, unless the repeat rule or a clean backtest holds it. This matches the register, where the class drops out of the window too. A block with no backtest evidence is not demoted by the daily cycle. It ends by window, acceptance, switch, or a measured noisy backtest.
- **Rollout.** Existing thumbs-downs count. On the first run after upgrade, every recorded critical command with a 3+ word key, thumbed down in the last 30 days with a qualifying field, becomes a block. The PR states how many that is on the maintainer's own stores, measured with a dry run (`apply: false`).

## Alternatives

- **A PreToolUse block that reads the register's over-tolerance list.** Rejected:
  - it is a second blocking path;
  - it is gate logic;
  - it is too slow for each tool call.
- **Severity from the full head command.** Rejected: it judges a different string from the one the block covers (round 1 B1, B2).
- **Include high at threshold 2.** Rejected for now (round 2 Major 2): it would block routine pushes and deploys after two thumbs-downs, with no backtest.
- **Let overrides demote severity blocks.** Rejected: the blocked agent can produce the override (round 2 Major 3).
- **Fix `cd` keying in this change.** Rejected for scope: it changes existing check ids.
- **Block critical tag classes.** Rejected: there is no command to match.

## Files

- scripts/lesson-to-check.js
- scripts/risk-register.js
- scripts/feedback-loop.js
- tests/severity-aware-blocking.test.js
- package.json
- config/risk-tolerance.json
- docs/RISK_MANAGEMENT_SCORECARD.md
- .changeset/severity-aware-blocking.md
- docs/designs/2026-12-02-severity-aware-blocking.md
- docs/designs/reviews/2026-12-02-severity-aware-blocking/

None of these is in the design-review policy's gate-logic, release or billing lists. The review runs because the change makes new things block. `feedback-loop.js` and `lesson-to-check.js` ship together in this one change (round 2 Nit 5).

## Detailed Implementation Plan

- **`risk-register.js`**:
  - `commandSeverity(text, policy)` returns `'critical' | 'high' | 'moderate'` for `headCommand(text)`. `severityOf` calls it on each command, with no behaviour change.
  - `activeAcceptance(classKey, policy, now, warnings)` is the existing lookup, with the 90-day cap; `buildRegister` calls it.
- **`lesson-to-check.js`**:
  - `directCommand(down)`, as in Plan 3.1.
  - `severityPolicy(env)`: null when `THUMBGATE_SEVERITY_BLOCK === '0'`; otherwise a lazy `require('./risk-register').loadTolerance({ env })`, or null on error. Called once per run.
  - `blockThreshold(key, policy, now, warnings)` returns `{ threshold, severity }`:
    - `{ 3, 'moderate' }` for no policy, a null key, a `tool:` key, a key of fewer than 3 words, or an active acceptance;
    - `{ min(3, max(1, tolerance.critical)), 'critical' }` when `commandSeverity(key)` is critical;
    - otherwise `{ 3, 'moderate' }`.
  - `qualifyingCount(key, downs, since)`: how many thumbs-downs satisfy Plan 3.1 to 3.3.
  - `siblingEvidenceAgainst(data, check, falsePositives, now)`, as in Plan 4.
  - `blockThresholdFor(key, opts)`: kept for callers that have only a key.
  - `runLessonToCheck({ ..., release = true })`:
    - `summary` gains `severityEnabled`, `released` and `warnings`. Warnings are deduped, and include `policy.warnings`.
    - Per check, compute `sev` once and store `check.severity` and `check.threshold`.
    - `qualifies = sev.threshold < 3 && !siblingEvidenceAgainst(...) && qualifyingCount(...) >= sev.threshold`.
    - **Enabled check with `promotedBy: 'severity'`:**
      - if `release && repeats < 3 && !qualifies`, release it (Plan 7);
      - else, if the re-backtest is `measuredNoisy`, demote it;
      - overrides are not counted.
    - **Enabled check otherwise:** unchanged.
    - **Not-enabled branch:** after the repeat rule, `else if (!measuredNoisy(evidence) && qualifies)`, enable with `promotedBy: 'severity'` and the message from Plan 8.
- **`feedback-loop.js`**:
  - the fast-path call adds `release: false`;
  - the advice and live notes follow Plan 9.
- **`config/risk-tolerance.json`** `$comment`: one sentence on the critical fast path.
- **`docs/RISK_MANAGEMENT_SCORECARD.md`**: row 2.2.3/2.2.4 becomes 75, with evidence "a recorded critical command blocks at the first thumbs-down (`tests/severity-aware-blocking.test.js`)". The overall score is recomputed.
- **`package.json`**: add the test to `test:feedback-reward`.
- **Changeset**: a minor bump with one paragraph.
- **Tests** (`tests/severity-aware-blocking.test.js`). Each uses a temp `HOME`/`USERPROFILE` and has no `THUMBGATE_SEVERITY_BLOCK`. Fast path is `calls: []` and `audit: []` unless stated.
  1. One `toolInput.command: git push --force origin main` enables `promotedBy: 'severity'` with key `git push --force origin`. Its pattern does not match `git push origin main`.
  2. One `git push origin main --force` does not block.
  3. One `cd /repo && git push --force origin main` does not block, and no block matches `cd /repo && ls`.
  4. `git push origin main` twice does not block; three times blocks with `promotedBy: 'repeat'`.
  5. Each of these does not severity-block:
     - a `lastAction`-only `git reset --hard origin/main`;
     - a `failedCommand` critical command whose `context` is a claim complaint;
     - one direct critical thumbs-down on another key plus a `lastAction` thumbs-down on this key.
  6. A demoted sibling on the same pattern, or a noisy backtest given through `calls`, stops it.
  7. Acceptances and the switch:
     - an expired acceptance changes nothing;
     - an active acceptance releases the block (warn, `releasedAt`, no `demotedAt`, no false-positive row, a warn message);
     - removing the acceptance re-enables it;
     - the switch releases it;
     - with 3 thumbs-downs and an acceptance, the key still blocks under `repeat`.
  8. A thumbs-down 45 days old does not block, and a 2-word key (`npm publish`) does not either.
  9. `--force-with-lease` does not block.
  10. Overrides in `audit` do not demote a severity block; a noisy backtest does, and its false-positive row has `promotedBy: 'severity'`.
  11. `release: false` never releases.
  12. A `failedCommand` critical command with a non-claim `context` blocks.

## Accepted trade-offs

- **First block without a backtest.** A critical block from one thumbs-down has no backtest when transcripts are missing. That is the declared tolerance. The ways out are an acceptance, the switch, `thumbgate unblock` per call, or the window.
- **Overrides are audited, not counted.** A wrong severity block that the person keeps overriding stays until window, acceptance, switch or backtest. In exchange, the agent cannot end a critical block by overriding it.
- **Commands that do not qualify** stay on the repeat rule and the session-start notice:
  - `cd`-prefixed commands;
  - commands whose dangerous flag falls after word 4;
  - quoted or `$` arguments (`psql -c "drop table …"` has no key);
  - refspec force pushes (`git push origin +main`);
  - `git -C <dir> push --force` (key `git -c <dir> push`).

  An `env FOO=1 git push --force …` thumbs-down keys and blocks as `git push --force origin`, but the drafted pattern is anchored after `^`, `[;&|]` or `sudo`, so it misses the `env`-prefixed form itself. Broad coverage of these comes from the default hard-block gates.
- **Free-plan gate limit.** A severity block uses a learned-gate slot like any other lesson check.

<!-- design-review
verdict: GO
doc_sha256: 79dcf75c6e6f55162da650b14e88559a468d00e176f692538e459e39484a88e8
author_run: session_01XTbxEWq6XrYCQfypPSsLBK
stamped_at: 2026-12-02T21:20:54Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-02-severity-aware-blocking/comprehension.md
report_sha256 comprehension: 11950b70876baf13b9a674a0980e868e7db1f4a1e5a5c965740c1136e98213d4
review adversarial: docs/designs/reviews/2026-12-02-severity-aware-blocking/adversarial.md
report_sha256 adversarial: f0084401df7d75d121487ca210ee19671adedd8e3a2004fa2fe9b9d677989b5d
review readiness: docs/designs/reviews/2026-12-02-severity-aware-blocking/readiness.md
report_sha256 readiness: a71736eebc001fa0baeddd8cd69f7388b4328d15290cee4afc57003a6afaa957
-->
