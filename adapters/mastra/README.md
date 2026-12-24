# ThumbGate for Mastra

Your thumbs-down rules, the default gates and secret scrubbing, in an agent you build with
[Mastra](https://mastra.ai). ThumbGate is not made by Mastra.

Use the ThumbGate source checkout at `./thumbgate/` alongside your existing Mastra SDK. Adjust the relative import if your checkout lives elsewhere.

```js
import { Agent } from '@mastra/core/agent';
import { ThumbGateProcessor } from './thumbgate/adapters/mastra/index.js';

const agent = new Agent({
  id: 'ops-agent',
  name: 'Ops agent',
  instructions: 'You maintain the build server.',
  model: 'anthropic/claude-sonnet-4-5',
  tools: { runShell },
  outputProcessors: [new ThumbGateProcessor()],
  maxProcessorRetries: 2,
});
```

## What it does

| Processor method | When Mastra runs it | What ThumbGate does |
| --- | --- | --- |
| `processOutputStep` | After each model step, before Mastra runs that step's tools | Checks every tool call with the same rules as the Claude Code hook. A blocked call calls `abort(reason, { retry: true })`: Mastra replays the step with the reason as feedback, so the model picks another action. After `maxRetries` (default 2) the run stops. |
| `processToolResult` | After a tool returns, before the model sees the result | Replaces secrets with `[REDACTED:<kind>]` and lines that read like instructions to the model ("ignore previous instructions...") through `messageList.updateToolInvocation`. |

Mastra retries a step only when the agent sets `maxProcessorRetries`.

## Mapping your tools

Mastra tools have any name you like. Before the check, a call whose arguments have a string `command` (or `cmd`)
is checked as a shell command, and one with a `path` (or `file_path`) and `content` as a file write. Everything else
keeps its own name, which your own ThumbGate rules can match. To map tools yourself:

```js
new ThumbGateProcessor({
  mapToolCall: ({ toolName, args }) => toolName === 'deploy'
    ? { tool_name: 'Bash', tool_input: { command: `deploy ${args.env}` } }
    : { tool_name: toolName, tool_input: args },
});
```

Options: `maxRetries`, `mapToolCall`, `cwd`, `scrub: false`, `injection: 'strip' | 'off'`, `onBlock({ toolName, toolCallId, reason })`.

If ThumbGate itself fails, the call is allowed, as in the CLI hook. Set `THUMBGATE_SDK_FAIL_CLOSED=1` to block instead.
