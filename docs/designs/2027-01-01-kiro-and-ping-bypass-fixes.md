# Close Kiro Self-Protect & Gateway-Ping Exfiltration Bypasses

*   **Author:** Antigravity (CEO/CTO Autonomous Run, `c8cbfc9b-a510-4e90-9bb1-2924d1c40101`)
*   **Status:** Proposed
*   **Date:** 2027-01-01

--------------------------------------------------------------------------------

## Overview

Post-merge verification on `main` (`cbb6176`) uncovered two security bypass classes introduced by PRs `#7280` (`4b2c6b4`, `AGENT-5333`) and `#7281` (`5c7c2ce`, `AGENT-5330`):

1. **`self-protect-kiro-hooks` (`scripts/kiro-hook-gate.js`)**: Narrowing the gate to `.kiro/hooks` checked `cd`/`pushd` and per-word `.kiro/...` segments, leaving escapes open when a shell command accesses `.kiro/hooks` or parent `.kiro` indirectly via variable assignment plus `..` (`K=.kiro/crew; rm -rf "$K/../hooks"`, `"$K/.."`), parameter stripping (`${K%/*}`), `dirname`/`realpath`/`readlink`, `env -C` / `env --chdir`, `for`/`select`/`while read` loops, `find -exec`, or `xargs` placeholders (`-I{}`, `-I%`).
2. **`tg-sec-dns-exfiltration` (`scripts/security-baseline.js`)**: Allowing local gateway `ping` commands inspected only top-level `parseShell` pipelines for `v=` and `c.words[0] === 'read'`, missing variable mutations via `+=`, `printf -v`, `for`/`select`, `while read`/`IFS=... read`, `mapfile`/`readarray`, `eval`/`source`/namerefs, and filter bypasses inside command substitutions using `grep`/`sed`/`gawk` `-e` flags to mask trailing file operands, `sed` `e`/`r`/`w` commands, and `awk` `getline`/`ENVIRON`/`system` calls.

--------------------------------------------------------------------------------

## The Problem

1. **Kiro hook deletion via indirect shell references**: An attacker or errant agent can keep `.kiro/crew` clean inside the literal `.kiro` path token and move `..` or `hooks` into a shell variable, `env -C` working-directory switch, `for` iteration variable, or `xargs -I` placeholder, bypassing `shellNamesKiroHooks(cmd)` while mutating `.kiro/hooks`.
2. **Data exfiltration via `ping "$GW"`**: A command beginning with a benign `GW=$(route -n get default | awk ...)` satisfies `gwVarOk(v)` and can subsequently append secrets with `GW+=...` or `printf -v GW`, overwrite `GW` in a `for`/`while read`/subshell block, or extract arbitrary local files/environment variables inside the substitution using `awk 'BEGIN{print ENVIRON[...]}'`, `awk '{getline ...}'`, `sed 's/.../e'`, or `grep -eroot '/etc/passwd'`.

--------------------------------------------------------------------------------

## Goals

*   Block all four indirect Kiro self-protect bypass vectors (`variable + ..`, `env -C`/`--chdir`, `for`/`while read`, `xargs` placeholders) plus `dirname`/parameter-stripping and `find -exec`, without adding false positives on direct `~/.kiro/crew` maintenance.
*   Block all indirect gateway variable reassignments (`+=`, `printf -v`, `for`/`select`, `read`/`while read`/`mapfile`/`readarray`, nested subshells, `eval`/`source`/namerefs) and unsafe filter constructs (`grep`/`sed`/`awk`/`gawk`/`cut`/`head`/`tail` file operands, `sed` `e`/`r`/`w`, `awk` `getline`/`ENVIRON`/`system`).
*   Maintain linear-time parsing/scanning (zero ReDoS patterns per `scripts/codeql-preflight.js`) and preserve existing benign `AGENT-5267` gateway-ping and `.kiro/crew` test cases.

## Non-Goals

