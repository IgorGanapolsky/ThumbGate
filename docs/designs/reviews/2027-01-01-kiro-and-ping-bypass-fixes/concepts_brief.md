# Concepts Brief: Close Kiro Self-Protect & Gateway-Ping Exfiltration Bypasses

- **Slug:** `2027-01-01-kiro-and-ping-bypass-fixes`
- **Linear:** `AGENT-5333`, `AGENT-5330`
- **Related PRs:** `#7280` (`4b2c6b4`), `#7281` (`5c7c2ce`)
- **Decisions & Assumptions (autonomous CEO/CTO resolution):**
  1. Preserve legitimate mutations of non-hook sibling directories under `~/.kiro/` (such as `~/.kiro/crew/token_signing.key`, `.kiro/steering/notes.md`, `.kiro/specs/plan.md`) while closing all path-indirection and indirect-execution bypasses that can mutate `.kiro/hooks` or parent `.kiro`.
  2. Preserve safe gateway `ping` diagnostics using `route`/`arp`/`ip route`/`netstat -rn`/`networksetup`/`ipconfig`/`scutil` while failing closed on indirect variable overwrites (`+=`, `printf -v`, `for`/`select`, `read`/`mapfile`/`readarray`, `eval`/`source`/namerefs), hidden filter file operands behind `-e`/`--expression`/`--regexp`, sed execution/file commands (`e`/`r`/`w`), and unsafe `awk` builtins (`getline`, `ENVIRON`, `system`, `SYMTAB`, `PROCINFO`, `ARGV`/`ARGC`/`FILENAME`).
  3. Keep both changes self-contained inside `scripts/kiro-hook-gate.js` and `scripts/security-baseline.js` with zero new runtime dependencies and linear-time parsing/scanning so CodeQL ReDoS and package-size constraints remain clean.
