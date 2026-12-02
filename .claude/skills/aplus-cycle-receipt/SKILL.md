---
name: aplus-cycle-receipt
description: Run one A+ Loop improvement cycle and produce a shareable receipt. Use when asked to run a cycle, record an outcome with evidence, or file a cycle receipt.
---
# A+ Cycle Receipt

- Pick one outcome with a check that measures it (a test, a benchmark, a probe, a live URL). No measurable check, no cycle.
- Record a baseline and cite its evidence source. For speed or size, measure a production build, keep the benchmark script in the repo, and run it more than once.
- Prove the check can fail before you trust it: introduce a real outcome violation in code that still builds (a wrong value, a dropped step, not a syntax error), confirm the check goes red because its assertion caught that violation, then restore it. A check that stays green on a broken outcome, or only fails because the build crashed, is not evidence.
- Set a stretch target well past the obvious fix (for example 10x, or "the floor"), so the cycle looks for the real bottleneck instead of stopping at the first easy 10%. Tie the target to an invariant that must not break (the tests stay green, the output stays the same).
- Identify the single most consequential gap.
- Make one bounded change.
- Recheck the same outcome with the same check. Have a reviewer that did not write the change (a fresh subagent or a different model) rerun the check itself instead of reading your numbers. If no independent rerun happened, label the receipt "self-checked only" and do not call the cycle verified.
- Write the receipt with the claim, source, change, recheck, and result. Report the best number you actually measured, even if it misses the stretch target, and list what you never verified.
- Run the checker for structure only. State plainly that the checker does not verify a grade end to end and that only metrics with an actual probe are machine-verified.
- Never invent a result or a number. If the outcome did not move, record that. Missing the stretch target is a normal result, not a failure to hide.
- Skip the stretch target for small, well-scoped fixes; ask for the bounded change directly.
- Then offer to file it with the share-a-cycle template: https://github.com/IgorGanapolsky/aplus-loop/issues/new?template=share-a-cycle.md
