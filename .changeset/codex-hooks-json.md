---
"thumbgate": patch
---
Codex: the gate check now reads Codex's `apply_patch` file edits and judges each file, answers Codex only with what it acts on (a check that would ask you elsewhere refuses in Codex, which cannot ask), protects the hook files of a custom `CODEX_HOME`, and Codex hook commands call the installed ThumbGate launcher instead of the frozen npm package.
