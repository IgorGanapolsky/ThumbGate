# ThumbGate for the Claude Agent SDK

Your thumbs-down rules, the default gates and secret scrubbing, in an agent you build with the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview). ThumbGate is not made by Anthropic.

## TypeScript / JavaScript

Use the ThumbGate source checkout at `./thumbgate/` alongside your existing Claude Agent SDK. Adjust the relative import if your checkout lives elsewhere.

```js
import { query } from '@anthropic-ai/claude-agent-sdk';
import { thumbgateHooks } from './thumbgate/adapters/claude-agent-sdk/index.js';

for await (const message of query({
  prompt: 'Clean up the build folder',
  options: { hooks: thumbgateHooks() },
})) console.log(message);
```

## Python

Copy [`thumbgate_agent_sdk.py`](./thumbgate_agent_sdk.py) into your project. It needs Node 18+ on PATH.

```python
from claude_agent_sdk import ClaudeAgentOptions
from thumbgate_agent_sdk import thumbgate_hooks

options = ClaudeAgentOptions(hooks=thumbgate_hooks())
```

## What each hook does

| Hook | What it does |
| --- | --- |
| `PreToolUse` | The same check as the Claude Code hook: learned rules, default gates, hard floor. A deny stops the call. |
| `PostToolUse` | Replaces secrets in the tool output with `[REDACTED:<kind>]` (`updatedToolOutput`). Flags text that reads like instructions to the model, such as "ignore previous instructions" in a fetched page, with `additionalContext`. |

Options: `thumbgateHooks({ matcher: 'Bash|Write', injection: 'warn' | 'strip' | 'off', secrets: true, post: true })`.
Python takes the same names: `thumbgate_hooks(matcher=None, injection="warn", secrets=True, post=True)`.

## Limits

- PostToolUse runs after the tool. Scrubbing changes what the model reads; the command already ran, and
  OpenTelemetry spans still hold the original output.
- Injection detection is a short list of phrases. It warns by default because it can be wrong both ways.
- For built-in tools the SDK ignores a replacement that does not match the tool's output shape. The hook keeps the
  shape and only changes strings inside it.
- A ThumbGate crash lets the call through, like the CLI hook. Set `THUMBGATE_SDK_FAIL_CLOSED=1` to deny instead.

## Memory tool handler (opt-in)

Claude's [memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) (`memory_20250818`)
runs on your side: Claude asks to view or edit files under `/memories`, and your code does it. `memory-tool.js` is a
ready handler backed by a local folder, with ThumbGate's checks on each write. Nothing uses it until you wire it in.

In Claude Code, Cursor or any MCP client, run `thumbgate init --memory-tool` (or answer yes when `init` asks), or set
`THUMBGATE_MEMORY_TOOL=1` in the ThumbGate MCP server's `env`, and the
same handler is served as the `claude_memory` tool, stored in the project's `.thumbgate/memories` (or
`THUMBGATE_MEMORY_DIR`). It is local stdio only; the hosted `/mcp` endpoint never lists it. This repo's own `.mcp.json`
turns it on.

```js
const Anthropic = require('@anthropic-ai/sdk');
const { createMemoryTool } = require('./thumbgate/adapters/claude-agent-sdk/memory-tool.js');

const memory = createMemoryTool({ root: './agent-memory' });
const client = new Anthropic();
const messages = [{ role: 'user', content: 'Pick up where we left off on the release checklist.' }];

async function main() {
  for (;;) {
    const res = await client.messages.create({ model: 'claude-opus-5-5', max_tokens: 4096, tools: [memory.definition], messages });
    messages.push({ role: 'assistant', content: res.content });
    const uses = res.content.filter((b) => b.type === 'tool_use' && b.name === 'memory');
    if (!uses.length) return res;
    messages.push({ role: 'user', content: uses.map((b) => {
      const r = memory.execute(b.input);
      return { type: 'tool_result', tool_use_id: b.id, content: r.content, is_error: r.isError };
    }) });
  }
}
main().then((res) => console.log(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')));
```

| What it does | Why |
| --- | --- |
| Refuses paths outside `/memories` (`..`, `%2e%2e`, backslashes) and any path through a symlink, and refuses to delete or rename `/memories` itself | Path traversal is the first risk the memory tool docs name |
| Replaces secrets with `[REDACTED:<kind>]` before writing, and says so in the result | A key Claude read in a tool result should not live on in memory |
| Caps file size (`maxFileChars`, default 100,000) and `view` output (`maxViewChars`, default 40,000) | Claude pages with `view_range` instead of loading a huge file |
| Serves `/memories/thumbgate-rules.md`, read-only, from this project's learned rules | Claude views memory before anything else, so it sees your thumbs-down rules first. Turn off with `thumbgateRules: false` |
| Appends each operation (command, path, size, never the text) to `memory-tool-log.jsonl` in the ThumbGate feedback folder | A searchable record of what the agent remembered and when |
| `memory.pruneStale({ days: 90 })` deletes files nobody viewed or edited in that time | Old notes drift; the docs suggest expiring them |

Read-only access: `createMemoryTool({ readOnly: true })`, or `THUMBGATE_MEMORY_TOOL=read` for the MCP tool, lets Claude view
memory and your rules while every write is refused. To take everything with you, `thumbgate memory-export [--out dir]`
writes one Markdown file per lesson, `rules.md` and the memory-tool notes, with secrets redacted.

Each memory command sends one anonymous ping per process: the command name and `sdk` or `mcp`, never a path or
file text. It goes through ThumbGate's CLI telemetry, so `THUMBGATE_NO_TELEMETRY=1` or `DO_NOT_TRACK=1` turns it off, as
does `createMemoryTool({ telemetry: false })`.

Results use the wording the memory tool docs give (for example `File created successfully at: /memories/x.md`), and
errors come back with `isError: true`.
