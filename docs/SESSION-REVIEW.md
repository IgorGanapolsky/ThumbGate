# Session-end review (outer-loop autonomy)

ThumbGate now has a Hermes-inspired outer loop that proposes procedural skills from recent evidence without putting an LLM in the PreToolUse hot path.

## What it does

- Scans recent feedback, audit trail, and foresight signals.
- Proposes Markdown skills into `.thumbgate/pending-review.json`.
- On `--apply` (or `THUMBGATE_SESSION_REVIEW=apply`) it writes the skills under `.thumbgate/skills/` and journals the change.
- Default is propose-only. Existing regression and false-block checks still govern any rule promotion.

## Run it

```bash
# proposals only
node scripts/session-review.js

# apply proposals that pass the existing safety bars
node scripts/session-review.js --apply

# JSON output
node scripts/session-review.js --json
```

Once the CLI switch is fully restored, the same commands are available as:

```bash
npx thumbgate review
npx thumbgate review --apply
```

## Safety

- No model call in the gate.
- Nothing is written unless you explicitly apply.
- Every applied change is appended to `.thumbgate/review-journal.jsonl`.
- Preferences live in `.thumbgate/preferences.json` (see `scripts/preferences.js`).

This is the first concrete step toward the autonomous, self-improving, personalizable outer loop while preserving ThumbGate's deterministic pre-action boundary.
