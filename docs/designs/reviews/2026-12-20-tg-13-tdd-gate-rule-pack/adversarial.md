---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md
doc_sha256: d26348ea57350a27bb4870f9a1f34dde6395e7b8562e40dfe92e2a4a0afcf1ff
reviewer_run: 9e31a6dc-5ed7-4d03-a796-3ae5bb9fef53
verdict: GO
blockers: 0
---

# Adversarial Design Review Report (`egm-design`)

* **Doc:** `docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md`
* **Commit:** `a47ff1c1e050c930c79748bfe242b4d288adfe80`
* **doc_sha256:** `d26348ea57350a27bb4870f9a1f34dde6395e7b8562e40dfe92e2a4a0afcf1ff`

## Cross-Check Verification Summary

1. **Skill Packs & Substring Match Precision (`scripts/skill-packs.js`, `tests/metaclaw-features.test.js`)**: Verified. `matchSkillPacks()` (`scripts/skill-packs.js:43-65`) only performs bidirectional substring matching when `Math.min(queryToken.length, triggerToken.length) >= 4` (line 55). Using `triggers: ['tdd']` (length 3) prevents substring collisions on `'gate'`, `'green'`, `'test'`, or `'driven'` while preserving existing `BUILTIN_PACKS` assertions (`tests/metaclaw-features.test.js:104-122`) and RAG eval baselines (`scripts/eval-rag.js`, `scripts/eval-harness.js`).
2. **Packaging & Ratchets (`package.json`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`, `tests/package-boundary.test.js`)**: Verified. `scripts/skill-packs.js` is already listed in `package.json:554`. Existing standalone discipline gates (`scripts/three-strikes-gate.js`, `scripts/pr-discipline-gates.js`, `scripts/reply-discipline-gates.js`) are omitted from `package.json:files`, so keeping `scripts/tdd-gate.js` repo-only preserves `BASELINE_FILE_COUNT = 870` (`tests/public-bundle-ratchet.test.js:341`) and `CEILING = 870` (`tests/public-core-boundary.test.js:352`).
3. **Payload Normalization & Lossless Extraction (`scripts/harness-tool-names.js`)**: Verified. `TOOL_NAME_MAP` (`scripts/harness-tool-names.js:16-41`) lacks `multi_edit` and `notebook_edit`, and `canonicalizeToolInput` (`scripts/harness-tool-names.js:75`) skips alias keys (`path`, `filePath`, `target_file`, `diff`) when the canonical key exists even as `""`. Mapping `multi_edit`/`notebook_edit` pre-canonicalization and reading `firstNonEmptyString` across `[toolInput, rawToolInput]` (and `[item, rawItem, toolInput, rawToolInput]` for `MultiEdit.edits[]`) closes empty-canonical shadowing and preserves lossless `PreToolUse` evaluation while restricting `isChangedEditPayload` (`nonNoop`) strictly to `PostToolUse`.
4. **Repo Root & Project Identity Resolution (`scripts/project-identity.js`)**: Verified. `outsideAnyRepo()` (`scripts/project-identity.js:275-287`) and `resolveGitToplevelFast()` (`scripts/project-identity.js:291-323`) already short-circuit out-of-repo paths without spawning `git` and return `null` on bare repos (`looksLikeBareRepo`) or `.git` internal paths, cleanly falling back to `try/catch`-wrapped `git -C <existingDir> rev-parse --show-toplevel`. `existingRealPath` handles dangling symlinks with cycle/depth guards, and `resolveRepoRootForDir` isolates `loadConfig(targetRepoRoot)` per target repo.
5. **Tamper Protection & Override Contracts (`scripts/admin-override.js`, `scripts/unblock.js`)**: Verified.
   * Global runtime files (`realLedgerDir/tdd-*.json(.lock)`, `admin-overrides.json(.lock)`, `override-*.json`, `cache/project-identity.json`, `cache/platform-uuid`, `cache/machine-id`, `machine-id` across `realFeedbackDir` and `dashboardPage.stateDir(env)` at `scripts/admin-override.js:33-37,272-274,547`) are checked before per-repo `!config.enabled` and `THUMBGATE_HOTFIX_BYPASS=1`.
   * Repo configs (`<repo>/.thumbgate/tdd-gate.json`, `<repo>/config/pr-discipline.json`) are checked after `config.enabled === true` and before `THUMBGATE_HOTFIX_BYPASS=1`, case-folded on `darwin`/`win32`.
   * Tamper hits emit `[GATE:self-protect-tdd-gate]` and short-circuit `warn` mode, `isAdminOverrideActive`, and `applyPersonOverrides`; `isSelfProtectGate` (`scripts/admin-override.js:48-58`) and `refusalFor` (`scripts/unblock.js:45-58`) already treat `self-protect-*` as non-overridable.
   * Non-tamper `MultiEdit` overrides attach `files: r.violatingPaths` and strip `command`/`cmd`/`file_path`/`path`/`url` so `callOf()` (`scripts/admin-override.js:313-318`) hashes `files + edits`; `Edit`/`Write`/`NotebookEdit` populate non-empty `file_path` so alias-key calls align with `callOf()`; `isAdminOverrideActive(env)` respects custom `THUMBGATE_FEEDBACK_DIR` / `HOME` / `USERPROFILE` when `env !== process.env` (`adminOverride.grantStorePath()` at `scripts/admin-override.js:33-37` reads `process.env` directly).
6. **Locking & Rotated GC (`scripts/file-ledger-lock.js`)**: Verified. `withJsonStore(file, edit)` (`scripts/file-ledger-lock.js:136-146`) passes the `write` callback into `edit`, throws `THUMBGATE_LEDGER_BUSY` (`scripts/file-ledger-lock.js:132`), and `withFileLedgerLock(candidate + '.lock', ..., { waitForWriter: false })` (`scripts/file-ledger-lock.js:18-28,49-56`) skips busy live locks immediately while reclaiming crashed `.lock` dirs via `recoverStaleLock` (`scripts/file-ledger-lock.js:62-78`).
7. **POSIX Shell Parsing, Runner Flags & `resolveBashRepoRoot`**: Verified. Single-pass recursive lexer handles POSIX `'...'` (no backslash escape), `"..."` with nested `$(...)`/`\`...\`` quote isolation, depth-0 redirection/pipe tokens (`2>&1`, `&>`, `|&`, `<<<`, `<<`/`<<-`), whole-command depth-0 control-flow rejection, `failureMasked` propagation across `;`/`\n`/`||`/`|`/subshells/brace-groups/`sh -c`, `-n`/`--noexec` rejection, iterative `VAR=val` / `env` / `timeout` prefix stripping, package-manager-only `run <script>` stripping, Priority 1 target validation (`--rootDir`, `--dir`, `--cwd`, `--roots`, `--root`, `--prefix`, `--manifest-path`, and non-flag path tokens), Priority 2 `cd`/`env -C`, and Priority 3 `CLAUDE_PROJECT_DIR` ancestor-gated fallback.
8. **Docs & Policy Compliance (`docs/guides/anti-babysitting-gates.md`, `scripts/docs-reference-check.js`, `config/design-review-policy.json`)**: Verified. Matches `docs/guides/anti-babysitting-gates.md:13,20` (`<!-- docs-ref-ignore -->` for `config/pr-discipline.json`) and satisfies `config/design-review-policy.json` (`requiredSections` and `areas.gate-logic` coverage of `scripts/tdd-gate.js` in `## Files`).

## Findings

### Blockers
None.

### Majors
None.

### Nits
1. **Escaped `\$` and `` \` `` inside double-quoted strings (`docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md:148`)**: Also consuming `\$` and `` \` `` inside `"..."` avoids treating an escaped `\$` with an unbalanced `(` (e.g., `echo "\$(literal" && npm test`) as an unclosed command substitution (fails closed).
2. **`yarn --cwd` and `pnpm --dir` in Step 3 runner regex (`docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md:162`)**: Allowing optional `--cwd(?:=|\s+)\S+` (`yarn`) and `--dir(?:=|\s+)\S+` (`pnpm`) aligns Step 3 with `resolveBashRepoRoot`.
3. **Explicit `Number.isFinite` guard on `lastTestActivityAt` / `expiresAt` in GC (`docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md:175`)**: Match the `winMins` finite guard cleanly.
4. **Case-insensitive `\.d\.ts$` in `isSourceFile` (`docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md:142`)**: Use `/\.d\.ts$/i`.

Verdict: GO
