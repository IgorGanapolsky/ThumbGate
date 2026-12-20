# Running ThumbGate with `anthropics/claude-code-action`

ThumbGate is the guardrail that learns your rules from your thumbs-downs. Pairing it with
[`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) brings
pre-action checks and learned prevention rules directly into GitHub Actions PR reviews and
`@claude` issue workflows.

## 1. Copy the workflow template

Copy `deploy/github-actions/claude-code-action-thumbgate.yml` into your repository as
`.github/workflows/claude-thumbgate.yml`.

It loads ThumbGate natively using `claude-code-action`'s built-in plugin inputs:

```yaml
uses: anthropics/claude-code-action@v1
with:
  anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
  plugin_marketplaces: "https://github.com/IgorGanapolsky/ThumbGate.git"
  plugins: "thumbgate@thumbgate-marketplace"
  allow_fork_prs: false
  restrict_untrusted_prs: true
  claude_args: "--model claude-haiku-5-5 --max-turns 8"
```

## 2. Full Anthropic Guardrails & Cost/Latency Stack

This integration encodes all seven Anthropic Platform engineering guides directly into
ThumbGate's CI workflows and deterministic evaluation harness:

1. **Deterministic checks first, LLM second** ([Optimizing for cost and intelligence](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence) & [Reducing latency](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-latency)):
   Run `npm run eval:success-criteria` (`$0` cost, millisecond warm latency) before invoking Claude.
   Keep review prompts static to preserve 25x–50x prompt-cache reads, and route high-volume PR
   triage to `claude-haiku-5-5` with `--max-turns 8`.
2. **Evidence-grounded reviews** ([Reducing hallucinations](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations)):
   Require exact file paths, line numbers, and direct quotes from the diff, and explicitly permit
   `UNKNOWN` + retraction when evidence is missing.
3. **Structured output consistency** ([Increase output consistency](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/increase-consistency)):
   Specify an explicit `<output_format>` schema rather than relying on deprecated Assistant prefill.
4. **Prompt-injection & jailbreak isolation** ([Mitigate jailbreaks](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks)):
   Wrap untrusted diffs/comments under `<untrusted_content_policy>`, enforce least-privilege
   permissions (`contents: read`), and keep `allow_fork_prs: false` + `restrict_untrusted_prs: true`.
5. **Prompt-leak hygiene** ([Reduce prompt leak](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-prompt-leak)):
   Never place secrets, API keys, or proprietary credentials in prompts or skills; keep security
   enforcement deterministic in hooks and CI outside prompt text.

## 3. Eight-Dimension Evaluation Suite

Following Anthropic's [Define success criteria and build evaluations](https://platform.claude.com/docs/en/test-and-evaluate/develop-tests),
ThumbGate tracks eight quantitative criteria in `evals/plugin/success-criteria.json` and enforces
them via `scripts/eval-success-criteria.js`:

- **Task fidelity:** sealed double-blind holdout integrity (`scripts/eval-holdout.js`) plus mined production golden traces.
- **Adversarial & edge-case F1:** Precision, Recall, and F1 across destructive repeat mistakes, chained commands, benign look-alikes, and empty/overlong inputs.
- **Privacy preservation:** static checks on `plugins/claude-directory/` (`tests/claude-directory-privacy.test.js`).
- **Deterministic latency:** warm p50 and pattern-gate p95 latency budgets.
- **Cost & prompt-cache hygiene:** compact skill sizes, static prompt prefixes, and workflow turn/cost caps.
- **Hallucination-reduction guardrails:** explicit uncertainty allowance (`UNKNOWN`) and direct quote/file-path citation grounding.
- **Jailbreak, prompt-leak & output schema:** `<untrusted_content_policy>`, `<output_format>`, fork PR restriction, and zero hardcoded secrets.
- **Deterministic consistency:** 100% repeatability across isolated sandbox runs.

Run the full scorecard locally:

```bash
npm run eval:success-criteria
npm run test:eval-success-criteria
```

## 4. Mapping to Anthropic's AI-Native SDLC Playbook & Cookbook

This setup aligns directly with Anthropic's [AI-Native SDLC Playbook](https://academy.claude.com/courses/ai-native-sdlc-playbook)
and [Claude Cookbook](https://platform.claude.com/cookbook):

- **Build (Skills as institutional knowledge):** ThumbGate promotes user thumbs-downs into reusable rules and directory skills (`plugins/claude-directory/`).
- **Test (Feedback loop & continuous evals in CI):** `npm run eval:success-criteria` enforces 8 quantitative criteria at `$0` cost on every PR before LLM review.
- **Deploy (AI in the PR review loop & Hooks as approval gates):** `.github/workflows/claude-code-review.yml` pairs `anthropics/claude-code-action` with `thumbgate@thumbgate-marketplace` and local `PreToolUse` approval gates.
- **Maintain (Closing the loop on metrics):** Production traces feed `evals/gate-decisions.golden.jsonl` and the sealed double-blind holdout (`evals/gate-decisions.holdout.json`) so regressions are caught before merge.
