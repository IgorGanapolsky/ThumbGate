---
"thumbgate": minor
---

New `thumbgate lesson-goldfish` (alias `goldfish`): the Goldfish check from Google's Elephant-Goldfish Model, applied to your lessons. A lesson is written in one session and read by the next one, which never saw the chat. Each lesson is read the way that fresh session reads it: does it stand on its own (not too thin, no "your last message" or "as I said", a known cause), does a thumbs-down carry a fix that is more than the mistake restated, and does it name anything a check could match (a file, command, URL, tool, PR number). Report only; nothing is edited. `--all` lists every flagged lesson, `--json` for scripts.
