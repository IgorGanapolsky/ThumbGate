# TG-13 Concepts Brief: TDD Gate as Built-in Rule Pack

- **Task**: TG-13 (Superpowers idea 3)
- **Author**: Antigravity (Elephant)
- **Date**: 2026-12-20

## Concept Summary

Implement a built-in `tdd-gate` rule pack in ThumbGate's `skill-packs` and PreToolUse/PostToolUse hook pipeline so that, when the pack or gate is enabled, production source-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) are blocked unless a test file was written/edited or a test command was executed first in the current session within the configured window (Red before Green).

## Key Autonomous Decisions

1. **Built-in rule pack + active enforcement**: Register `tdd-gate` in `BUILTIN_PACKS` (`scripts/skill-packs.js`) and commit `config/skill-packs/tdd-gate.json` + L3 reference `config/skill-packs/tdd-gate/references/red-green-cycle.md`. Calling `installSkillPackRules('tdd-gate')` marks `tdd-gate` active in `<feedbackDir>/active-skill-packs.json`.
2. **Opt-in activation (zero regression on existing sessions)**: Active when `THUMBGATE_TDD_GATE=1`, `<project>/config/pr-discipline.json` sets `tddGate.enabled: true`, `<cwd>/.thumbgate/tdd-gate.json` sets `enabled: true`, or `tdd-gate` is active in `active-skill-packs.json`. `THUMBGATE_TDD_GATE=0` force-disables.
3. **File classification**: Only production code files (`.js`, `.ts`, `.py`, `.go`, `.rs`, etc. outside exempt config/docs/vendor/generated directories) require prior test evidence. Test files (`tests/**`, `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.*`) and non-code files (`.md`, `.json`, `.yml`, `docs/**`, `config/**`, `.changeset/**`) are never blocked.
4. **Red-phase friendly observation**: `PostToolUse` on test-file edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) and both `PostToolUse` + `PostToolUseFailure` on `Bash` test runner commands (`node --test`, `npm test`, `pytest`, `go test`, `cargo test`, etc., excluding interrupted runs) record test evidence in a per-session ledger (`tdd-gate.json`) using atomic tmp+rename writes and fail-open error handling.
5. **Override & escape hatch**: `tdd-gate` is not in `DEFAULT_HARD_BLOCK_GATE_IDS`, so `npx thumbgate unblock tdd-gate --reason "..."` lifts it via `admin-override`.
