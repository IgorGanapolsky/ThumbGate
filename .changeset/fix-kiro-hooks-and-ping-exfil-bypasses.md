---
"thumbgate": patch
---

Close shell bypasses in `self-protect-kiro-hooks` (`scripts/kiro-hook-gate.js`) involving variable traversal (`$K/..`), `env -C` / `--chdir`, `for` loops, and `xargs` placeholders, and harden the `tg-sec-dns-exfiltration` gateway-ping allowlist (`scripts/security-baseline.js`) against `+=`, `printf -v`, `for`/`read` reassignments, `grep`/`sed`/`cut`/`head` file operands, and `awk` `getline`/`ENVIRON`/`system` calls.
