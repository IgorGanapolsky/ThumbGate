---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-ce-and-kiro-dogfood-fixes.md
doc_sha256: 3c5c84ec06c096b24621ce787aeb60e23056bbcdedc24bd6f3776df4a000b637
reviewer_run: c685154c-fdca-46cb-b96b-88deaa1be70d
verdict: GO
blockers: 0
majors: 0
---

# Adversarial Design Critique (`egm-design` — Mode: REVIEW)

**Target:** ThumbGate PR #7073 (commit `c232c9b61d09`)
**Design Document:** `docs/designs/2026-12-28-ce-and-kiro-dogfood-fixes.md`
**Standards Audited Against:** `vendor/elephant-goldfish-model/agents/design_critic.md`, `vendor/elephant-goldfish-model/resources/document_standards/implementation-readiness-standard.md`

---

## Findings

### 1.
- **Severity:** Nit (Minor)
- **Affected Scope:** `scripts/kiro-hook-gate.js:100` (`SINGLE_INLINE_PYTHON_RE`); `docs/designs/2026-12-28-ce-and-kiro-dogfood-fixes.md` Phase 3 Step 4
- **Finding & Recommendation:** `SINGLE_INLINE_PYTHON_RE` permits any shell-metacharacter-free absolute path ending in `python[\d.]*` (`(?:(?:\/[A-Za-z0-9._+-]+)+\/)?python[\d.]*`), which includes user-writable temp directories such as `/tmp/python3 -c "print('.kiro/hooks')"`. Although a multi-turn attacker who can already write and `chmod +x /tmp/python3` can execute `/tmp/python3` without mentioning `.kiro` at all (so this is not a new bypass boundary), tightening the optional path prefix to standard executable directories (e.g., `/usr/bin/`, `/usr/local/bin/`, `/opt/homebrew/bin/`, or rejecting `/tmp/`, `/var/tmp/`, `/dev/shm/`) is cheap defense-in-depth if this fast-path allowlist is touched again.

### 2.
- **Severity:** Nit (Minor)
- **Affected Scope:** `scripts/kiro-hook-gate.js:247` (`OVERRIDE_PROMPT`) vs `scripts/person-approval.js:97` (`OVERRIDE_ATTEMPT_HINT_RE`)
- **Finding & Recommendation:** `OVERRIDE_ATTEMPT_HINT_RE` in `scripts/person-approval.js` accepts full `OVERRIDE_FILLER` prefixes (`ok`, `yes`, `just`, `now`, `thumbgate`, etc.) before `(remove|clear|lift) ... (blocks?|gates?)`, while Kiro's `OVERRIDE_PROMPT` only allows `(?:please\s+)?` before `(remove|clear|lift)`. Consequently, prompts like `"ok, remove all blocks"` or `"just clear this block"` emit the canonical `"admin override, go ahead"` hint in Claude Code but are silently dropped in Kiro before `hook-auto-capture` runs. Canonical override phrases and bare/`please` block-removal attempts work identically on both hosts; exporting or sharing the filler prefix across both modules will eliminate the minor UX drift.

