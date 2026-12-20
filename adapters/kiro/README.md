# ThumbGate for Kiro (IDE and CLI)

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent kiro
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). Use it, not
`npx thumbgate`: npm is frozen at 1.93.0, which has no Kiro setup and an older gate engine.

This writes the ThumbGate MCP server into `.kiro/settings/mcp.json` (other servers are kept) and a
`.kiro/steering/thumbgate.md` steering file. Kiro IDE and `kiro-cli` both read these files. Restart Kiro afterwards.
Check the wiring with `cat .kiro/settings/mcp.json`.

Advisory only: ThumbGate in Kiro is an MCP server plus steering, so the agent asks it before acting but nothing stops a
command it chooses to skip. No Kiro PreToolUse hook is installed because Kiro does not document how a hook's exit code
blocks a call.

The MCP entry runs the installed `thumbgate serve` (on PATH after the installer) and pins this folder with
`THUMBGATE_PROJECT_DIR`, so a session in another project cannot read this project's lessons. That pin is this machine's
path: do not commit `.kiro/settings/mcp.json`. If `thumbgate` is not on PATH, Kiro shows the server as failed to start;
it never falls back to npm. Re-running init keeps an existing steering file as it is.

Limits: the installer supports macOS, Linux and WSL, so native Windows is not covered. Feedback thumbs are not captured from Kiro. ThumbGate is not affiliated with or endorsed by AWS or Kiro.
