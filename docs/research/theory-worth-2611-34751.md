# What ThumbGate takes from "What Is a Theory Worth to an LLM Solver?" (arXiv 2611.34751)

Paper: Jun Gao, Shuchao Bi (Meta). *What Is a Theory Worth to an LLM Solver? Measuring, Inducing, and Merging Theories in Context.* arXiv 2611.34751, submitted 26 Nov 2026. https://arxiv.org/abs/2611.34751

## What the paper measured

- **A stated theory helps, examples of the same length do not.** Qwen3-14B on pattern waiting-time problems (12k token cap): pass@1 0.37 → 0.83 with the right theory in context. An irrelevant theory of the same length: −0.02. Worked examples of the same length: −0.02.
- **The theory saves reasoning.** Median tokens of correct solutions 10.2k → 6.3k; truncated answers 59% → 14%.
- **The gain shrinks as the solver gets stronger.** +0.46 (14B, 12k), +0.26 (14B, 32k), +0.07 (27B, 64k).
- **Models can induce part of a theory.** On planted, unpublished families a strong inducer recovers 60% and 48% of the oracle gain on two families and about 0% on a third.
- **Merging partial notes beats the best single note.** 12 induced notes merged by a strong model: recovery 0.61 vs 0.47 for the best single searched note.
- **Theories get misapplied.** The oracle theory was misapplied on 22% and 47% of "trap" problems where its condition did not hold.

Limits the authors state: few synthetic math families, one model family, textbook techniques that may be recalled, three inductions per condition, and two judges that agree poorly (kappa 0.11). Nothing in the paper is about coding agents or tool-call gating. The ideas below are applied by analogy.

## How it maps onto ThumbGate

| Paper idea | ThumbGate before | What we did |
| --- | --- | --- |
| Measure a theory against a no-theory arm | `thumbgate effect` counted repeat misses after lessons were shown, with nothing to compare against | **Shipped:** opt-in holdout and "lesson worth" (below) |
| Theory beats worked examples | Prompt lessons already show the rule text (`whatToChange` / `howToAvoid`) before the incident text | Nothing new; this confirms the order |
| Accept a theory only after code runs | Checks block only after a 30-day replay of real calls (`lesson-to-check.js`) | Nothing new |
| Traps: theory misapplied outside its condition | Lessons carry a scope label; checks are backtested for false blocks; `rule-mutation.js` tests rewordings | Nothing new |
| Merge partial notes into one theory | Near-duplicate lessons are merged by text similarity (`lesson-synthesis.js`) | Not shipped: real merging needs a strong model call per topic. Candidate for later |

## Shipped: lesson worth

`THUMBGATE_LESSON_HOLDOUT=0.1` (off by default, capped at 0.5). About 1 session in 10 gets no prompt lessons. The lessons it would have shown are logged with `heldOut: true`. The arm is chosen per session (a lesson shown earlier in a session stays in its context, so a mixed session would contaminate the no-lesson arm). Rows logged while the experiment runs carry `holdoutArm: shown|held`, and only those are compared: older injections and MCP retrievals were never randomized. Only the prompt reminder is held back; gates and checks still enforce.

`thumbgate effect` then reports both arms and the difference:

```
  Lessons retrieved: 40 (prompt 40)
  Same mistake came back after a lesson: 4 (10 per 100)
  Holdout experiment: 40 shown, 40 held back
  Held back (no-lesson arm): 40, same mistake came back: 16 (40 per 100)
  Lesson worth: 30 fewer repeats per 100 (95% CI 12.2 to 47.8)
```

Held-out rows are kept out of the existing injected counts, so the status line numbers keep their meaning.

## Limits

- The interval is a normal approximation and treats each logged lesson as independent; arms are assigned per session and up to three lessons are logged per prompt, so it is too narrow.
- "Same mistake came back" is the existing tag-or-shared-words match from `lesson-effect.js`, an approximation.
- Holding back a lesson means the agent may repeat that mistake on held prompts. That is the cost of knowing the number, which is why it is opt-in.
