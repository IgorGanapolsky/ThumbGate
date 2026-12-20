---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md
doc_sha256: d26348ea57350a27bb4870f9a1f34dde6395e7b8562e40dfe92e2a4a0afcf1ff
reviewer_run: a9c0262a-554a-484f-9dbb-d6d39dbe3ad3
verdict: GO
blockers: 0
---

# Implementation Readiness Review Report (`egm-implementation-readiness`)

* **Doc:** `docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md`
* **Commit:** `a47ff1c1e050c930c79748bfe242b4d288adfe80`
* **doc_sha256:** `d26348ea57350a27bb4870f9a1f34dde6395e7b8562e40dfe92e2a4a0afcf1ff`
* **Policy Verified:** `config/design-review-policy.json` (all 4 `requiredSections` present; `areas.gate-logic` covers `scripts/tdd-gate.js` via `scripts/*-gate.js` and `## Files` names the exact path)

## Readiness Checklist Assessment

1. **Architecture Clarity — PASS**
   * Exact six-file scope in `## Files` (`scripts/tdd-gate.js`, `scripts/skill-packs.js`, `docs/guides/anti-babysitting-gates.md`, `tests/tdd-gate.test.js`, `tests/metaclaw-features.test.js`, `.changeset/tg-13-tdd-gate-rule-pack.md`) matches `Non-Goals` and leaves `scripts/gates-engine.js`, `hooks/hooks.json`, `scripts/admin-override.js`, `bin/cli.js`, and `package.json` untouched.
   * Package/bundle ratchets (`tests/public-bundle-ratchet.test.js` `BASELINE_FILE_COUNT = 870`, `tests/public-core-boundary.test.js` `CEILING = 870`, `tests/package-boundary.test.js`) remain satisfied because `scripts/skill-packs.js` is already listed in `package.json:554` and `scripts/tdd-gate.js` stays repo-only alongside `scripts/three-strikes-gate.js`.
   * Zero-decision rule satisfied across `BUILTIN_PACKS['tdd-gate']` (`triggers: ['tdd']` avoids `matchSkillPacks` `>= 4`-char substring collisions at `scripts/skill-packs.js:55`), repo-root resolution (`outsideAnyRepo` + `resolveGitToplevelFast` + `git rev-parse --show-toplevel` fallback + dangling-symlink `existingRealPath`), POSIX lexer + `resolveBashRepoRoot` priority chain, and sticky `windowMinutes: 120` window.

2. **Interface Contracts — PASS**
   * **CLI & Hook Contract:** `node scripts/tdd-gate.js pre` and `node scripts/tdd-gate.js post` (`main(mode, options)`) match `scripts/three-strikes-gate.js`, emit JSON to stdout, and exit `0`.
   * **Payload Normalization:** Handles `MultiEdit` / `multi_edit` and `NotebookEdit` / `notebook_edit` pre-canonicalization before `canonicalizeToolCall` (`scripts/harness-tool-names.js`), and uses `firstNonEmptyString` across `[toolInput, rawToolInput]` (and `[item, rawItem, toolInput, rawToolInput]` for `MultiEdit.edits[]`) so empty canonical keys never shadow alias keys. `nonNoop` (`isChangedEditPayload`) is strictly restricted to `PostToolUse`.
   * **Config & Env Precedence:** Unambiguous precedence (`THUMBGATE_TDD_GATE` > `<root>/.thumbgate/tdd-gate.json` > `<root>/config/pr-discipline.json` with `(cfg.enabled === true || THUMBGATE_PR_DISCIPLINE === '1') && tddGate.enabled === true`), `THUMBGATE_TDD_MODE` (`warn`|`block`), `THUMBGATE_HOTFIX_BYPASS=1`, and `THUMBGATE_TDD_LEDGER_DIR` / `THUMBGATE_PR_LEDGER_DIR` / `THUMBGATE_FEEDBACK_DIR`.
   * **Override & Dashboard Wiring:** Non-tamper denies emit `[GATE:tdd-gate] ...` and pass canonicalized `overridePayload` (including `MultiEdit` `files: r.violatingPaths` with `command`/`cmd`/`file_path`/`path`/`url` stripped, and `NotebookEdit` / `Edit` / `Write` `file_path` populated) through `adminOverride.dashboard.applyPersonOverrides`. `isAdminOverrideActive(env)` accounts for `adminOverride.grantStorePath()` reading `process.env` directly vs custom `env`. `mode: 'warn'` and active `admin-overrides.json` grants emit `{ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }` with no `permissionDecision`.

