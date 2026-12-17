# How ThumbGate's learned models are evaluated

> **Current results, measured 2026-12-16.** Real telemetry only: 874 unique feedback rows
> (30 Oct to 15 Dec 2026, base rate 0.890 high-risk), merged by id from the three
> `feedback-sequences.jsonl` stores on the operator's machine. No synthetic rows. Leak-free
> features (#6458). Splits: 12 IID resamples, 12 **novel** resamples (whole action types held out),
> and 5 rolling-origin **time** folds (train on the past, test on the next 10%). Lift = accuracy
> minus the majority-class accuracy, in points (folds that beat the baseline in brackets). Every
> model is trained on the same outer train fold and scored on the same test rows. Source:
> `evals/risk-model-report.json`.
>
> **The learned model does not beat a constant on unseen action types. Nothing we tried does.**
>
> | model (same folds) | IID lift / AUC | novel lift / AUC [95% CI] / ECE [95% CI] | time lift / AUC |
> |---|---|---|---|
> | constant base rate | 0.0 / 0.500 | 0.0 / 0.500 / 0.000 | 0.0 / 0.500 |
> | AdaBoost before #6458 (label leak, retired) | +1.1 (9/12) / 0.926 | -2.3 (2/12) / 0.893 / 0.060 | +1.4 (4/5) / 0.924 |
> | **AdaBoost as shipped** | -0.2 (2/12) / 0.603 | **-0.7 (1/12) / 0.516 [0.483, 0.549] / 0.066 [0.052, 0.080]** | 0.0 (0/5) / 0.613 |
> | logistic regression, structural features | -0.1 (4/12) / 0.645 | -1.3 (0/12) / 0.555 [0.518, 0.594] / 0.058 [0.043, 0.072] | -0.9 (0/5) / 0.624 |
> | logistic regression + sentence embeddings | 0.0 (4/12) / 0.629 | -1.5 (1/12) / 0.541 [0.507, 0.577] / 0.072 [0.057, 0.087] | -0.7 (0/5) / 0.546 |
> | LightGBM, structural features | 0.0 (5/12) / 0.702 | -1.0 (0/12) / 0.565 [0.522, 0.607] / 0.064 [0.053, 0.075] | -0.2 (0/5) / 0.692 |
> | LightGBM + sentence embeddings | +0.7 (10/12) / 0.721 | -1.5 (1/12) / 0.599 [0.552, 0.644] / 0.075 [0.066, 0.083] | 0.0 (1/5) / 0.724 |
> | XGBoost + sentence embeddings | +0.7 (10/12) / 0.732 | -1.4 (1/12) / 0.624 [0.587, 0.658] / 0.063 [0.053, 0.074] | +0.2 (2/5) / 0.741 |
> | same, + isotonic calibration | -0.3 (2/12) / 0.675 | -1.0 (0/12) / 0.573 [0.551, 0.597] / 0.068 [0.046, 0.091] | -0.2 (0/5) / 0.664 |
> | TabPFN v2 (reference, time split only, run before the gap fix below) | n/a | n/a | 0.0 (0/5) / 0.591 [0.501, 0.687] |
>
> History features exclude the gap to the event being scored, which inference never sees (review
> fix; the candidate rows above were rerun after it; the AdaBoost rows do not use these features).
>
> Brackets are percentile-bootstrap 95% intervals over folds (2000 resamples). Folds share rows,
> so they describe resplit variability, not exact sampling error. Brier scores and every interval,
> for every model and split, are in the report. The AdaBoost leak row uses its own IID folds (the
> IID split key is the feature vector, which the fix changed). Its novel and time folds are the
> same as the rest.
>
> Structural features are verb, flags, target path class, destructive, network egress, secrets
> path, VCS write, publish, financial and privilege (`scripts/risk-features.js`). Embeddings are the
> product's own `vector-store.js#embed` (all-MiniLM-L6-v2 on this run), reduced to 16 PCA dims
> fitted on training rows only. TabPFN v2 is licensed under the Prior Labs License (Apache 2.0
> plus attribution), so commercial use is allowed. TabPFN 2.5 and later weights are
> non-commercial. TabPFN is a reference only, because a Python/torch runtime cannot ship inside
> a Node hook. On this CPU it needs minutes per fold, so it ran on the time split only, with its
> raw model fitted on the fit part of each fold.
>
> Gradient boosting with embeddings lifts IID and time AUC to about 0.72 to 0.74 and beats the baseline
> on most IID folds. That is a real, if small, gain on familiar action types. But no candidate
> beats the constant on the novel split in most folds, and none has lift above zero there, so
> **no new model shipped**. The shipping rule was lift > 0 on most novel folds and lower ECE,
> without hurting IID.
>
> **What shipped instead: the score now says when it does not know** (`scripts/risk-guard.js`).
> The guard holds out whole action types from the fit. On one half of them it fits isotonic
> calibration. On the other half it sets the split-conformal threshold (alpha 0.1) and runs a
> trust check: the score must beat the base rate by a one-sided 95% margin. The guard keeps the
> exact probe it was calibrated on, and advisories score that probe. If the trust check fails,
> every advisory is `ask` with the base rate, never a confident low-risk or high-risk call.
> Measured on the incumbent:
>
> | split | ECE raw / isotonic | conformal coverage at 0.90 | ask rate (before trust check) | confident-wrong | guard trusted |
> |---|---|---|---|---|---|
> | IID | 0.036 / 0.028 | 0.958 | 0.516 | 0.042 | 0 of 12 folds |
> | novel | 0.066 / **0.036** | 0.949 | 0.576 | 0.051 | 0 of 12 folds |
> | time | 0.050 / 0.042 | 0.945 | 0.246 | 0.055 | 0 of 5 folds |
>
> So on today's data the advisory says `ask` every time, which is the honest answer.
> Inference takes about 12 microseconds per call in Node, with no network and no Python.
> Deterministic rules still decide every block; the score never did and does not now.
> `npm run eval:risk:gate` (also in `.githooks/pre-push`) fails if the guard is ever trusted on
> novel folds without novel lift, or if conformal coverage or the confident-wrong rate misses
> its target.
>
> Why no model wins: the label is "this feedback event was a thumbs-down or not accepted", the
> base rate is 89%, and the rows describe feedback, not the action at gate time. Text models
> look better than they are, because feedback prose states the verdict (it literally says "thumbs
> down" or "thumbs up"). The next dataset is the gate audit trail: action-level commands with their
> allow and deny decisions.
>
> **Earlier correction, 2026-12-16 (#6458).** Stored `rewardSequence` ended with each row's own
> verdict (874 of 874 rows on today's corpus), so trend and negative-count features carried the
> label. The first leak-free measurement, on 495 rows: IID AUC 0.635, lift -0.5; novel AUC
> 0.601, lift -1.0. The 2026-07-29 figures below (1,791 rows, IID AUC 0.887, novel lift -0.105)
> were produced with the leak and are retracted; that corpus no longer exists on disk.

Written 2026-07-28, after an audit found the risk model was reporting a single number —
in-sample accuracy — and nothing else.

## The defect this fixes

> **Superseded figures.** The percentages in this section (71.1% base rate, 82.0% in-sample) describe
> the July 2026 1,791-row corpus, which no longer exists, and were measured with the label leak.
> They explain why the evaluator was built; they are not current. Current numbers are in the table
> at the top of this page and in `evals/risk-model-report.json`.

`risk-model.json` reported exactly one quality figure:

```json
"metrics": { "trainingAccuracy": 0.820212171970966, "rounds": 8, "mode": "boosted" }
```

Measured on the same 1,791 rows it was trained on. Three things were wrong with it:

1. **No held-out estimate existed.** There was no split, no cross-validation, and no
   `holdout` anywhere in `risk-scorer.js`. Generalization was not poor — it was *unmeasured*.
2. **It was never compared to the trivial baseline.** The corpus base rate is **0.711**, so
   answering "high-risk" unconditionally scores 71.1%. The headline 82.0% was an 11-point ([source: `scripts/eval-risk-model.js`](../scripts/eval-risk-model.js))
   in-sample lift being read as an 82-point achievement.
3. **Accuracy is the wrong metric for a 71/29 corpus.** No precision, recall, AUC, MCC, Brier,
   or calibration was recorded.

There was also no test that could fail if quality regressed. The existing suite asserted
mechanics — the artifact is written, a reloaded model predicts consistently, one synthetic row
outranks another. **A model that decayed to the 71% baseline would have passed CI green.** ([source: `scripts/eval-risk-model.js`](../scripts/eval-risk-model.js))

## What is measured now

Every trained model records three reports (`scripts/model-eval.js`):

| Report | Question it answers |
|---|---|
| `metrics.inSample` | What it scores on its own training rows. Kept only as a reference point, explicitly labelled. |
| `metrics.holdout` | **IID:** does it work on new rows of familiar kinds? |
| `metrics.holdoutNovelContext` | **Distribution shift:** does it work on action types absent from training? |

Each carries `accuracy`, `baselineAccuracy`, `lift`, `precision`, `recall`, `specificity`,
`f1`, `mcc`, `rocAuc`, `brierScore`, `expectedCalibrationError`, and the confusion matrix.
`lift` sits next to `accuracy` in every report so accuracy can never again be quoted without
the baseline it must beat.

### The pipeline, end to end

```mermaid
flowchart LR
    subgraph corpus["feedback-sequences.jsonl — 1,791 rows"]
        R[rows] --> F["extractFeatureMap()"]
    end
    F --> S{{"stratifiedSplit()<br/>group-aware, content-hashed,<br/>salted per resample"}}
    S -->|train fold| REG["buildFeatureRegistry()<br/>train fold ONLY —<br/>no transductive vocabulary"]
    REG --> FIT["fitBoostedModel()<br/>AdaBoost stumps"]
    S -->|test fold| EV
    FIT --> EV["evaluate()<br/>lift · MCC · AUC · Brier · ECE<br/>+ confusion matrix"]
    EV --> IID["metrics.holdout<br/>IID: familiar kinds"]
    EV --> NOV["metrics.holdoutNovelContext<br/>distribution shift:<br/>unseen action types"]
    IID --> RS
    NOV --> RS["eval-risk-model.js<br/>12 resamples, mean ± sd<br/>paired t for comparisons"]
    RS --> GATE{{"CI quality gate<br/>risk-model-quality.test.js"}}
```


## Historical results (2026-07-29, retracted: measured with the label leak)

Real corpus, 1,791 rows, 12 independent group-aware stratified splits
(`node scripts/eval-risk-model.js --corpus ~/.thumbgate/feedback-sequences.jsonl`):

```
in-sample accuracy                    0.8202     <- the number that used to be reported alone

IID held-out (familiar kinds)
  lift over majority baseline        +0.099 ± 0.017     12/12 folds beat baseline
  ROC-AUC                             0.887 ± 0.011
  MCC                                 0.542
  Brier / ECE                         0.125 / 0.059

Novel-context held-out (unseen action types)
  lift over majority baseline        -0.105 ± 0.090      1/12 folds beat baseline
  ROC-AUC                             0.718 ± 0.058
  MCC                                 0.244
  Brier / ECE                         0.300 / 0.310
```

### The same result as a picture

```mermaid
xychart-beta
    title "Accuracy lift over the majority-class baseline (points)"
    x-axis ["in-sample (old headline)", "held-out IID", "held-out novel-context"]
    y-axis "lift (accuracy points)" -12 --> 12
    bar [10.9, 9.9, -10.5]
```

**Evidence.** These figures are reproducible from the harness rather than asserted:
`npm run eval:risk -- --corpus <path> --json` emits the same report machine-readably, and the
repository's verification policy and artifacts are in
[ARCHITECTURE_EVIDENCE.md](./ARCHITECTURE_EVIDENCE.md)
([verification log](./VERIFICATION_EVIDENCE.md)). Every number above carries the baseline it is
measured against and the spread across 12 resamples; a single split of this corpus has a
standard deviation large enough to reverse the sign of the novel-context result, so
single-split figures are not quoted anywhere.

**The honest reading.** On familiar traffic the model is genuinely useful: about **+10 points**
over the trivial baseline, on every fold, with AUC 0.89. On **unfamiliar** action types it is
**worse than answering "high-risk" unconditionally** — only 1 of 12 folds beats the baseline,
and calibration collapses (ECE 0.31 versus 0.06).

For a firewall that distinction is the important one, because novel actions are exactly the
case that matters. The model is therefore a **triage/ranking signal, not an authority on
unfamiliar input** — its AUC of 0.72 there still orders better than chance even while its
thresholded decisions do not. This is also why the deterministic gate rules, not the model,
remain the enforcement mechanism.

## Why both numbers are reported

The two splits differ only in what defines a "group" that must not straddle the fold boundary:

- IID uses the full feature vector — 1,754 groups over 1,791 rows, so only 37 true duplicates
  are held together.
- Novel-context uses coarse content identity (context, domain, skill, tags) — **375 groups, the
  largest holding 655 rows**, so whole categories of action move as a unit.

Neither is wrong; they answer different questions. Reporting only the first would be the same
error as reporting only in-sample accuracy, one level up.

## Five leakage bugs found while building this

> The row counts and lifts quoted below (655-row group, +0.016 to −0.105) come from the superseded
> July 2026 corpus. The fixes still apply; the numbers are historical.

Every one would have inflated the numbers above. Two were caught by the new tests, three by
adversarial code review of the evaluator itself.

1. **Tied-hash leakage.** Rows were assigned individually after sorting by hash. Identical rows
   share a hash and sort adjacently, so a cut point inside a tied block put one copy in train
   and its twin in test.
2. **Cross-class leakage.** Grouping per class still split duplicates: with label noise one
   feature vector can carry both labels, so its copies landed in different class buckets and
   different folds. Fixed by group-first assignment across classes with per-class quotas
   (`StratifiedGroupKFold` semantics).
3. **Quota overshoot.** A group was admitted whenever its class was *not yet* at quota, so one
   large group could blow past that quota by hundreds of rows. With a 655-row content group in
   this corpus, a nominal 25% fold could be swamped by a single category and the base rate would ([source: `scripts/eval-risk-model.js`](../scripts/eval-risk-model.js))
   shift underneath the measurement. Groups must now fit entirely within the remaining quota of
   every class they contain. **This one mattered: it moved the novel-context result from
   +0.016 to −0.105.**
4. **Transductive vocabulary.** `buildFeatureRegistry` picks top tags and skills by frequency,
   and it was built from the whole corpus *before* the split — so held-out rows influenced which
   features existed for the probe. Registry and derived features are now rebuilt from the
   training fold alone.
5. **Context in the group key.** The key mixed the raw `context` string in with the feature
   vector, so two rows whose different prose maps to identical features could land on opposite
   sides. The model observes only the features, so those are duplicate inputs. The key is now
   the feature vector alone.

The lesson is uncomfortable and worth stating plainly: **the evaluator is as capable of being
wrong as the model it measures**, and its errors are harder to notice because they flatter you.

## The enforcement evaluation loop

The model harness above is one half. The other half evaluates the **gates themselves**, from
production traces to the published npm artifact:

```mermaid
flowchart TD
    A["audit-trail.jsonl<br/>real production decisions"] -->|"mine-eval-set.js<br/>redact + dedupe by shape"| G["gate-decisions.golden.jsonl<br/>60 cases · 12 gates"]
    G -->|eval-baseline.js| B["gate-decisions.baseline.json<br/>recorded verdicts"]
    G --> D
    B --> D{{"gate-golden-set.test.js<br/>fails when any real command's<br/>verdict MOVES"}}
    E["gate-evasion-matrix<br/>14 commands × 9 transforms"] --> CI[("CI")]
    D --> CI
    P["npm tarball — what users get"] -->|"verify-published-enforcement.mjs<br/>fresh HOME, public hook contract"| W{{"launchd drift-watch<br/>2× daily"}}
    L["live decision stream"] --> C{{"gate-decision-canary<br/>silent · spike · novelty"}}
```

Drift, not correctness-vs-production, is what the golden set asserts: most gates are
state-conditional, so a fresh sandbox cannot reproduce the verdict — but a verdict that
*changes* for a real command is exactly the signature of every bypass found in this codebase.

## The CI gate

`tests/risk-model-quality.test.js` runs against a **deterministic synthetic fixture** (fixed
LCG, never `Math.random()`), because the real corpus is private and CI cannot see it. This
buys a specific diagnostic:

- **These tests fail → the trainer is broken.**
- **They pass but the real corpus shows no lift → the trainer is fine and the data lacks
  signal.**

Those need different fixes, and a suite that cannot tell them apart sends you to debug the
wrong one. The gate asserts held-out lift > 0.15, AUC > 0.75, and MCC > 0.5 on planted signal;
that **pure noise yields < 0.15 lift** (a label-leak canary); that holdout is reported at all;
that every accuracy is accompanied by its baseline; and that splits are reproducible.

Since 2026-12-16 `tests/risk-guard.test.js` adds the novel-split gate on synthetic data: with
planted signal the guard must be trusted on held-out action types with coverage of at least 0.85,
and on a signal-free fixture it must refuse trust and answer `ask`. The real-corpus gate,
`npm run eval:risk:gate`, runs in `.githooks/pre-push` because CI is mostly off and cannot see
the private corpus; it skips where no corpus exists.

## Known weaknesses, not hidden

- **Boosting collapses onto one feature.** On the real corpus six of eight stumps split on
  `recentTrend` — a measure of how the session has been going, not of whether the action is
  dangerous. A `maxPerFeature` cap exists; over 12 paired splits it produced **no significant
  difference** (paired t = −0.31, 6/12 wins), so it is **off by default**. Enabling it on the
  strength of a single lucky split is exactly the mistake this document exists to prevent.
- **Later boosting rounds amplify noise features.** On the fixture, AUC lands at ~0.77 where a
  near-ideal predictor could reach ~0.88, because rounds after the first pick up noise.
- **Calibration and threshold tuning did not help.** Platt scaling and MCC-optimal threshold
  selection (both fitted on the training fold only, `scripts/model-calibration.js`) improved
  MCC from 0.247 to 0.262 and ECE from 0.232 to 0.228 — **not significant** (paired t = −0.72).
  They are implemented and tested but **not wired into the hot path**, because shipping an
  unproven behaviour change into a live PreToolUse firewall is not justified by a
  non-significant gain.
  Update 2026-12-16: isotonic calibration is now applied to the advisory score only
  (`scripts/risk-guard.js`), where it cuts novel-split ECE from 0.066 to 0.036. It still does
  not touch enforcement.
- **`feedback-model.json` is absent on at least one machine**, so the Thompson-sampling
  reliability model has no posterior there.
- **Lesson retrieval was recency-truncated** — fixed separately. It read only the newest 200
  memory-log lines, so with 383 lessons on disk about half were unreachable regardless of
  relevance. The cap is now measurement-sized rather than arbitrary.

## Running it

```sh
npm run eval:risk                                              # repo-local corpus
node scripts/eval-risk-model.js --corpus ~/.thumbgate/feedback-sequences.jsonl
node scripts/eval-risk-model.js --corpus <path> --compare-caps # paired config comparison
node scripts/eval-risk-model.js --corpus <path> --json         # machine-readable
node scripts/eval-risk-model.js --corpus <path> --gate         # novel-split + coverage gate
node scripts/risk-bench-export.js --corpus <path> --out /private/bench-input.json
python3 scripts/risk-bench/bench_risk_models.py --in /private/bench-input.json --out /private/bench.json
```

`resolveFeedbackDir` prefers a repo-local `.thumbgate/` over the global one, so inside a
checkout the default corpus is the small fixture. Pass `--corpus` for the real thing.

## The rule this establishes

**No accuracy figure ships without the baseline it beats and the split it was measured on.**
An unqualified accuracy number is not a quality claim; it is a claim waiting to be checked.