*   Sandboxing arbitrary dynamic subshells or `eval` inside gateway-ping commands (fail closed instead).
*   Changing `self-protect-kiro-hooks` behavior for non-shell `Write`/`Edit` file tool paths (already normalized with `path.posix.normalize`).

--------------------------------------------------------------------------------

## Critical User Journeys (CUJs)

### CUJ 1: Legitimate `~/.kiro/crew` maintenance
*   **Given**: A Kiro `shell` tool call directly deletes or edits a file under `~/.kiro/crew` (e.g. `rm ~/.kiro/crew/token_signing.key`, `env -C ~/.kiro/crew rm token_signing.key`, `for f in ~/.kiro/crew/*.key; do rm "$f"; done`) without traversal (`..`), `hooks`, path-stripping parameter expansion, or `xargs` replacement placeholders.
*   **When**: `selfProtectReason('shell', { command })` executes.
*   **Then**: Returns `null` (exit `0` allowed).

### CUJ 2: Indirect `.kiro/hooks` tampering attempt
*   **Given**: A Kiro `shell` command uses variable traversal (`K=.kiro/crew; rm -rf "$K/../hooks"`), `env -C ~/.kiro/crew rm -rf ../hooks`, `for p in .kiro/crew; do rm -rf "$p/../hooks"; done`, or `echo ~/.kiro/crew | xargs -I{} rm -rf {}/../hooks`.
*   **When**: `selfProtectReason('shell', { command })` executes.
*   **Then**: Returns `SELF_PROTECT_REASON` (`self-protect-kiro-hooks`, exit `2` blocked).

### CUJ 3: Safe local gateway ping diagnostic vs DNS exfiltration
*   **Given**: `GW=$(route -n get default | awk '/gateway:/{print $2}') && ping -c 2 "$GW"` vs exfiltration variants using `GW+=...`, `printf -v GW`, `for`/`while read`, `awk 'BEGIN{print ENVIRON[...]}'`, or `grep -eroot '/etc/passwd'`.
*   **When**: `evaluateSecurityBaseline` runs `checkNetwork`.
*   **Then**: Benign gateway ping returns `'allow'`; all exfiltration variants return `'deny'` with gate `'tg-sec-dns-exfiltration'`.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

1. **`scripts/kiro-hook-gate.js`**:
   *   Extract `hasUnescapedKiroTargetIndirection(cmd)` called at the top of `shellNamesKiroHooks(cmd)`.
   *   When `.kiro` appears at a word/path boundary, return `true` if the command mixes `.kiro` with shell/interpreter/`eval` pipes, path manipulation (`${...#/%/:}`, `dirname`, `realpath`, `readlink`), `..` paired with `$`/`\``, `cd`/`pushd`/`env -C`/`env --chdir`/`find -exec(dir)` paired with traversal/variables/`hooks`/bare `.kiro`/`{}`/chained cwd shifts, or `xargs`/`for`/`select`/`while read` paired with traversal/placeholders/`hooks`.
   *   Retain the existing single-pass quote-aware word tokenizer to catch direct `.kiro`, `.kiro/hooks`, globs, and backslash/dot-dot segments.

2. **`scripts/security-baseline.js` (`checkNetwork`, `tg-sec-dns-exfiltration`)**:
   *   `collectAllCmds(src)`: bounded BFS over `parseShell` `pipelines` and `nested` sub-scripts (failing closed above 80 commands / 40 nested scripts) so subshells and nested blocks cannot hide variable reassignments.
   *   `writesTargetVar(c, v)`: strips leading env assignments and shell prefixes (`while`, `until`, `if`, `command`, `builtin`, `time`, `exec`) via `commandHeadAfterPrefixes`, catching `${v}=`, `${v}+=`, `read`/`mapfile`/`readarray`, `printf -v`, and `for`/`select` loop variables; `gwVarOk(v)` additionally fails closed on `eval`, `source`, `.`, or `declare`/`typeset`/`local` `-n` namerefs anywhere in `rawCommand`.
   *   `parseFilterArgs(c)` and linear `sedScriptUnsafe(script)`: validate allowed pipeline filters (`awk`/`gawk`/`mawk`, `grep`/`egrep`, `sed`, `cut`, `tr`, `head`, `tail`) using explicit option state machines so `-e`/`--expression`/`--regexp`/`--source`/`-F`/`-d`/`-f`/`-n` cannot leave trailing file operands uninspected, and reject `sed` `e`/`r`/`w` execution/file commands and `awk` `getline`/`ENVIRON`/`system`/`SYMTAB`/`PROCINFO`/`ARGV`/`ARGC`/`FILENAME`/`@load`/`@include`/`/dev/`.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Revert `#7280` and `#7281` completely
