---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-20-tg-13-tdd-gate-rule-pack.md
doc_sha256: 150f21b89c86b7c5bfce6cc7b0da61cd49a2f867f68907ece22d315478702a8b
reviewer_run: 9ed952ac-3d2d-4f2f-8820-e5b1b5b4e264
verdict: GO
blockers: 0
---

# Comprehension Review — TG-13 TDD Gate Rule Pack

**What this proposes**: Adding `tdd-gate` as a built-in, opt-in rule pack and deterministic `PreToolUse`/`PostToolUse` gate in ThumbGate that blocks file-edit tool calls targeting production source files until the session has recorded at least one test-file edit or test-command run within `windowMinutes` (default 120).

## Findings & Resolutions

1. **Major — `evaluatePre` multi-path contradiction**: Clarified in revised doc that `evaluatePre` allows only when NO target path is a source file (or target list is empty), and denies if ANY target path is a source file without fresh test evidence.
2. **Major — Ledger cardinality**: Clarified that `tdd-gate.json` is a single shared locked JSON ledger keyed by `${projectKey}::${sessionKey}` (not separate per-session files), and aligned Non-Functional Requirements wording.
3. **Major — Session identity and fallback**: Specified `resolveSessionKey` (`scripts/session-key.js`) combined with `resolveLocalProject(cwd).projectKey` (`scripts/project-identity.js`) so omitted `session_id` payloads never collide across repos.
4. **Major — Configuration precedence and directory resolution**: Added explicit precedence table (`THUMBGATE_TDD_GATE` env override > `<cwd>/.thumbgate/tdd-gate.json` > `config/pr-discipline.json` `tddGate` > `active-skill-packs.json`), merge semantics for `windowMinutes`/`mode`, and `projectDir`/`CLAUDE_PROJECT_DIR`/`cwd` resolution order.
5. **Major — Undefined project-specific concepts**: Defined `contextfs` (`scripts/contextfs.js` local JSON knowledge store), L3 reference (`config/skill-packs/<name>/references/*.md` progressive-disclosure markdown), `pairedWithGateCheck()` / `gates-engine.js` shared runtime, and `resolveFeedbackDir` path resolution inline in the revised doc.
6. **Major — Skill-pack activation/deactivation UX**: Added `thumbgate skill-pack list|install <name>|uninstall <name>|status` CLI subcommands in `bin/cli.js` alongside programmatic `installSkillPackRules` / `deactivateSkillPack`.
7. **Nit — Path anchoring & compound shell commands**: Anchored path checks relative to `cwd` and clarified quote/heredoc stripping before splitting compound shell commands.
8. **Nit — `PostToolUseFailure` scope and test naming**: Clarified `PostToolUseFailure` already uses `OBSERVE_TOOL_MATCHER` in `hooks/hooks.json` and explained `tests/metaclaw-features.test.js` hosts `BUILTIN_PACKS` assertions.
