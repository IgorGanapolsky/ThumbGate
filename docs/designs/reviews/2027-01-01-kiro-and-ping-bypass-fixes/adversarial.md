---
phase: adversarial
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: da8b67fd91d26337d65192f1eb9e7f81f02535fbd738fc6b7c482e3ddeb1b477
reviewer_run: b2e4ce73-b9cd-44aa-bed7-f19422f6bab7
verdict: GO
blockers: 0
round: 11
date: 2027-01-01
---

# Adversarial Design Review — Round 11 (`GO`)

- **Design Doc:** `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md`
- **Target Hash (`doc_sha256`):** `da8b67fd91d26337d65192f1eb9e7f81f02535fbd738fc6b7c482e3ddeb1b477`
- **Goldfish Critic Run:** `b2e4ce73-b9cd-44aa-bed7-f19422f6bab7`

## Round 11 Verdict & Resolved Bypass History (R1–R11)

Round 11 verified all Round 10 findings against `scripts/kiro-hook-gate.js` and `scripts/security-baseline.js` (0 remaining blockers, 0 polynomial ReDoS risks, complete alignment with `feature-spec-standard.md` and code symbols):

1. **Kiro Hook Gate (`scripts/kiro-hook-gate.js`) — R1 through R10 Bypasses Closed:**
   - **ANSI-C decoding & bounded escapes (`decodeAnsiCEscapes`):** Normalized `\xHH`, `\uXXXX`, `\Uxxxxxxxx`, octal, control/backslash escapes; clamped oversized `\U` code points above `0x10FFFF` (replacing with `\uFFFD` instead of `RangeError` DoS).
   - **Line continuations & tokenization (`stripLineContinuations`, `tokenizeShellWords`, `endsWithUnescapedDollar`):** Handles `inAnsiC`, `inSingle`, `inDouble` across `\\\r?\n` continuations (including `\$'...'` vs `$\<newline>'...'`) and unifies `$"..."` with `"..."`.
   - **Quoted/array Kiro assignments & parameter modifiers (`hasParamExpansionModifier`, `hasKiroVarAssignment`):** Linear-time character scanner handling scalar, `+=`, `[idx]=`, multiline `var=( ... )`, and quoted `)`/` ` inside arrays/strings without polynomial regex backtracking.
   - **Target indirection & brace/glob fail-closed (`hasUnescapedKiroTargetIndirection`):** Includes brace/subshell delimiters (`}`, `,`, `)`) and `.kiro/*` wildcards in `kiroAtBoundary` / `hasHooksOrBareKiro`; tracks `env -C`/`--chdir`, `cd`/`pushd`, `find -exec(dir)`, loops + `read`/`mapfile`/`readarray`/`printf -v`, `xargs` placeholders, and redirects across subshells/pipelines while preserving safe `.kiro/crew/*.key` deletes.

2. **Ping Exfiltration Gate (`scripts/security-baseline.js` `tg-sec-dns-exfiltration`) — R1 through R10 Bypasses Closed:**
   - **Nested traversal (`collectAllCmds`):** Bounded BFS over `pipelines` and `nested` (capped at `80` commands / `40` nested items).
   - **Filter safety (`isSafeSedScript`, `isSafeAwkProg`, `parseFilterArgs`):** Positive clause allowlist for `sed`; fail-closed AST/token blocking in `awk` (`getline`, `ENVIRON`, `system`, `SYMTAB`, `PROCINFO`, `ARGV`, `ARGC`, `FILENAME`, `close`, `@load`, `@include`, `/dev/`, `>`, single `|` outside `||`); strict option/positional flag parsing rejecting file operands behind `-e`/`--expression`/`--regexp`/`--source` and `gawk -W`, while allowing `default\.gw`.
   - **Wrapper & variable provenance (`commandHeadAfterPrefixes`, `writesTargetVar`, `hasParamExpansionAssign`, `safeGwSub`, `gwVarOk`):** Handles `do`, `--`, `command`/`builtin`/`time`, `exec -c/-l/-a`, nested subscripts, `unset`, `let`, `((`, `$[`, `eval`, `source`, `.`, `-n` namerefs, and balanced-bracket `${v[...]:=...}` assignments.

## Final Assessment

Blockers: 0
Verdict: GO