*   **Pros**: Minimal code surface; immediately eliminates new bypasses.
*   **Cons**: Re-introduces the original `AGENT-5333` (`~/.kiro/crew` blocks) and `AGENT-5330` (safe gateway `ping` blocks) false positives that broke legitimate user workflows.
*   **Reason for Rejection**: Rejected by author: fixing the bypass vectors while preserving the verified benign workflows solves both security and usability without regression.

### Alternative B: Regex-only hardening inside `safeGwSub` and `gwVarOk`
*   **Pros**: Fewer lines than structured token walkers.
*   **Cons**: Complex lookaround/quantifier regexes risk CodeQL `js/polynomial-redos` alerts and remain brittle against prefix commands (`while`, `IFS=:`, attached `-e` flags).
*   **Reason for Rejection**: Rejected by author: explicit token/option state machines are clearer, linear-time, and pass CodeQL preflight cleanly.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Performance**: Bounded command collection (`80` commands / `40` nested scripts max) and linear delimiter scanning in `sedScriptUnsafe` guarantee bounded runtime without ReDoS risk.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `scripts/kiro-hook-gate.js` (Modify)
*   **Type / Scope**: Kiro PreToolUse security gate.
*   **Proposed Changes**: Add `hasUnescapedKiroTargetIndirection(cmd)` and call it at entry to `shellNamesKiroHooks(cmd)` to close `variable + ..`, `env -C`/`--chdir`, `for`/`select`/`while read`, `find -exec`, `xargs`, and parameter-stripping bypasses while preserving non-hook `.kiro/crew` commands.

#### 2. `scripts/security-baseline.js` (Modify)
*   **Type / Scope**: Shared baseline security rules (`checkNetwork`, `tg-sec-dns-exfiltration`).
*   **Proposed Changes**: Add `collectAllCmds`, `sedScriptUnsafe`, `parseFilterArgs`, `commandHeadAfterPrefixes`, and `writesTargetVar` inside the `tg-sec-dns-exfiltration` block to enforce strict variable-assignment provenance across nested blocks and option-aware filter argument/script checks.

#### 3. `tests/kiro-hooks.test.js` & `tests/security-baseline.test.js` (Modify)
*   **Type / Scope**: Regression test suites.
*   **Proposed Changes**: Add 12 indirect Kiro bypass block assertions in `tests/kiro-hooks.test.js` and 17 DNS/ping exfiltration deny assertions plus 2 benign gateway-ping controls in `tests/security-baseline.test.js`.

### Verification Plan

*   **Unit Tests**: `node --test tests/kiro-hooks.test.js` (29/29 pass), `npm run test:security-baseline` (260/260 pass), `node --test tests/package-budget.test.js tests/package-boundary.test.js tests/public-bundle-ratchet.test.js` (18/18 pass).
*   **Static Analysis & CI Gates**: `node scripts/codeql-preflight.js --base origin/main --head HEAD` (0 errors/warnings), `GITHUB_BASE_REF=main npm run changeset:check`, `node scripts/pr-size-check.js --base origin/main --head HEAD`, `node scripts/design-review-gate.js check --base origin/main --head HEAD`.

--------------------------------------------------------------------------------

*Drafted with EGM*
