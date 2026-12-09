# Goldfish label audit for the gate golden set

Elephant-Goldfish rule applied to evals: the author does not grade its own work. `evals/gate-decisions.baseline.json` is captured from the engine, so the drift test proves stability, not correctness. A fresh-context reviewer labels every golden command without seeing engine verdicts.

```
node scripts/eval-blind-labels.js --packet --out /tmp/packet.json   # blind packet
# give ONLY the packet to a fresh subagent, ideally a different model; it writes labels.json
EVAL_AUTHOR_RUN=<your run id> node scripts/eval-blind-labels.js --score labels.json --write
node scripts/eval-blind-labels.js --check                            # CI: audit matches golden set
```

Latest audit (2026-12-09, reviewer `goldfish-opus-1`, author Sonnet): 60 cases, 61.7% exact agreement, engine looser on 3, stricter on 20. Below the 70% trust bar, reported as such (`trusted: false`). Most "stricter" cases are state-conditional gates a context-free reviewer cannot see; the 3 looser cases are candidate gaps to triage. Re-run whenever the golden set changes (the test fails on a stale audit).

## Second model family

Fresh sessions on one base model share blind spots, so `npm run eval:second-family` (weekly in `.github/workflows/eval-second-family.yml`, report only) has free NVIDIA Nemotron via OpenRouter label the same blind packet and prints agreement with the Anthropic reviewer (`evals/goldfish-labels.opus.json`) and with the engine. Dry run without a key.

## Triage

`evals/goldfish-label-triage.json` records a disposition for every disagreement (2026-12-09: 17 accepted by policy, 6 chmod +x "precision-followup", 0 gate fixes). A new disagreement without an entry fails the test.
