---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md
doc_sha256: 150f21b89c86b7c5bfce6cc7b0da61cd49a2f867f68907ece22d315478702a8b
reviewer_run: f279f95f-38dd-4a87-8f93-41beb2500297
verdict: NO-GO
blockers: 5
---

# Adversarial Review (Round 1) — TG-13 TDD Gate Rule Pack

## Blockers (5)

1. **Blocker — `scripts/auto-wire-hooks.js` matcher upgrade**: `pruneLegacyHookEntries` and `hookAlreadyPresent` check `command` without updating `entry.matcher` when `observe-tool-result` already exists, leaving upgraded users stuck on the old Bash-only matcher.
2. **Blocker — Unlocked read-modify-write race & cross-repo session collisions**: Copying `three-strikes-gate.js`'s unlocked `readLedger`/`renameSync` risks lost updates under concurrent tool calls, and falling back to `'unknown'` causes cross-repo leakage. Must lock via `scripts/file-ledger-lock.js` and key by `${projectKey}::${resolveSessionKey(...)}`.
3. **Blocker — `skill-packs.js` `cwd`/`feedbackDir` split-brain & missing CLI/deactivation**: `installSkillPackRules` lacked `{ cwd, env, feedbackDir }`, no CLI exposed it, and deactivation left `contextfs` rules intact.
4. **Blocker — Harness canonicalization, standalone overrides, and Cursor/MCP bypasses**: `gate-check-core.js` ran pre-canonicalization (missing `write_file`/`edit_file`/`path`), standalone `hook-pre-tool-use.js` bypassed `adminOverride.dashboard.applyPersonOverrides`, Cursor/MCP bypassed `gate-check-core.js`, and `THUMBGATE_HOTFIX_BYPASS` ordering was unspecified.
5. **Blocker — Missing Risks & Mitigations section & incomplete Alternatives**: Violated `feature-spec-standard.md` by omitting Risks & Mitigations and failing to compare `gates-engine.js` integration vs split hook wiring and locked vs unlocked ledger storage.

## Majors (3)

6. **Major — Path and command classification edge cases**: Unanchored path checks on absolute paths (`/tmp/build-123/...`), blocking test-runner configs (`vitest.config.ts`, `jest.config.js`), missing `.ipynb`, and unquoted compound shell parsing (`git commit -m "fix; npm test"`).
7. **Major — `observeToolResult` startup cost**: Unconditionally `require()`s `gates-engine.js` on every `Edit`/`Write` even when `tdd-gate` is disabled. Short-circuit edit tools before loading `gates-engine.js`.
8. **Major — Missing test file & `[GATE:tdd-gate]` prefix**: `tests/auto-wire-hooks.test.js` asserts the exact old `PostToolUse[1].matcher` and must be updated and listed in `Files`; `reason` must include `[GATE:tdd-gate]` for `admin-override.js` and `block-log.js`.

## Nits (2)

9. **Nit — Config precedence & `docs-reference-check.js`**: Clarify precedence when config sources disagree and add `<!-- docs-ref-ignore -->` for `config/pr-discipline.json` in `docs/guides/anti-babysitting-gates.md`.
10. **Nit — Reject `PostToolUseFailure` on edit tools**: Explicitly reject `hook_event_name === 'PostToolUseFailure'` for edit tools in `recordResult`.
