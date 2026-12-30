# How a thumbs-down becomes a rule

Checked against ThumbGate 1.105.0 (Dec 26, 2026). Web version with a video: <https://thumbgate.ai/learn/how-thumbs-become-rules>.

**Short version:** a thumbs-down is saved as a line in a JSONL file. Negative feedback on the same executable action is then counted over 30 days. One thumbs-down typed by a person marks the rule to block; feedback an agent logs itself needs three. Thompson sampling, the Bayesian update and the vector index sit beside that path. None of them decides whether a rule exists.

![A thumbs-down becomes a rule: mistake, saved note, count, rule, check](assets/thumbs-to-rules.gif)

_A rule in a chat is a suggestion. A check that runs before the command is closer to a law, and in warn mode it is a very firm sticky note._

## The path

```mermaid
flowchart LR
  A["1 Capture<br/>'thumbs down: ...'"] --> B["2 Save<br/>feedback-log.jsonl<br/>memory-log.jsonl"]
  B --> C["3 Count<br/>same action, 30 days"]
  C --> D["4 Rule<br/>warn or block,<br/>replay-tested"]
  D --> E["5 Check<br/>PreToolUse hook"]
  style C fill:#0f2a20,stroke:#34d399,stroke-width:3px
```

1. **Capture.** A person types a thumbs-down with a reason, or an agent logs one through the CLI or MCP. A row an agent wrote is marked agent-logged and does not count as a person's thumb.
2. **Save.** One line to `feedback-log.jsonl`, one lesson line to `memory-log.jsonl`, in `.thumbgate/`. Similar lessons merge by canonical hash, then word overlap (Jaccard, threshold 0.6, `scripts/lesson-synthesis.js`). This is text matching, not a model.
3. **Count.** `scripts/auto-promote-gates.js` groups negative rows from the last 30 days by project and executable action. Tags and diagnosis text do not form groups.
4. **Make the rule.** One row makes a warn rule. Three rows, or one row a person typed, make it block. A block rule is replayed against your past allowed actions first; if it would have refused any, it stays at warn.
5. **Check.** The next tool call goes through the PreToolUse hook and is matched against the rules and the built-in gates.

## The numbers

| Setting | Value | Constant |
|---|---|---|
| Counting window | 30 days | `WINDOW_DAYS` |
| Rows for a warn rule | 1 | `WARN_THRESHOLD` |
| Agent-logged rows for block | 3 | `BLOCK_THRESHOLD` |
| Person-typed rows for block | 1 | `HUMAN_BLOCK_THRESHOLD` |
| Prior safe actions a new block rule may refuse | 0 | `REGRESSION_FALSE_BLOCK_LIMIT` |
| Rule lifetime unless it keeps firing | 90 days | `DEFAULT_RULE_TTL_DAYS` |
| Lesson merge similarity | 0.6 | `SIMILARITY_THRESHOLD` |

**Marked to block is not the same as blocks.** By default a rule learned from a thumbs-down warns and the call can still run. It refuses when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` or strict enforcement is set. Built-in gates for catastrophic actions always deny. See [the decision record](decisions/2026-12-01-one-thumb-blocks.md), section 6.

## Cheat sheet: the four questions engineers ask

| Question | Short answer | Where to check |
| --- | --- | --- |
| Does Thompson sampling decide when a thumb becomes a rule? | No. It routes and ranks by category. Promotion is a count. | `scripts/thompson-sampling.js` is not called from `scripts/feedback-loop.js` or `scripts/auto-promote-gates.js` |
| Does Bayesian analysis decide it? | No. A running average per lesson flags contradictions. It never promotes. | `scripts/belief-update.js` |
| Do vector database entries decide it? | No. LanceDB helps find related lessons later. | `scripts/vector-store.js`, `scripts/lesson-retrieval.js` |
| What does decide it? | Counting repeats of the same executable action in 30 days, then a replay check against past allowed actions. | `scripts/auto-promote-gates.js` |

Check it yourself: `grep -il thompson scripts/feedback-loop.js scripts/auto-promote-gates.js` prints nothing. That only shows no direct mention in those two files, so also read their imports.

## Where the statistics sit

```mermaid
flowchart TB
  subgraph decides["Decides the rule"]
    L[feedback log] --> G[group by action, 30 days] --> K[count] --> R[replay check] --> F[auto-promoted-gates.json]
  end
  subgraph beside["Beside it, never promotes"]
    B["Bayesian average per lesson<br/>flags contradictions"]
    V["LanceDB vectors<br/>find related lessons"]
    T["Thompson sampling<br/>per-category reliability"]
  end
```

- **Thompson sampling** (`scripts/thompson-sampling.js`): a Beta-Bernoulli model per category, each starting at alpha 1, beta 1. Signals are weighted by `2^(-age/7 days)` with a floor of 0.01. Callers: intent router, delegation runtime, verification loop, marketing experiments, DPO adjustments. The thumbs capture path does not call it, and a fresh install has no `feedback_model.json` until one of those callers writes it.
- **Bayesian update** (`scripts/belief-update.js`): each lesson stores `{priorProbability, uncertainty, observations}`. A later lesson with a shared non-generic tag sets the prior to `(prior*n + likelihood)/(n+1)`, likelihood 0.9 for a thumbs-up and 0.1 for a thumbs-down. With 3 or more observations and uncertainty above 0.7, or a prior below 0.2, the lesson is flagged. Only bulk-imported feedback can be pruned; a person's thumb is kept and marked for review.
- **Vector index** (LanceDB): captured feedback is also embedded. Lesson search fuses keyword and embedding ranks (reciprocal rank fusion), then reranks with field-weighted BM25. With no embedder it falls back to keywords and says so.
- **Risk score** (`.thumbgate/risk-model.json`): a boosted-stumps model, advisory only. Accuracy and limits are in [ML-EVALUATION.md](ML-EVALUATION.md).

## Files

| File | Holds | Read by |
|---|---|---|
| `feedback-log.jsonl` | every thumb, raw | the counter |
| `memory-log.jsonl` | lessons plus Bayesian numbers | lesson search |
| `auto-promoted-gates.json` | the rules, warn or block | the hook |
| `lancedb/` | lesson vectors | lesson search |

All of it stays on your machine unless you turn on sync or join a team.

## Try it

Install the released build (<https://thumbgate.ai/install>), open a scratch folder, then:

```sh
thumbgate capture --feedback=down --context="agent ran a cleanup command in the wrong folder" --what-went-wrong="deleted build output" --what-to-change="ask before deleting build output"
cat .thumbgate/feedback-log.jsonl
cat .thumbgate/auto-promoted-gates.json
```

The free plan saves two captures a day. A rule appears only when the feedback names an executable action, so a sentence with no command can leave the gates file empty.

## What this does not claim

- ThumbGate does not train or change model weights.
- Thompson sampling, the Bayesian average and the vector index do not decide promotion. Counting does.
- Enforcement depends on the host; see <https://thumbgate.ai/host-matrix>.
