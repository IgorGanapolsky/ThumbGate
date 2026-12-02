---
"thumbgate": minor
---

`thumbgate lesson-goldfish --fresh-model` (opt-in) has a zero-context model read each lesson cold and say whether a new session could act on it, the real Goldfish from Google's Elephant-Goldfish Model. Dry run unless `--send`; lessons are redacted like `export-rules`, sent in batches of 40 to SubQ or any OpenAI-compatible endpoint (same setup as `rule-audit`), and the report shows where the model and the text check disagree. Report only.
