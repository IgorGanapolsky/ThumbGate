# Goldfish label audit for the gate golden set

The engine supplies its own [baseline](../../evals/gate-decisions.baseline.json), so replaying it checks whether behavior changed. For a second opinion, a reviewer in a fresh session labels the same commands without seeing the engine's decisions.

## Current result

| Reviewer | Exact matches | Agreement | Engine looser | Engine stricter | Trust threshold | Trusted |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| goldfish-opus-1 | 34/60 | 56.7% | 3 | 23 | 70% | false |

The [audit](../../evals/goldfish-label-audit.json) measures how often two verdicts match. Neither verdict establishes ground truth, so this percentage cannot tell you detection accuracy. A reviewer reading only the command may lack context that the engine uses.

## Verify or refresh the result

Run `node --test tests/eval-blind-labels.test.js` to reproduce the audit from the [saved Opus labels](../../evals/goldfish-labels.opus.json) and check the table. If only the engine baseline changed, rescore those labels. Set `EVAL_AUTHOR_RUN` to the author's original run ID. The scorer treats `abc` and `goldfish-opus-abc` as the same run and rejects a self-review. The audit retains the full reviewer ID.

When the golden cases change, give only the blind packet to a fresh Anthropic Claude Opus session. Verify the model before replacing `evals/goldfish-labels.opus.json`. Reserve `goldfish-opus-<run>` IDs for those reviews. The ID check catches a mislabeled file but cannot verify which model ran.

```sh
# Generate the blind packet only when the cases change.
node scripts/eval-blind-labels.js --packet --out /tmp/packet.json
# After saving the verified Opus labels, refresh the recorded audit.
EVAL_AUTHOR_RUN="${EVAL_AUTHOR_RUN:?Set the author run ID}" node scripts/eval-blind-labels.js --score evals/goldfish-labels.opus.json --write
node --test tests/eval-blind-labels.test.js
```

Keep Nemotron and other reviewers' labels in separate files. Score them with `--score <file>` and omit `--write` to preserve the recorded audit. The second-family report compares Nemotron against the Opus file as `vsOpus`.

If the table is stale, the test prints the replacement row. Review the changes and rerun the test.

## Second model family

Fresh sessions on one base model share blind spots, so `npm run eval:second-family` (weekly in `.github/workflows/eval-second-family.yml`, report only) has free NVIDIA Nemotron via OpenRouter label the same blind packet and prints agreement with the Anthropic reviewer (`evals/goldfish-labels.opus.json`) and with the engine. Dry run without a key.

## Triage

The [triage log](../../evals/goldfish-label-triage.json) retains past decisions. Use only IDs listed in the current audit's `engineLooser` and `engineStricter` arrays when counting active disagreements. The test requires a disposition and a reason for each one.
