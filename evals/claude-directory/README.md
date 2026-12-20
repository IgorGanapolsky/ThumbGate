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
