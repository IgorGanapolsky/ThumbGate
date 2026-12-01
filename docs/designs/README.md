# Design docs

Specs written and reviewed with the Elephant-Goldfish workflow. The rules are in [`.claude/skills/egm-run/SKILL.md`](../../.claude/skills/egm-run/SKILL.md).

Each feature gets a folder `YYYY-MM-DD-slug/` holding:

- `concepts_brief.md`: the agreed direction from brainstorming.
- `design_draft.md` while in review, renamed to `design.md` once the implementation-readiness stage has no open blocker. It covers the problem, plan, alternatives, and an implementation plan that names files, data structures and function signatures.
- Goldfish stage reports (`zoom_out_report.md`, `comprehension_report.md`, `critic_report.md`, `intermediate_zoom_out_report.md`, `implementation_readiness_report.md`) and `consolidated_review_report.md`, which starts with `EGM verdict: GO (open blockers: 0)` and the plugin commit used.

Older single-file specs keep their review beside them as `<name>.review.md`.
