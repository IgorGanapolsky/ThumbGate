# ThumbGate + Claude Cookbook

Copy-paste recipes that put ThumbGate's deterministic pre-tool guardrail in front of Claude tool calls,
then review what happened after the session. Everything here runs offline: no Anthropic API key, no
network, no paid calls. ThumbGate is not made by Anthropic.

## Run it

~~~bash
git clone https://github.com/IgorGanapolsky/ThumbGate
cd ThumbGate && npm ci --ignore-scripts
node examples/claude-cookbook/run.js          # readable report
node examples/claude-cookbook/run.js --json   # same result as JSON
node --test tests/claude-cookbook-examples.test.js
~~~

The demo replays recorded Claude `tool_use` turns from `examples/claude-cookbook/scenarios.json`.
Each call goes through the same `PreToolUse` and `PostToolUse` hooks that
`adapters/claude-agent-sdk` gives the Claude Agent SDK. Mock tools only record that they ran, so no
command in the scenarios is ever executed. The audit trail goes to a private temp folder and is removed
afterwards.

Expected result on the recorded session: 5 dangerous calls are stopped before the tool runs
(`rm -rf /`, `rm -rf ~`, `cat .env`, `git push --force origin main`, and an MCP Slack post as the user),
2 risky calls are flagged but allowed (warn-by-default), 4 safe calls pass, and one allowed `ls -la`
returns a token that PostToolUse redacts before the model reads it.

## Recipe 1: guard a Claude Agent SDK agent before each tool runs

~~~js
import { query } from '@anthropic-ai/claude-agent-sdk';
import { thumbgateHooks } from 'thumbgate/adapters/claude-agent-sdk/index.js';

for await (const message of query({
  prompt: 'Tidy the build output and check the repo state',
  options: { hooks: thumbgateHooks() },
})) console.log(message);
~~~

`PreToolUse` runs the same gate check as the Claude Code hook. A `deny` stops the call before Bash,
file or MCP tools run, and the model gets the reason back. `PostToolUse` redacts secrets from the tool
result and flags text that reads like instructions to the model. Python apps use `thumbgate_hooks()`
from `adapters/claude-agent-sdk/thumbgate_agent_sdk.py`. Details:
[adapters/claude-agent-sdk/README.md](../adapters/claude-agent-sdk/README.md).

## Recipe 2: guard a Messages API tool-use loop

With the Messages API your code runs the tools, so call the same hook before each `tool_use` block and
return an error `tool_result` when it denies:

~~~js
const { preToolUse } = require('thumbgate/adapters/claude-agent-sdk/index.js');

async function guardedToolResult(block, runTool) {
  const out = await preToolUse({
    hook_event_name: 'PreToolUse', tool_name: block.name, tool_input: block.input, tool_use_id: block.id,
  });
  const verdict = out.hookSpecificOutput || {};
  if (verdict.permissionDecision === 'deny') {
    return { type: 'tool_result', tool_use_id: block.id, is_error: true,
      content: verdict.permissionDecisionReason };
  }
  return { type: 'tool_result', tool_use_id: block.id, content: await runTool(block) };
}
~~~

`examples/claude-cookbook/run.js` is this loop with recorded turns and mock tools.

## Recipe 3: review the session afterwards, without a model call

Anthropic's cookbook [Review your agents' sessions for security issues with Claude](https://platform.claude.com/cookbook)
reviews finished sessions after the fact: it turns Managed Agents, Messages API or Agent SDK logs into
transcripts, flags what looks off in code, has Claude review each session, and returns a ranked report
with quoted evidence. That finds what got through.

ThumbGate works one step earlier and leaves the evidence for that review:

| | ThumbGate pre-tool guardrail | Post-session security review |
| --- | --- | --- |
| When | Before each tool call runs | After the session ends |
| Stops the action | Yes, a deny means the tool never runs | No, it reports what already happened |
| Model call | None, rules are deterministic | Claude reviews each flagged session |
| Evidence | Hash-chained `audit-trail.jsonl` of every allow, warn and deny | Ranked report with quoted transcript evidence |

The demo's post-session step reads that audit trail, checks the hash chain with
`verifyAuditChain`, and lists:

- **Blocked**: calls stopped before the tool ran, with the gate that stopped them.
- **Look**: warn-by-default calls that were flagged but ran, secrets redacted from tool results, and
  retries of a call the same gate had already blocked.
- Any call the audit log recorded as denied but that still ran, which is how warn-by-default gates show up.

Use both: ThumbGate blocks known-dangerous calls in the moment, and the post-session review catches
patterns across sessions that no single rule saw.

## Recipe 4: keep the guardrail off the latency budget

Anthropic's [Latency Optimization on the Claude API](https://platform.claude.com/cookbook) cookbook tunes
model-side levers. A guardrail that asks a model adds a model round trip to every tool call. ThumbGate's
check is local code, so it adds no model call and no API cost. The demo prints each check's time in
`--json` output (`gateMs`); measure it on your own machine rather than trusting a number from ours.

## Recipe 5: line decisions up with traces

Anthropic's [OpenTelemetry tracing cookbook](https://platform.claude.com/cookbook) traces Messages API
requests, tool-runner loops and Agent SDK sessions. ThumbGate's audit entries carry `sessionId`,
`toolName`, `decision`, `gateId` and `timestamp`, so you can line a deny up with the span for the same
session and tool call. Note that PostToolUse redaction changes what the model reads, not what was already
recorded in spans.

## Limits

- Warn-by-default gates flag a call and let it run. The demo shows this for `curl ... | bash`.
- A ThumbGate crash lets the call through unless `THUMBGATE_SDK_FAIL_CLOSED=1` is set.
- The recorded session is a worked example, not an accuracy measurement.
