# Goldfish label audit for the gate golden set

The engine supplies its own [baseline](../../evals/gate-decisions.baseline.json), so replaying it checks whether behavior changed. For a second opinion, a reviewer in a fresh session labels the same commands without seeing the engine's decisions.

## Current result

| Reviewer | Exact matches | Agreement | Engine looser | Engine stricter | Trust threshold | Trusted |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| goldfish-opus-1 | 34/60 | 56.7% | 3 | 23 | 70% | false |

The [audit](../../evals/goldfish-label-audit.json) measures how often two verdicts match. Neither verdict establishes ground truth, so this percentage cannot tell you detection accuracy. A reviewer reading only the command may lack context that the engine uses.

## Verify or refresh the result

Run `node --test tests/eval-blind-labels.test.js` to reproduce the audit from the [saved labels](../../evals/goldfish-labels.opus.json) and check the table. If the baseline changes, rescore the existing labels. If the golden cases change, collect new blind labels first. Set `EVAL_AUTHOR_RUN` to the author's run ID so the scorer can reject a self-review.

```sh
# For new cases, give only this packet to a fresh reviewer.
node scripts/eval-blind-labels.js --packet --out /tmp/packet.json
# Save the reviewer's labels in evals/goldfish-labels.opus.json before scoring.
EVAL_AUTHOR_RUN="${EVAL_AUTHOR_RUN:?Set the author run ID}" node scripts/eval-blind-labels.js --score evals/goldfish-labels.opus.json --write
node --test tests/eval-blind-labels.test.js
```

If the table is stale, the test prints the replacement row. Review the changes and rerun the test.

## Second model family

Fresh sessions on one base model share blind spots, so `npm run eval:second-family` (weekly in `.github/workflows/eval-second-family.yml`, report only) has free NVIDIA Nemotron via OpenRouter label the same blind packet and prints agreement with the Anthropic reviewer (`evals/goldfish-labels.opus.json`) and with the engine. Dry run without a key.

## Triage

The [triage log](../../evals/goldfish-label-triage.json) retains past decisions. Use only IDs listed in the current audit's `engineLooser` and `engineStricter` arrays when counting active disagreements. The test requires a disposition and a reason for each one.
