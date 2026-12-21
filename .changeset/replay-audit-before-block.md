---
"thumbgate": minor
---

Add an opt-in replay audit for learned rules (`THUMBGATE_REPLAY_AUDIT=1`, off by default). Before a rule learned from repeated thumbs-downs moves from warn to block, `scripts/rule-replay-auditor.js` replays it on events after the moment it was learned (later repeats of the mistake and later known-good actions), reports recall, precision, false-block rate and macro-F1, and has a separate pass re-run every row to confirm the numbers. Anything short of a confirmed pass keeps the rule at warn. A person's own typed thumbs-down keeps its one-thumb block. `node scripts/rule-replay-auditor.js` prints a read-only report for stored rules.
