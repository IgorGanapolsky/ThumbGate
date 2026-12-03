---
"thumbgate": minor
---

New warn-only check `probe-storm`: when one session's tool calls keep getting refused in a short window (an agent probing for a way past the guardrails, the pattern in Perplexity's write-up of an autonomous AI attacker), ThumbGate warns once with the count instead of letting the run grind on silently. See docs/designs/2026-12-03-probe-storm.md for the thresholds and how to turn it off.
