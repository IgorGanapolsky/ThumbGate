# What ThumbGate takes from "Evaluating and Improving LLM Self-Modeling" (EMNLP 2026)

Paper: Siqi Zeng, Andre N. Assis, Rowan Wang. *Evaluating and Improving LLM Self-Modeling.* Proceedings of EMNLP 2026, pages 11978–12062. https://aclanthology.org/2026.emnlp-main.522.pdf

## What the paper does

- **Question.** Can a model correctly answer questions about its own behavior, for example "would this edit to the prompt change your answer?" The paper calls this self-modeling and treats it as a behavioral skill, not a claim about introspection.
- **Ground truth from behavior, not from the model's word.** For each question they sample the model on the original and the edited prompt and record what it actually did. The self-report is scored against that.
- **Skill over a dummy predictor.** Raw accuracy misleads when one answer dominates: always saying "no flip" scores 0.95 if only 5% of edits flip. They report skill: improvement over the best predictor that ignores the example (most common answer, or the mean). 0 means no better than the dummy.
- **Generate, verify, revise.** To build training data, a helper model proposes an edit, the target model is run to see whether it really flips, and failed edits are fed back for revision until one is verified or the candidate is dropped.
- **Findings.** Current models, frontier ones included, have real but limited self-modeling skill and fail on simple counterfactuals (Fig. 1). RL on the synthetic data improves aggregate skill on three open-weight families with some transfer to held-out tasks. There is no consistent own-model advantage, so the gains are not evidence of privileged self-access. Their conclusion: self-reports are not authoritative and should be validated against ground-truth probes before anyone acts on them.

What the paper does **not** show: anything about coding agents, tool-call gating, or mistake prevention. The ideas below are applied by analogy; no result of theirs is claimed for ThumbGate.

## How it maps onto ThumbGate

| Paper idea | ThumbGate today | What we changed |
| --- | --- | --- |
| Behavioral ground truth beats self-report | Checks are proven on the 30-day replay of real Claude Code calls, never on the agent's say-so; completion claims are checked against evidence | Nothing new; this confirms the design |
| Skill over a dummy predictor | Bar 1 reports a raw repeat rate (< 5% passes) | Bar 1 now also reports the no-ThumbGate baseline and a prevention skill (below) |
| Generate, verify, revise | A thumbs-down drafts one pattern; if replay shows ≥ 2% false blocks it stays a warning for good | The draft is now revised and re-verified (below) |
| Perturbation tests (should change vs. should not) | Replay already has both sides: the thumbed-down call (should match) and calls the person let through (should not); `rule-mutation.js` tests rewordings | Nothing new |

## Shipped

1. **Revise a noisy check instead of giving up** (`scripts/lesson-to-check.js`). When the drafted pattern fails only because it would also block calls the person let through, ThumbGate narrows it one word at a time using the rest of the thumbed-down command and re-runs the same 30-day replay for each candidate. The broadest candidate that still catches the thumbed-down call and stays under 2% false blocks becomes the blocking check. The original wider draft keeps warning (gate id `<id>-wide`), so nothing that warned before goes quiet. If no candidate passes, the check stays a warning as before. The 2% bar, the 50-call minimum, and demotion on real overrides are unchanged.
   Example: a thumbs-down on `railway up --service web --environment production --detach` drafts `railway up --service web`, which also matches five staging deploys the person allowed. The revision `railway up --service web --environment production` catches the thumbed-down call with 0 false blocks and blocks; the wider draft still warns.
   Each replay result now carries `skill = (caught - falseBlocks) / caught`, the gain over having no check (1 is perfect, 0 is no better, negative is worse).

2. **Read the repeat rate against a baseline** (`scripts/proof-scorecard.js`, bar 1). A 0% repeat rate can simply mean nobody tried the mistake again. Bar 1 now reports:
   - `baselinePct`: the share of lessons that came back or would have if ThumbGate had not stopped them (the "no ThumbGate" dummy);
   - `preventionSkill`: of those, the share where ThumbGate stopped every attempt;
   - and says "no lesson was tried again, so the rate shows no prevention yet" when there were no attempts.
   Scoring of bar 1 is unchanged (repeat rate < 5%); the baseline is extra evidence, not a new pass condition.

## Limits

- Narrowing can only separate a bad call from allowed ones when they differ in the words after the command key. If the person let the identical command through, no revision passes and the check stays a warning.
- The baseline counts attempts the agent actually made while ThumbGate was running. An agent that backs off after a warning is not counted as an attempt, so the baseline is a lower bound.
