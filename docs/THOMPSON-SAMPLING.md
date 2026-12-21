Version: v1.0.0 — 2026-12-20

# Thompson Sampling in ThumbGate: the learning layer, honestly

ThumbGate's hard gates are deterministic on purpose: a force-push to a
protected branch is denied every time, no dice roll. The learning layer
around those gates is where Thompson Sampling lives.

## What is actually implemented

`scripts/thompson-sampling.js` is a Beta-Bernoulli Thompson Sampling module:

- Each failure/feedback category carries a Beta posterior `(alpha, beta)`,
  starting from a uniform prior `(1, 1)` — reliability 0.5, no opinion.
- A thumbs-up adds decay-weighted evidence to `alpha`; a thumbs-down adds
  it to `beta`. Recent feedback counts more: exponential time decay with a
  7-day half-life, floored so old lessons never fully vanish.
- Reliability per category is the posterior mean `alpha / (alpha + beta)`,
  with a calibration report (none / low / medium / high by sample count) so
  the system knows when it does not know yet.
- `samplePosteriors()` draws from each Beta posterior (Marsaglia-Tsang
  gamma sampling) for explore-mode ranking — under-sampled categories get
  tried instead of starved.
- `argmaxPosteriors()` is the exploit-mode counterpart for the hot path:
  deterministic posterior-mean ranking, no sampling noise where a gate
  decision must be reproducible.
- Temperature scaling widens or sharpens posteriors when exploration needs
  tuning.

It is wired into the intent router, verification loop, delegation runtime,
disagreement mining, marketing-experiment allocation, the MCP server
(per-category posteriors via `get_feedback_stats`), and the API server.
`tests/thompson-sampling.test.js` covers it (40 tests).

## What it is not

- **Not Bayesian optimization.** There is no Gaussian-process surrogate or
  acquisition function optimizing hyperparameters. Thompson Sampling is a
  Bayesian bandit method — posterior sampling for explore/exploit decisions —
  and we label it that way.
- **Not the hard gate.** Thompson Sampling never decides whether a
  catastrophic command is blocked. It tunes soft-gate sensitivity, ranking,
  and reliability estimates. Hard rules always fire deterministically;
  exploring on `rm -rf ~` would be malpractice.
- **Not magic.** With zero feedback it is a uniform prior. It earns its
  keep as thumbs-up/down evidence accumulates per category.

## Why a bandit fits agent guardrails

Agent feedback is sparse, noisy, and non-stationary: a category that was
safe last month breaks after a model update. A Beta posterior handles all
three — uncertainty is explicit at low counts, decay tracks drift, and
sampling explores categories the data has not settled yet, while the
exploit path keeps production decisions deterministic.

Related: `docs/bayes-optimal-gate.md` (expected-loss gate decisions),
`scripts/conversion-rate-stats.js` (Beta-binomial credible intervals for
low-N conversion data — same Bayesian family, different job).
