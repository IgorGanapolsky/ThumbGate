# Action labels: the training signal for a gate-decision model

The risk model has no honest training data (see `docs/ML-EVALUATION.md`: 495 feedback rows,
90% thumbs-down, and a label leak that has since been fixed). What a decision model needs is
labels on **gate decisions**: was this block right, was this warning right, did an allowed
action need stopping. `scripts/action-labels.js` records them in
`<feedback dir>/action-labels.jsonl`.

| Source | Label | How it is captured |
|---|---|---|
| `thumb` | `correct`, `false-block`, `missed-block` | `thumbgate label <audit-id> up\|down` |
| `override` | `false-block` | derived from `decision: "override"` rows in the audit trail, once each |
| `synthetic` | `should-block`, `should-allow` | `thumbgate label --sync` loads `evals/corpus/cases.jsonl` |

Synthetic rows are reported but never counted toward the target. `thumbgate label --progress`,
`thumbgate stats` and the dashboard chip show real labeled actions out of 1,000. At about 1,000
real labels, benchmark gradient boosting, embeddings and conformal abstain against the
majority baseline on grouped splits (`scripts/eval-risk-model.js`); until then the gate rules
enforce and the model stays advisory.

Privacy: a label holds the audit id, gate id, tool name, decision and a command shape clipped
to 160 characters from the already-redacted audit trail. Nothing here sends data anywhere.
Exporting aggregate label counts to PostHog is a separate, consent-gated change.
