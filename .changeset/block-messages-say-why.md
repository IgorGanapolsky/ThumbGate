---
"thumbgate": patch
---

Hard-block messages now say why the command is refused and what to do instead (force push, rm -rf, and the self-protect gates for config, env, hooks and kill). A new contract test fails if a default hard block ships without both.
