# Severity-aware blocking: critical mistakes block at the first thumbs-down

Status: draft for review (follow-up to docs/designs/2026-12-02-risk-tolerance-register.md and ThumbGate#5609; coordinator for Igor, 2 Dec 2026: "go ahead with the real block for the most serious mistakes, through design review")

## Problem

`config/risk-tolerance.json` declares that a critical mistake class needs a blocking control after 1 uncovered thumbs-down, a high one after 2, and a moderate one after 3 (SaferAI criteria 2.1 and 2.2). Nothing enforces that. Since #5609, `thumbgate session-start` only *tells* the agent which classes are over tolerance.

The block itself comes from `scripts/lesson-to-check.js`. Every thumbs-down with a command gets a check in `lesson-checks.json`, and gates-engine loads it, warning by default. A check becomes blocking (`status: 'enabled'`) in only two ways:

1. A 30-day transcript backtest shows under 2% false blocks over 50 or more scanned calls.
2. The repeat rule: the same command key was thumbed down `REPEAT_BLOCK_MIN` (3) times, and no measured backtest says the pattern is noisy.

So a force push the person thumbed down once keeps running, with only a warning, until it has been thumbed down three times or a month of transcripts backs it up. That is the gap between the declared tolerance and what ThumbGate does.

## Plan

Make the repeat rule severity-aware. The count of thumbs-downs that earns a block becomes the declared tolerance for the command's severity, never more than `REPEAT_BLOCK_MIN`:

| Severity of the thumbed-down command | Thumbs-downs that earn a block |
| --- | --- |
| critical (for example `git push --force`, `rm -rf`, `git reset --hard`, `npm publish`) | 1 |
| high (for example `git push`, `gh pr merge`, `wrangler deploy`) | 2 |
| moderate (everything else) | 3, unchanged |

1. **Severity comes from the command only.** It uses the same anchored `commandPatterns` and the same head command the register uses: the first command of a chain after leading `cd <dir> &&` steps, cut to 500 characters. Tags never lower the threshold, because a tag can sit on a harmless command. That was review finding M2 on the register design. Tool-target checks (`toolNames`, no Bash command) and prose thumbs-downs keep the threshold of 3.
2. **Same safety as the repeat rule.** A severity-earned block is marked `promotedBy: 'severity'`. It uses every existing safeguard: the backtest veto (`measuredNoisy`), override demotion (2% of fires), re-backtest on every full run, the false-positive log, one block per pattern per store (`coveredBy`), and `thumbgate unblock`. The re-backtest that today runs only for `promotedBy === 'repeat'` also runs for `'severity'`.
3. **The way out is an acceptance, not a flag.** An unexpired acceptance in the tolerance files with `class: "command:<key>"` puts that key back on the threshold of 3. The key is the register's class key, `commandKey` of the command after its leading `cd` steps are stripped. The same 90-day cap and the owner, reason and expiry fields apply. `THUMBGATE_SEVERITY_BLOCK=0` turns the whole rule off for one machine, as `THUMBGATE_RISK_PAUSE=0` does for the notice.
4. **The message says why.** For example: "ThumbGate: `git push --force …` is a critical mistake class (config/risk-tolerance.json) and the person thumbed it down once, so it is blocked now. Do it another way, or ask them first."
5. **The register sees it.** No register change is needed. An enabled lesson check already covers a thumbs-down. After the next `lesson-to-check` run, which also happens on the capture fast path, a critical command class moves from over tolerance to controlled, and the session-start notice stops listing it.

## Alternatives

- **A PreToolUse block that reads the register's over-tolerance list.** Rejected. It would be a second blocking path with its own false-block risk, it is gate logic (`hooks/**`, `scripts/gates-engine.js`), and building the register reads every store, which is too slow for each tool call.
- **Block critical tag classes too.** Rejected. A prose mistake has no command to match, so the only block possible is a whole tool. Those classes stay a notice and need an acceptance or a claim or reply check.
- **Lower `REPEAT_BLOCK_MIN` to 1 for everything.** Rejected. It blocks moderate mistakes on a single thumbs-down, against Igor's few-false-positives rule.
- **Skip the backtest veto for critical commands.** Rejected. A pattern the person ran 50 times without complaint would block their normal work. The veto only needs 30 days of history, and if there is none, the block stands.

## Files

- scripts/lesson-to-check.js
- scripts/risk-register.js
- tests/lesson-to-check.test.js
- config/risk-tolerance.json
- docs/RISK_MANAGEMENT_SCORECARD.md
- .changeset/severity-aware-blocking.md
- docs/designs/2026-12-02-severity-aware-blocking.md
- docs/designs/reviews/2026-12-02-severity-aware-blocking/

None is in the design-review policy's gate-logic, release or billing lists. The review runs because the change makes new things block.

## Detailed Implementation Plan

- `risk-register.js`: export `commandSeverity(command, policy)`, which returns `'critical' | 'high' | 'moderate'` for `headCommand(command)` against `policy.severity.<level>.patterns`. Refactor `severityOf` to call it, with no behaviour change.
- `risk-register.js`: export `activeAcceptance(classKey, policy, now)`, the acceptance lookup `buildRegister` already does, including the 90-day cap. `buildRegister` calls it.
- `lesson-to-check.js`, in `runLessonToCheck`: if `env.THUMBGATE_SEVERITY_BLOCK !== '0'`, load the policy once with `loadTolerance({ env })`. Use a lazy `require('./risk-register')`, because risk-register already requires lesson-to-check lazily. If loading throws, fall back to no severity rule.
- New `blockThreshold(command, policy, now)`:
  - returns `REPEAT_BLOCK_MIN` when there is no command, no policy, or an active acceptance for `command:${commandKey(stripCdPrefix(command))}`;
  - otherwise returns `Math.min(REPEAT_BLOCK_MIN, Math.max(1, policy.tolerance[severity]))`.
- The promotion test becomes `repeats >= threshold`.
  - When `threshold < REPEAT_BLOCK_MIN` and `repeats < REPEAT_BLOCK_MIN`, `promotedBy` is `'severity'` and the message names the severity. Otherwise it stays `'repeat'`.
  - `summary.severityEnabled` counts these.
- The enabled-check branch re-backtests and demotes for `promotedBy` `'repeat'` or `'severity'`.
- `config/risk-tolerance.json` `$comment`: one sentence saying lesson-to-check uses the tolerance as the repeat threshold for command classes.
- Tests (node:test, temp stores, `calls: []` and `audit: []` for the fast path, and synthetic calls for the backtest):
  1. One thumbs-down on `git push --force origin main` enables a check with `promotedBy: 'severity'`.
  2. One on `git push origin x` (high) warns, and two enable it.
  3. One or two on `npm run build` warn, and three enable it with `promotedBy: 'repeat'`.
  4. A `secret` tag on `npm run build` does not lower the threshold.
  5. A noisy backtest (60 matching calls the person let through) keeps a critical check as a warning.
  6. Overrides demote a severity block and log it.
  7. An active acceptance for `command:git push --force` restores the threshold of 3, and an expired one does not.
  8. `THUMBGATE_SEVERITY_BLOCK=0` restores the threshold of 3.
  9. `git push --force-with-lease` is not critical.
  10. A leading `cd /repo &&` still finds the force push.

## Accepted trade-offs

- A first-time critical block has no backtest when transcripts are missing (cloud runs, a new machine). That is the point of the tolerance. The way out is `thumbgate unblock` (audited, 1-hour TTL), and an override past 2% demotes the check on the next run.
- The pattern is the drafted command-key pattern, so a critical block covers the same narrow family a repeat block would, not every force push. Broad force-push and `rm -rf` coverage already comes from the default hard-block gates.
