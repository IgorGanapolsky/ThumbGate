# What ThumbGate takes from "Toward sample-efficient agentic post-training" (Amazon Science)

Post: Vijay Lingam and Aditya Golatkar, Amazon Science blog, 30 Nov 2026. https://www.amazon.science/blog/toward-sample-efficient-agentic-post-training

## What the post is, and what it is not

The post is an overview of seven papers. It asks one question: how to get more learning out of agent attempts you already have, instead of paying for more. It has a running example (an agent writing `nth_prime(n)` with an off-by-one bug) and diagrams. **It reports no numbers of its own.** The numbers are in the papers. Three of them are on arXiv. We read their abstracts:

| Paper | What it measured |
| --- | --- |
| RAD, Reward-Aligned Distillation (arXiv 2610.14572) | At the same training budget, +6.5 points mean accuracy on six math benchmarks (Qwen3-1.7B) and +2.5 (Qwen3-4B) over the strongest baseline. LiveCodeBench-v6 pass@1 54.7% and 58.7%, +8.7 and +6.4 points. |
| AHEAD (arXiv 2608.24114) | Over GRPO at 7B: +13.3 points task success on ALFWorld, +11.0 on WebShop. Reaches a given success rate in fewer training steps. |
| Projected distillation (arXiv 2610.27467) | Training on small edits of the model's own failed attempts beats GRPO and on-policy distillation on 8 of 9 cells (math, code, science, tool use). Replacing the small edits with distant gold answers drops retention from 0.916 to 0.744. Proves regret grows with edit size. |
| SALT, MURPHY, PINT, ExecTune | Named in the post; their numbers were not checked here. |

All of this is model training (RL and distillation on Qwen and OLMo models). ThumbGate does not train models. It turns feedback into lessons and checks, and it exports preference data that someone else can train on. So the ideas apply by analogy, and we only claim the analogy.

## The ideas, mapped onto ThumbGate

| Idea in the post | ThumbGate before | What we did |
| --- | --- | --- |
| **MURPHY:** credit a later successful revision back to the failed attempt | A preference pair needed a thumbs-down plus a written correction or a thumbs-up on the same prompt. Most sessions have no thumbs at all, so almost nothing paired | **Shipped:** recovery pairs. A failed Bash command followed by a revised command that works, in the same session, is a pair judged by the exit code. No thumbs needed |
| **SALT:** merge equivalent steps across attempts so credit is shared | Nothing for environment outcomes | **Shipped:** `thumbgate recovery` merges the same fix across sessions, counts it once per session, and lists fixes seen in 2+ sessions as lesson candidates |
| **Projected distillation:** learn from the small edit near your own attempt | DPO pairs had no notion of how far the chosen answer is from the rejected one | **Shipped:** every DPO pair carries `metadata.edit` (removed span, added span, `editRatio`, `nearMiss`). Trainers can weight or filter by edit size |
| **AHEAD:** environment results sharpen the penalty at the step that caused the failure | Three-strikes gate tracks repeated failures of the same command (opt-in) | Recovery pairs store the error line with the failed command, which is the environment signal. Nothing more |
| **RAD / PINT / ExecTune:** teacher-weighted distillation, privileged hints, a guide model for a frozen agent | Not applicable: ThumbGate trains no model | Not shipped |

## Shipped: recovery pairs

Recording runs on the Bash PostToolUse and PostToolUseFailure hook that ThumbGate already installs. It never blocks and never prints. Everything stays in the project's feedback folder:

- `recovery-pending.json`: the last 5 failures per session (30 sessions).
- `recovery-pairs.jsonl`: one row per recovered failure.

Pairing is strict on purpose, because a wrong pair teaches the wrong thing:

- Read-only probes (`grep`, `ls`, `test` and similar) never count. Their non-zero exit is an answer.
- The fix must come within 15 minutes, in the same session.
- Same program, and either the same subcommand (`npm install` -> `npm install --legacy-peer-deps`) or at least a third of the words in common.
- The identical command passing later is a retry (flaky, or fixed by another step). It clears the failure and makes no pair.
- Commands are secret-redacted before anything is written. The person's prompt is read from the transcript only when a pair forms.

```
$ thumbgate recovery
ThumbGate recovery pairs (failed command, then a revised command that worked, same session)
  Pairs: 7 from 4 session(s); 6 carry the person's prompt (usable for DPO)
  Distinct fixes: 5
  Fixes that recur across sessions (lesson candidates):
    - When `npm install` fails (ERESOLVE could not resolve), `npm install --legacy-peer-deps` worked in 2 sessions.
  ...
$ thumbgate export-dpo --include-recovery > pairs.jsonl
```

Recovery pairs are kept out of the thumbs pairing counts (`pairs`, `droppedByReason`) so the production self-test keeps its meaning. They are added to the DPO file only with `--include-recovery`, tagged `chosenSource: environment_recovery`.

Off switch: `THUMBGATE_RECOVERY_PAIRS=off`.

## Limits

- An exit code is a weak judge. A command can exit 0 and still be wrong, and the "fix" may have worked because of an earlier step. The strict pairing rules reduce this but do not remove it.
- Lesson candidates are listed, not promoted. A person or the existing lesson pipeline decides.
- Only Bash commands. Edits and other tools have no exit code to judge them.
- We have not measured whether these pairs improve a trained model. That would need a training run we do not do.