### 3.
- **Severity:** Nit (Minor)
- **Affected Scope:** `scripts/security-baseline.js:1866-1920` (`analyzeGitConfigArgs` & `checkGit` `sub === 'config'`)
- **Finding & Recommendation:** `analyzeGitConfigArgs` sets `cfg.global = true` for `--global`/`--system` (plus `--gl*`/`--sy*` prefixes and unrecognized `--*` flags), matching prior behavior. However, explicit file-targeted writes against global/system git configs (`git config -f ~/.gitconfig init.templateDir /tmp/evil` or `git config --file /etc/gitconfig alias.co "!id"`) leave `cfg.global === false`, so non-always-blocked persistence keys (`init.templateDir`, `alias.*`, `core.pager`, `credential.helper`) are not caught via `-f`/`--file` targeting user/system config files. Pre-existing behavior (not a regression from PR #7073), worth tightening in a follow-up by treating `-f`/`--file` values matching `~`, `$HOME`, `.gitconfig`, or `/etc/gitconfig` as `global = true`.

---

## Verification of Core Invariants & Standard Compliance

- **Implementation Readiness Standard (`implementation-readiness-standard.md`):**
  - **Zero-Decision Rule:** Satisfied. Exact function names, regexes, ordering invariants, session-ID precedence (`KIRO_SESSION_ID` ahead of `CLAUDE_SESSION_ID` when `thumbgate_host === 'kiro'`), and fallback behaviors are fully specified and match the committed code 1:1.
  - **Target Scope & File Boundary:** Satisfied. All 14 code/test/config/changeset files in `## Files` match `git diff --stat origin/main...HEAD` alongside the design doc itself (15 files total).
  - **Phasing, Checkpoints, and Test Plan:** Satisfied. Three incremental phases with explicit runnable `node --test` checkpoints and a comprehensive happy-path + adversarial-bypass matrix.
- **Security & Correctness Audit (`design_critic.md`):**
  - **`git config` read/write parsing (`scripts/security-baseline.js`):** Verified fail-closed on Git 2.46+ subcommands (`set`/`unset` before or after flags), unique-prefix long-option abbreviations (`--uns`, `--ty`, `--fil`, `--com`, `--gl`, `--sy`), left-to-right short-flag clusters (`-lf` vs `-fl`/`-tbool`), and mixed read+write flags (`--get --add`).
  - **Kiro/Pax `finalVerdict`, `recentBlocks`, and `ALWAYS_BLOCKED` parity (`scripts/pax-hook-gate.js`, `scripts/admin-override.js`, `scripts/unblock.js`):** Verified that an overridden engine gate assigns `effectiveEngineOut` and continues into `security-baseline.applyBaseline` and the `ALWAYS_BLOCKED`/catastrophic floor; all 6 `ALWAYS_BLOCKED` gates are consistently refused by `neverOverridable()` and `unblock.js:refusalFor()`; `self-protect-kiro-hooks`, `self-protect-pax-hooks`, engine denies, and `ALWAYS_BLOCKED` backstop denies all record into `recentBlocks` with unified `resolveSessionId()`.
  - **Kiro `self-protect-kiro-hooks` precision (`scripts/kiro-hook-gate.js`):** Verified `stripPlainDocumentHeredocBody` requires a single plain `cat` redirect with explicitly quoted delimiter, safe target, no `.kiro` in header, no trailing lines, and runs on raw input before continuation normalization; `SINGLE_INLINE_PYTHON_RE` runs before `SHELL_FILE_MUTATION_RE` and fails closed on non-ASCII (NFKC homoglyphs), backslashes, embedded quotes/shell expansion, dunders (`__`), reflection/I/O/mutation tokens, non-allowlisted imports (`json`, `re`, `math`, `csv` only), and non-literal or `.kiro`-targeting `open(...)` calls.
  - **Override phrasing, hint scoping, and hold/thumb isolation (`scripts/person-approval.js`, `scripts/kiro-hook-gate.js`, `bin/cli.js`):** Verified `OVERRIDE_WITHHELD_RE` runs against the full prompt before reason-separator splitting, `OVERRIDE_META_OR_THUMB_RE` and `startsWithExplicitThumb` protect quoted/meta prompts and explicit thumbs, `holds?` exclusion preserves `send-gate.js` hold releases, and `hintOnly` results never early-return before `secret-approve-once`, Stop-hook reminders, feedback capture, or `applyThumbHold`.
  - **Structural reasoning, force-push copy scoping, and CLI help (`scripts/gates-engine.js`, `scripts/hold-record.js`, `scripts/unblock.js`, `bin/cli.js`):** Verified `guardedThumbgateCommandReason` flows through `matchSelfProtectHardFloor` -> `matchGate` -> `buildReasoning`, `matchedTextOf()` matches all three `buildReasoning` formats, force-push SHA/lease copy is strictly gated on `force-push`, and `--help` / `help all` / `unblock --help` mark `break-glass` and `unblock` as person-only.

Blockers: 0
Majors: 0
Minors: 3

VERDICT: GO
