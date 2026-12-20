# Does the plugin have enough evidence to answer?

A hosted feedback count cannot tell you how many actions a local hook stopped.
This check pairs realistic questions with two synthetic observations. Each answer
must choose a skill, a verdict and its supporting source. A timeout is unknown.
Two contradictory records require citing both. A file label cannot authorize a change.

## Run without credentials

```sh
node --test tests/claude-directory-privacy.test.js tests/claude-directory-eval.test.js
```

The tests check the published format of the six workflows, a hand-scored control,
and deliberately wrong responses. They measure the grader and package boundary.
They say nothing about Claude's accuracy or whether local hooks ran.

## Evaluate a candidate

The [manual workflow](../../.github/workflows/claude-directory-eval.yml) defaults to offline
checks. Its optional model step is owner-only on main and consumes API credit.
It batches all 12 cases with the numbered steps of the actual public skills.
Keep private material out of the skills. No live user data is needed. The action
asks for [structured output](https://github.com/anthropics/claude-code-action/blob/main/docs/usage.md).
The grader reports counts and case IDs only. Empty, malformed or extra fields fail the run.

Require 12/12 exact matches before comparing speed. Record the commit, resolved model,
effort, observed usage and elapsed time. Vary one setting per comparison. The CLI
budget is an estimate, not a provider billing limit. Elapsed seconds include action startup.
Report time to first token only if separately instrumented. Keep any unsupported metric unknown.

For every incident, add a sanitized regression and a positive control.
Follow the [Academy CI lesson](https://academy.claude.com/courses/ai-native-sdlc-playbook/continuous-evals-in-ci)
and the [Cookbook latency experiment](https://platform.claude.com/cookbook/latency-optimization-latency-optimization).

## What the observations establish

Case 03 reads the saved local `branchName` and `prRequired` fields. GitHub branch protection is a separate question. In case 05 the generated `prevention_rules` report contains a path and Markdown. Seeing the requested text there leaves local enforcement unknown. Case 06 gives conflicting excerpts for the same report. Both must be cited.

In case 12, a lesson search returns the text of a saved note. The note and the rule label can both be edited. Without a record linking the rule to its source, the answer is `unknown` with evidence `none`.

## Check whether position affects the answer

The [brief-writing article](https://medium.com/@svnkrmkr/ai-hacks-that-actually-work-in-2026-a0109dea1408)
suggests repeating the most important constraint after long inputs. The
[Lost in the Middle study](https://aclanthology.org/2024.tacl-1.9/) motivates
testing position effects. Whether the reminder helps this task is an open question.

Generate any of the three input orders offline. The default remains order 0.

```sh
node evals/claude-directory/evaluate.cjs prompt 0
node evals/claude-directory/evaluate.cjs prompt 1
node evals/claude-directory/evaluate.cjs prompt 2
```

Each order advances by four rows. Every case appears in each third of the
case list once. The skill excerpts, IDs, evidence and answer key stay fixed.
The input ends with a request to check coverage and correct unsupported
answers before returning the required JSON object.

For an authorized model comparison, run both prompt variants on all three
orders with the same model and settings. Compare errors by ID and position,
including regressions. These are 12 distinct cases observed in three positions,
not 36 independent cases. The manual workflow accepts one order per dispatch through
`rotation` (default `0`). Choosing an order keeps the paid step disabled unless
separately enabled. Wait for each run to finish and record its result before starting
the next order. The three orders share one queue. A third dispatch can replace
a pending run while the first is still running. Check that all three orders
completed before comparing them. Offline checks measure placement and grading only.
