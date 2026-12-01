# PAX adapter

This adapter connects PAX's `before_tool` hook to ThumbGate's local policy evaluation. PAX provides the proposed tool call as JSON on stdin; the adapter pipes that JSON to `npx thumbgate gate-check`. It exits with status 2 only when ThumbGate's JSON response has `permissionDecision: "deny"`. Allow responses (`{}`), warnings (including `hookSpecificOutput.additionalContext`), and unexpected internal errors continue with status 0. ThumbGate's `gate-check` exit status is not used to decide.

The adapter requires Python 3 and `npx` with ThumbGate available to the local environment. Save the files in the ThumbGate checkout and configure the hook for only the tool names you want checked. For example, in PAX's `.clai/settings.json`:

```json
{
  "hooks": {
    "before_tool": [
      {
        "tools": ["Bash", "write_file", "edit_file"],
        "command": [
          "python3",
          "/absolute/path/to/ThumbGate/integrations/pax/pax_gate.py"
        ],
        "timeout": 30
      }
    ]
  }
}
```

Replace the example tool names with the exact PAX tool names in your setup and use the actual path to `pax_gate.py`. The adapter itself fails open on malformed input, startup errors, timeouts, or unparseable output. PAX's hook also fails open on hook startup failure or timeout. Coverage is limited to the tool names you configure. PAX documents further limitations around invoked programs, races, and background tasks.

ThumbGate evaluates the proposed call locally before it runs. This adapter is not a sandbox, firewall, or containment boundary, and it does not block every call.

Enforcement in other integrations differs: Claude Code, Codex, Gemini, and Forge use hard pre-tool-use enforcement; Cursor is hard for shell only and advisory for file edits and MCP, and its shell hook fails open on error; Cline and OpenCode are advisory; Amp is feedback capture only. This PAX adapter does not change those integrations.

PAX is beta. Its package is `pydantic-ai-pax`.

References:

- PAX before-tool hook documentation: https://github.com/pydantic/pydantic-ai/blob/435f94ca8864c5d7dea257b130b10744a64bf3ab/src/pydantic_ai_pax/PLUGINS.md?plain=1
- PAX documentation: https://pydantic.dev/docs/ai/pax/
- ThumbGate npm package (`thumbgate`, version reported as 1.60.0): https://www.npmjs.com/package/thumbgate
- ThumbGate: https://thumbgate.ai
