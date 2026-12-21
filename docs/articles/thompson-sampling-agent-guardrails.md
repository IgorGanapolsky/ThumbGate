Version: v1.0.0 — 2026-12-20

# Your agent guardrails should explore like a bandit and enforce like a judge

Most AI-agent guardrails are static: a markdown file of rules, a regex list,
a prompt that says "be careful." Static rules have two failure modes. They
are too strict where the agent is actually reliable, so developers learn to
click through warnings. And they are too lax where the agent keeps failing,
because nobody updates the file.

ThumbGate splits the problem in two.

**Enforcement is deterministic.** Catastrophic commands — force-push,
`rm -rf` on home, `terraform destroy`, secret exfiltration — are denied by
a local PreToolUse hook, every time, no model consulted, no randomness.
You never explore on a destructive action.

**Learning is Bayesian.** Every thumbs-up and thumbs-down updates a
Beta-Bernoulli posterior per failure category: `alpha` for evidence the
agent handles this category well, `beta` for evidence it does not, with
exponential decay (7-day half-life) so last month's reliability does not
mask this week's regression. Reliability is the posterior mean, and the
system reports its own calibration — with two samples it says "low
confidence" instead of pretending.

Then Thompson Sampling does the explore/exploit tradeoff where it belongs:
ranking and soft-gate sensitivity. Categories with wide posteriors get
sampled, so under-tested areas get attention instead of starvation.
Categories with tight, bad posteriors get stricter treatment. And on the
production hot path we use the exploit-mode counterpart — posterior-mean
ranking, fully deterministic — because a gate decision you cannot reproduce
is a gate decision you cannot audit.

Honest labels matter here. This is Thompson Sampling, a Bayesian bandit
method. It is not Bayesian optimization — no Gaussian process, no
acquisition function — and it does not decide hard blocks. Calling it what
it is makes the claim checkable: `scripts/thompson-sampling.js`, 40 tests,
wired into the intent router, verification loop, and MCP feedback stats.

The magic is not the algorithm; it is the placement. Deterministic where
failure is catastrophic, probabilistic where evidence is sparse, and honest
about which is which.

Free local CLI: https://thumbgate.ai — Pro $19/mo, Team $24/seat/mo.