3. **Security, Tamper & Fail-Open Safety — PASS**
   * Two-tier case-safe tamper guard (`darwin`/`win32` case-folded, recursive symlink resolution via `existingRealPath`) protects global runtime state (`tdd-*.json(.lock)`, `admin-overrides.json(.lock)`, `override-*.json`, `cache/project-identity.json`, `cache/platform-uuid`, `cache/machine-id`, `machine-id` in both `realFeedbackDir` and `adminOverride.dashboard.stateDir(env)`) before `!config.enabled` and `THUMBGATE_HOTFIX_BYPASS=1`, and protects repo configs (`<repo>/.thumbgate/tdd-gate.json`, `<repo>/config/pr-discipline.json`) when `config.enabled === true` before `THUMBGATE_HOTFIX_BYPASS=1`.
   * Any tamper hit forces `selfProtect: true` and emits `[GATE:self-protect-tdd-gate]`, which short-circuits `warn` mode, `THUMBGATE_HOTFIX_BYPASS=1`, `isAdminOverrideActive`, and `applyPersonOverrides`, and aligns with `isSelfProtectGate` (`scripts/admin-override.js:48-58`) and `refusalFor` (`scripts/unblock.js:54`).
   * Concurrency & GC: `withJsonStore(file, write => ...)` (`scripts/file-ledger-lock.js:136`) with 2 bounded retries (100ms) on `THUMBGATE_LEDGER_BUSY`; PostToolUse-only rotated GC uses `withFileLedgerLock(candidate + '.lock', ..., { waitForWriter: false })` after releasing the active lock, preserving `recoverStaleLock` and leaving corrupt JSON untouched.
   * `isInterrupted` runs before `PostToolUseFailure` (zero ledger I/O; never false-matches `"connection interrupted"` or `"worker received SIGTERM"`), exit `126`/`127` rejected, and unexpected ledger I/O errors fail open (`{}`).

4. **Testing & Verification Plan — PASS**
   * Concrete unit + CLI test matrix specified for `tests/tdd-gate.test.js` and `tests/metaclaw-features.test.js` (`BUILTIN_PACKS['tdd-gate']`, positive/negative `matchSkillPacks`, `installSkillPackRules('tdd-gate')`).
   * Standard verification commands (`node --test ...`, `node scripts/docs-reference-check.js`, `npm run eval:baseline`, `npm test`) are ready to execute without ambiguity.

5. **Rollback & Observability — PASS**
   * Opt-in by default; reversible via `THUMBGATE_TDD_GATE=0`, `THUMBGATE_HOTFIX_BYPASS=1`, `npx thumbgate unblock tdd-gate`, dashboard allow-once/disable, or hook removal.
   * Docs update in `docs/guides/anti-babysitting-gates.md` specifies `<!-- docs-ref-ignore -->` for `config/pr-discipline.json` so `scripts/docs-reference-check.js` stays green, and `.changeset/tg-13-tdd-gate-rule-pack.md` records the patch release note.

## Findings

### Blockers
None.

### Majors
None.

### Nits
1. **Step 3 regex alignment with CUJ 2 / Priority 1**: Include optional `--cwd(?:=|\s+)\S+` (`yarn`) and `--dir(?:=|\s+)\S+` (`pnpm`) in the Step 3 runner regex so `yarn --cwd=/tmp test` matches cleanly before Priority 1 extracts `--cwd`.
2. **Double-quote `\$` / `` \` `` escapes, finite GC timestamps, and case-insensitive `\.d\.ts$`**: Include in implementation cleanly.
3. **Explicit `expiresAt` / `at` timestamp representation in ledger schema**: Numeric epoch ms (`expiresAt = now + config.windowMinutes * 60_000`) and exported helper functions for direct unit testing alongside CLI stdin/stdout tests.

Verdict: GO
