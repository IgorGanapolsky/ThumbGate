---
"thumbgate": patch
---

Close shell bypasses in `self-protect-kiro-hooks` (`scripts/kiro-hook-gate.js`) involving variable traversal (`$K/..`), quote/ANSI-C splitting, `env -C` / `--chdir`, `for`/`while` loops, heredoc/inline runners (`sh<<<`, `python3 <<`, `awk -i`, `curl -o`), and `xargs` placeholders, and harden the `tg-sec-dns-exfiltration` gateway-ping allowlist (`scripts/security-baseline.js`) against `+=`, `[idx]=`, `printf -v`, arithmetic/nameref reassignments, `grep`/`sed`/`cut`/`head`/`tr` bypasses (`sed` RHS escapes, `tr` octal escapes), positive `awk` clause allowlisting, and case-insensitive domain checks (`hasUnescapedDomain`).
