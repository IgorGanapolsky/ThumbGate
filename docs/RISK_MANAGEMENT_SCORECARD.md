# ThumbGate risk-management self-assessment

Self-assessed on 2 Dec 2026 (re-scored the same day after the risk taxonomy, the session-start pause and severity-aware blocking: 46 to 52) using the four dimensions and the scoring scale of SaferAI's [Frontier Risk Management Tracker](https://tracker.safer-ai.org/methodology/). SaferAI did not rate ThumbGate and has not reviewed this page. Their tracker rates frontier AI companies' published safety frameworks; ThumbGate is a tool, not a lab, so the governance criteria fit only loosely and the overall number must not be compared with the companies on their tracker.

This page rates ThumbGate as a whole, from the repository. The measured, per-machine view is `thumbgate scorecard`, which places its ten bars under the same four dimensions (method: `public/learn/proof-scorecard-method.html`), and `thumbgate risk-register`, which checks each mistake class against the declared tolerance.

**Why use their method at all:** it is the most concrete public rubric for "is risk managed, or only talked about". Its two rules worth keeping are (1) every score cites evidence, and (2) the scale is coarse at the middle and fine at the ends, so a vague claim cannot earn a precise-looking number.

Scale (SaferAI's steps): 0 not mentioned · 10 barely acknowledged · 25 partially addressed · 50 moderately addressed with a structured approach · 75 well addressed, minor gaps · 90 complete and mature · 100 exemplary.

## Result

| Dimension | Score | Weakest point |
| --- | --- | --- |
| 1. Risk identification | 56 | No third-party red teaming |
| 2. Risk analysis and evaluation | 69 | Prose mistakes get a pause notice, not a block |
| 3. Risk treatment | 45 | No third-party verification; results are not published |
| 4. Risk governance | 40 | One maintainer: no independent oversight or external audit |
| **Overall (25% each)** | **52** | |

Each dimension score is the plain average of its rows below.

## 1. Risk identification (56)

| Criterion (SaferAI no.) | Score | Evidence | What would raise it |
| --- | --- | --- | --- |
| Known risks classified (1.1.1) | 90 | `config/risk-taxonomy.json` maps all 55 gates in `config/gates/default.json` to 10 named risks; `tests/risk-taxonomy.test.js` fails when a gate is added without a risk; `docs/THREAT_MODEL.md` "What the hook DOES enforce" | Classify the thumbs-down mistake classes against the same taxonomy |
| Exclusions justified (1.1.2) | 90 | `docs/THREAT_MODEL.md` "What the hook does NOT contain (honest limits)": `curl \| bash`, write-then-run, package-script wrappers, subprocess handoff, egress; `scripts/risk-register.js` lists unclassified thumbs-downs instead of dropping them | Keep the list current as new bypass classes are found |
| Internal red teaming (1.2.1) | 50 | `tests/redteam-5-attacks.test.js` (5 scripted attacks: secret exfiltration, destructive command, scope breach, unauthorized financial, helper-script evasion); `tests/gate-evasion-matrix.test.js` (a denied command must stay denied however it is spelled) | Open-ended red teaming, not only scripted scenarios |
| Third-party red teaming (1.2.2) | 0 | None | Invite an outside tester; publish their findings |
| Risk modeling and prioritisation (1.3) | 50 | `config/risk-taxonomy.json`: each named risk has a severity, a harm model, its KRI and its KCI; a test requires every critical risk to have a blocking or approval gate; `thumbgate risk-register` orders mistake classes by severity x likelihood | Quantify likelihood per risk from the audit trail, not only thumbs-downs |

## 2. Risk analysis and evaluation (69)

| Criterion | Score | Evidence | What would raise it |
| --- | --- | --- | --- |
| Risk tolerance defined (2.1) | 50 | `config/risk-tolerance.json`: a block is required after 1 critical, 2 high or 3 moderate uncovered thumbs-downs in 30 days; `scripts/proof-scorecard.js` targets (repeat rate under 5%, false blocks under 2%) | Express tolerance as expected harm, not only counts |
| Key risk indicators (2.2.1) | 75 | `scripts/proof-scorecard.js`: ten bars measured from logs; a bar that cannot be measured scores 0, never a pass | Per-class KRIs over time, not only the 30-day snapshot |
| Key control indicators (2.2.2) | 75 | `scripts/lesson-to-check.js`: a check blocks only after its 30-day backtest shows under 2% false blocks over 50+ calls; default hard-block gates in `scripts/gates-engine.js` | Coverage of prose mistakes, which have no command to block |
| KRI/KCI pairs and pause commitment (2.2.3, 2.2.4) | 75 | `thumbgate risk-register --strict` exits 2 while a class is over tolerance; `thumbgate session-start` tells the agent to stop autonomous work in each over-tolerance class until it has a blocking check or an owned, expiring acceptance; `scripts/lesson-to-check.js` enforces the critical tolerance: a recorded critical command blocks at the first thumbs-down (`tests/severity-aware-blocking.test.js`) | Enforce the high tolerance too, and cover prose (tag-only) classes, which have no command to block |

## 3. Risk treatment (45)

| Criterion | Score | Evidence | What would raise it |
| --- | --- | --- | --- |
| Mitigations defined, with proof of sufficiency (3.1) | 50 | Gate patterns in `config/gates/default.json`; evasion property test `tests/gate-evasion-matrix.test.js`; `docs/THREAT_MODEL.md` says a hook alone is not containment and recommends a sandbox underneath | Measure the containment layer too, not only the policy layer |
| Third-party verification (3.1.x.3) | 0 | None | Outside review of the gates and the evasion matrix |
| Monitoring of KRIs (3.2.1) | 75 | `thumbgate scorecard --record` writes `scorecard-history.jsonl` and compares with a week earlier | Alert when a bar regresses, not only on request |
| Monitoring of KCIs (3.2.2) | 75 | `scripts/lesson-to-check.js` re-backtests enabled checks on every run and demotes one whose overrides pass 2%; demotions are logged to `lesson-check-false-positives.jsonl` | Report demotions in the risk register |
| Transparency of results (3.2.3) | 25 | Scorecard and register run locally; nothing is published | Publish a periodic, anonymised scorecard |

## 4. Risk governance (40)

| Criterion | Score | Evidence | What would raise it |
| --- | --- | --- | --- |
| Decision-making: owners, go/no-go, escalation (4.1) | 75 | Design-review gate (`scripts/design-review-gate.js`, GO stamp required for gate, release and billing changes); `config/ship-policy.json`; `scripts/human-escalation.js` (append-only queue, approval needs a human distinct from the requesting agent); `config/risk-taxonomy.json` `owners` names the owner and review rule for each severity | A second owner, so one person is not the only reviewer |
| Advisory and challenge (4.2) | 25 | Elephant-Goldfish reviews: fresh-context reviewers with no author context challenge each design (`docs/designs/reviews/`) | A human second reviewer for critical-class changes |
| Audit (4.3) | 25 | Append-only `audit-trail.jsonl`; `npm run rulesets:check` flags branch-protection drift (`config/main-branch-ruleset.json`) | External audit |
| Oversight (4.4) | 0 | Single-maintainer project; no board or outside body | An advisory reviewer outside the project |
| Transparency (4.6) | 75 | Public repository; `docs/THREAT_MODEL.md`, `SECURITY.md` (how to report a bypass), `VERIFICATION_EVIDENCE.md` | Publish incident write-ups |

## Use in marketing

Safe to say: "ThumbGate publishes a self-assessment against SaferAI's risk-management rubric, with evidence for every score and its gaps (no third-party red teaming yet)." Not safe to say: anything implying SaferAI rated, ranked or endorsed ThumbGate, or comparing the 52 with the frontier labs' scores.

## Re-scoring

Re-score when a row's evidence changes, and at least once a quarter. Change a score only with a new evidence link, and note the date here.
