# Decision record: one thumbs-down from the person on a command blocks its next run (2026-12-01)

Format: observation → explanation → intervention → result → revised rule.
Decided by: Claude, under the owner's standing orders below. Design: [docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md](../designs/2026-12-01-as-user-sends-and-honest-repeats.md).

## Owner's words that this record acts on (1 Dec 2026, project chat)

- Earlier that day, in the spec that cut default blocking back to catastrophic commands (#5424): "you should not be blocked". That covered thumbs-down holds and learned rules, after Cursor's review found 6 false denials in 40 minutes.
- Later that day, in the Cursor review item 4 relayed to the thread: two identical thumbs-downs must create a block gate, and the next run of that command must be denied. #5513 built this.
- At 19:25 UTC, after the first measured score (35/100): "get to 100/100. never stop and wait for me to babysit" and "make all decisions yourself".

## 1. Observation

`thumbgate scorecard --json` on the owner's Mac, 1 Dec 2026 19:25 UTC, on thumbgate 1.63.0:

- Bar 1 (thumbed-down mistakes coming back within 30 days, target under 5%): `8/18 came back (44.4%), 8 attempts stopped, 11 not matchable ... ThumbGate stopped every try on 0 of 8`.
- Bar 3 (blocks the person overrode, target under 2%): `4/624 blocks overridden (0.6%)`.

## 2. Explanation

A learned rule warns, and a warned call runs, so the scorecard counts it as a repeat. Under #5513 the first repeat of a thumbed-down command still ran. A second thumbs-down was needed before the third run was refused.

## 3. Intervention

`HUMAN_BLOCK_THRESHOLD` goes from 2 to 1 (`scripts/auto-promote-gates.js`). Only thumbs the person typed count (`isCountedHumanFeedback`); guessed rows never do. The rule is regression-tested against past safe calls before it blocks, and `thumbgate unblock <gate>` still turns it into a timed, logged warning.

This narrows "you should not be blocked" rather than reversing it. Holds, and rules learned from the agent's own mistakes, still only warn. Only the exact command the person thumbed down is refused.

## 4. Result to check

Re-run `thumbgate scorecard` on the owner's Mac after the release, and again 7 and 30 days later. Read bar 1 only once 20 or more thumbed-down commands fall in its window. Success at day 30: bar 1 at or under 20%. Revert to two thumbs if, at day 30, bar 3 is above 2% and bar 1 is still at or above 30%.

## 5. Revised rule, and when to undo it

- If bar 3 goes above 2% while bar 1 has not improved, set the threshold back to 2. Record that in this file.
- The change can be undone by reverting it. Gates created by one thumbs-down keep `hardDeny: true` until they are unblocked or removed from `auto-promoted-gates.json`.

## 6. Revision, 4 Dec 2026: a thumbs-down is a note by default

A team's field report (4 Dec 2026) showed the refusal landing on the wrong call: after a thumbs-down, the hold refused the chat comment and the STAGE resend that the person then asked for. The fix the person wants next looks like the call they thumbed down.

- A rule learned from one thumbs-down still gets `hardDeny: true` and is still recorded, regression-tested and counted. By default it now warns (the lesson goes in the context) and does not refuse the call.
- `THUMBGATE_THUMBS_DOWN_BLOCKS=1` brings back the refusal from section 3. `THUMBGATE_STRICT_ENFORCEMENT=1` restores every deny, as before.
- Rules learned from thumbs-downs on claims (the Stop hook) are logged, not enforced, unless `THUMBGATE_LEARNED_CLAIM_RULES=block`.
- The default hard blocks do not change: self-protect, secret exfiltration and detection, force-push, and the other destructive commands in `DEFAULT_HARD_BLOCK_GATE_IDS`.

Result to check: bar 1 (repeat rate) on the same scorecard. If it rises above 30% while no false refusals are reported, consider turning `THUMBGATE_THUMBS_DOWN_BLOCKS` on by default for shell commands only. Regression fixtures: `tests/field-feedback-2026-12-04.test.js`.
