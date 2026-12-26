---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-26-gate-precision-force-with-lease.md
doc_sha256: 35073c5a9e5f40d7bfde3f7eb3a4aa8c74ff641d1f9a6147a102363ec1bb0f98
reviewer_run: 43f25d25d6275dab67fdfcaaef280040
verdict: GO
blockers: 0
---

# Adversarial design review (design critic)

Audited against `vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md` and cross-checked against `scripts/gates-engine.js`, `scripts/security-baseline.js`, `config/gates/default.json`, `config/gates/profiles/shared-tree.json`, `bin/cli.js`, and `scripts/secret-fixture-tokens.js`.

## Progression of resolved Blockers across rounds 1–6

*   **Round 1 (`c33a067b...`, 6 Blockers):** Closed `${VAR:-default}` bypass, compound-command decoy bypasses via `simpleCommands()`, `HEAD`/`@` directory-context bypasses, `security-baseline.js` `-o` positional shift & `--branches`/prefix aliases, canonical-retry `-C` mismatch, and probe suite FP/doc-example traps.
*   **Round 2 (`02bd792c...`, 5 Blockers):** Removed `--exec`/`--receive-pack` RCE flags from allowlist, blocked Bash brace expansion `{+m,feature/}ain`, normalized `heads/main` and `remotes/origin/main` shorthand, caught `--force-w*`/`--force-i*` prefixes, and fixed `shared-tree-force-default-branch` anchoring and ordering.
*   **Round 3 (`bf918403...`, 3 Blockers):** Added `hasUnsafeGitPushGlobalOptions` and updated `GIT_GLOBAL_OPTION_AFTER_GIT`, scanned digit-mixed short clusters (`-4f`/`-4d`), and added unconditional dynamic pre-scan before `-o` skipping.
*   **Round 4 (`a877700a...`, 3 Blockers):** Fixed mid-token quoting + `--attr-source`/`--super-prefix`/`--no-advice`/`--no-lazy-fetch`, broadened short-cluster scanning (`-fo.bar`, `-do.bar`) and minimum Git flag abbreviations (`--e`, `--m`, `--b`, `--de`), and fixed `heads/` lookahead in `shared-tree-force-default-branch`.
*   **Round 5 (`5b036534...`, 1 Blocker):** Mandated sanitized `env` before `git init`/`git symbolic-ref` so exported `GIT_DIR` never rewrites a caller's real repo `HEAD`.
*   **Round 6 (`bb6c01bb...`, 1 Blocker):** Extended probe env prefix strip to `/^(?:THUMBGATE_|GIT_|BASH_FUNC_|CLAUDE_|CODEX_|RLHF_)/` so `CLAUDE_PROJECT_DIR` never breaks temp-dir isolation.

## Round 7 findings (`43f25d25d6275dab67fdfcaaef280040`, GO, 0 Blockers) and how each was resolved in Revision 8

No Blocker.

*   **Major 1 (`hasInvalidRemote` parity & `HOME`/`XDG_CONFIG_HOME` in `UNSAFE_GIT_PUSH_ENV_KEYS`):** Added `hasInvalidRemote = !remote || remote.startsWith('-') || /\s/.test(remote) || /^(?:ext|fd)::/i.test(remote)` directly to `parseGitPushArgs` (checked in both `isSafeFeatureForceWithLeasePush` and `checkGit`), and added `HOME` and `XDG_CONFIG_HOME` to `UNSAFE_GIT_PUSH_ENV_KEYS`.
*   **Major 2 (Shell separators in `GIT_GLOBAL_OPTION_AFTER_GIT` `<word>`):** Tightened the unquoted atom in `<word>` to `[^\s"'\\;|&]` so `git -C .;echo push --force` never merges across `;`/`&`/`|`.
*   **Nit 3 (`:` and `\x7f` in `hasInvalidGitRefChars`):** Included `:` and `[\x00-\x1f\x7f]` explicitly.
*   **Nit 4 (`--repo` allowlist surface):** Removed `--repo`/`--repo=*` from the safe-lease allowlist (marks `ambiguous = true` while still consuming its separate operand for `--delete` refspec indexing).
*   **Nit 5 (`try/finally` around `git init` & `n` guard in `checkGit`):** Wrapped `git init`/`git symbolic-ref` inside the `try/finally` cleanup block in `runPrecisionProbe` and guarded `n && Array.isArray(n.dyn)` / `n.wordVars` in `checkGit`.
