# ThumbGate for Kiro (IDE and CLI)

```bash
npx thumbgate init --agent kiro
```

Writes the ThumbGate MCP server into `.kiro/settings/mcp.json` (other servers are kept) and a
`.kiro/steering/thumbgate.md` steering file. Kiro IDE and `kiro-cli` both read these files. Restart Kiro afterwards.

Advisory only: ThumbGate in Kiro is an MCP server plus steering, so the agent asks it before acting but nothing stops a
command it chooses to skip. No Kiro PreToolUse hook is installed because Kiro does not document how a hook's exit code
blocks a call. ThumbGate is not affiliated with or endorsed by AWS or Kiro.
