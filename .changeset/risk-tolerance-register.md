---
"thumbgate": minor
---

New `thumbgate risk-register` (alias `tolerance`): a risk tolerance declared in advance, after SaferAI's Frontier Risk Management Tracker. Your thumbs-downs from the last 30 days are grouped into mistake classes (same command or same specific tag), rated by declared severity (`config/risk-tolerance.json`), and every class over its tolerance without a blocking check is listed with its feedback ids and next step. Critical needs a block after 1 thumbs-down, high after 2, moderate after 3. Coverage is judged per thumbs-down; lessons, warnings and linked tests do not count as blocks. `~/.thumbgate/risk-tolerance.json` can add tags and patterns, tighten (never loosen) a tolerance, and record an owned, expiring risk acceptance. `--strict` exits 2 while any class is over tolerance.
