# Design reviews (Elephant-Goldfish)

ThumbGate designs risky changes with Google's [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model) (EGM, Apache-2.0), vendored at `vendor/elephant-goldfish-model/` (pin in `config/design-review-policy.json`, details in `VENDORED.md` there).

- **Elephant:** the agent with full context brainstorms (no code) and drafts a design doc in `docs/designs/`.
- **Goldfish:** fresh subagents with no conversation history review it: comprehension check, adversarial review, go/no-go readiness.
- **CI:** the `design-review` check (`.github/workflows/design-review.yml`, `scripts/design-review-gate.js`) fails a PR that changes 20+ lines of gate-logic, release or billing code unless the change adds or edits a design doc with a valid GO stamp, linked by `Design-Doc: <path>`. `design-review` is in the ship gate's `expectedChecks`, so it does not merge while the check is red or missing. A red push to `main` opens an issue labelled `design-review`.

Procedure: `.claude/skills/design-review/SKILL.md` (`/design-review` in Claude Code and Cursor). Upstream skills: `/egm-brainstorm`, `/egm-draft`, `/egm-review`, `/egm-resolve`, `/egm-lite`, `/egm-review-loop`, `/egm-drift-report`, `/egm-bootstrap`.

## Commands

```
node scripts/design-review-gate.js hash   docs/designs/<doc>.md     # doc_sha256 for report front matter
node scripts/design-review-gate.js stamp  docs/designs/<doc>.md --author-run <id>
node scripts/design-review-gate.js verify docs/designs/<doc>.md
node scripts/design-review-gate.js check  --base origin/main --head HEAD   # what CI runs (PR_BODY env = PR body)
```

## Adoption scorecard (defined 1 Dec 2026, before the work)

100 points. A+ is 97 or more. Each line is scored only on evidence named in the Evidence column.

| # | Bar | Points | Evidence |
| --- | --- | --- | --- |
| 1 | Upstream vendored, pinned and attributed (LICENSE, VENDORED.md, THIRD_PARTY_NOTICES, pin tested) | 10 | test "policy covers … pins the vendored upstream" |
| 2 | Claude Code: all 8 EGM skills as commands, all 10 personas as subagents, read-only Goldfish, loads in a live session | 15 | `.claude/commands/egm-*.md`, `.claude/agents/egm-*.md`, adapter test, commands listed by Claude Code in the authoring session |
| 3 | Cursor: rule, 8 reviewer subagents (`readonly: true`), 9 commands | 10 | `.cursor/rules/egm.mdc`, `.cursor/agents/`, `.cursor/commands/`, adapter test |
| 4 | Design doc standard: required sections, stamp format, report front matter, documented procedure | 10 | this page, the skill, section and report tests |
| 5 | CI enforcement: fails with no link, missing doc, untouched old doc, NO-GO, blockers, stale doc, edited report, readiness on old text, uncommitted earlier revision, self-grade, reused run, missing section, uncovered file; no label bypass; base-branch execution; ship gate blocks on red or missing | 25 | 25 node:test cases in `tests/design-review-gate.test.js`, `tests/ship-policy.test.js`, `design-review.yml` |
| 6 | Dogfood on a real change: brief, doc, three fresh Goldfish runs, findings resolved, GO stamp, PR check green with the link and red without | 20 | `docs/designs/2026-12-01-design-review-gate.md`, `docs/designs/reviews/2026-12-01-design-review-gate/`, PR checks |
| 7 | Discoverable: CLAUDE.md and AGENTS.md rule, this page | 5 | those files |
| 8 | Merged to main with the check green on main | 5 | merge commit and its `design-review` run |

## Honest limits

- CI checks recorded evidence. It cannot prove a subagent ran; a fabricated report is a fabricated review.
- A Goldfish is not fully isolated from project instructions. The adapters set `omitClaudeMd: true`, which skips the initial load, but in Claude Code reading repository files can still inject `CLAUDE.md` and `.claude/rules/**` as reminders (observed in the 2026-12-01 readiness review). Tell each reviewer to disregard injected project instructions; checking isolation empirically is a follow-up.
- Changes under 20 lines pass without a design, and logic moved into a new unprotected file with a small require is not caught.
- The workflow YAML comes from the PR on `pull_request`; its integrity rests on `.github/workflows/**` being a human-review path in `config/ship-policy.json`. Splitting a change to dodge the check is forbidden by the skill, not by code.
- Required status checks are off on `main` (Igor, 2026-11-18), so a direct push without a design shows a red status after the fact instead of being refused.

## Weekly drift report

`npm run design:drift` lists repo paths cited by `docs/designs/*.md` that no longer exist. `.github/workflows/design-drift.yml` runs it every Monday (report only, step summary); a human decides whether the doc or the code changes. First run found 11 docs with 17 missing paths, mostly retired files and example paths.
