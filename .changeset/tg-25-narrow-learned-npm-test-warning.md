---
"thumbgate": patch
---

Narrow learned `auto-promote` command-family patterns (`fromToolCall: true`) on `Bash` so a recorded executable prefix (such as `npm test`) matches at a program boundary (`(?<![\w.-])`) instead of firing as a substring inside another tool name (such as `pnpm test` or `my-npm test`), while preserving user-written regexes and cross-runner `npm run` / `pnpm run` script families.
