---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-three-strikes-debugging-nudge-gaps.md
doc_sha256: af513ec8b2015ae317d0ab0ab073e25fbc75855b96bfd75cf39493215910381e
reviewer_run: fbbee8e94af0fd7520af7131035b18f3
verdict: GO
blockers: 0
---

## Adversarial Design Critique — Revision 12 (GO)

Audited against `vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md`, `scripts/three-strikes-gate.js`, and `tests/three-strikes-gate.test.js`. All required sections are complete and all 40 uncertain-disclaimer rejection cases, 31 genuine-diagnosis acceptance cases, 15 `normalizeCommand` cases, 19 `pipefail`-enabled cases, 97 shell-bypass cases, and 5 non-pipe cases trace cleanly against the specified regexes and linear scanners with zero regressions.

### Findings & Resolutions (0 Blockers, 3 Majors, 3 Nits)

1. **Major — `#` inside unquoted `${...}` parameter expansion (`stripShellQuotesAndComments`, `skipDollarSubshell`)**: In POSIX `sh`/`bash`/`zsh`, `#` inside `${X:- #}` is not a comment starter, whereas `atTokenBoundary = true` after `[ \t]` would swallow `}; set +o pipefail`. **Resolved in Revision 13**: Both scanners track `paramBraceDepth` (incrementing on unquoted `${`, decrementing on matching `}` when `> 0`, and suppressing `#` comment recognition while `paramBraceDepth > 0`).
2. **Major — `shopt` bare `-` operand and realistic `;` test case**: In bash, bare `-` terminates `shopt` flag scanning and is treated as an option operand (so `shopt -o -u - pipefail` still disables `pipefail`), and `shopt -o -s -- -x pipefail; npm test | tail -20` is more realistic than `&&`. **Resolved in Revision 13**: Guarded flag validation with `tok.startsWith('-') && tok.length > 1` so bare `-` terminates flag scanning without incrementing `i`, and updated the test case to `;`.
3. **Major — `set` fail-closed disabling for zsh option spellings (`set +o PIPE_FAIL`, `set -o nopipefail`)**: While enabling via `set -o` must remain strict (`opt === 'pipefail'`), zsh allows case-insensitive and `no`-prefixed disabling via `set`. **Resolved in Revision 13**: Kept enabling strict (`sign === '-' && !sawBareO && opt === 'pipefail'`) while disabling on `sign === '+' && /^pipe_?fail$/i.test(opt)` or `sign === '-' && /^no_?pipe_?fail$/i.test(opt)`.
4. **Nit — Bare `or` in `PRED_BOUNDARY`**: **Resolved in Revision 13** by restricting `or` to `or\s+(?:<UNCERTAIN_ADJ>|tbd)\b` so `unknown or unsupported flag --foo` and `unverified or self-signed TLS certificate` pass.
5. **Nit — Subjectless `isn't`/`wasn't <NEG_PRED>` in Group 1 and `not able to <UNABLE_VERBS>` in Group 4**: **Resolved in Revision 13** by adding both patterns cleanly.
6. **Nit — Trailing token boundary `(?=$|[\s;&|<>])` in `normalizeCommand` Step 2**: **Resolved in Revision 13** by appending `(?=$|[\s;&|<>])` to both Step 2 redirection regexes so `2>&10` and `>/dev/null.bak` are never partially stripped.
