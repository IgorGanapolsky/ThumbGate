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

It also writes `.kiro/hooks/thumbgate.json` with two Kiro hooks (the files are documented at kiro.dev/docs/hooks):

- **PreToolUse** runs `thumbgate kiro-gate`. A hard gate (force push, secret read, catastrophic delete) exits non-zero, which Kiro documents as blocking the tool call, and the reason goes to the agent. Everything else warns.
- **Prompt Submit** runs `thumbgate kiro-capture`. Typing `thumbs up` or `thumbs down` (or the emoji) stores a thumb; a bare thumbs down also asks the agent to ask you "What should I do instead?" and save the answer.

Those hooks live in the project you ran `init` in, so a Kiro session in any other folder has no hook and a typed thumbs up is not captured there. Run `thumbgate init --agent=kiro --global` once to write `~/.kiro/hooks/thumbgate.json` (and drop this project's own copy, since Kiro runs both; `--wire-hooks --global` writes the global file but leaves an old project copy, so delete `.kiro/hooks/thumbgate.json` in the project yourself), which Kiro CLI V3 reads in every folder; Kiro documents the global hooks folder as CLI V3 only, and the IDE reads project hooks. In every folder that has no ThumbGate store of its own, these global hooks keep thumbs and gate lessons in one shared `~/.thumbgate/kiro`, so no repo you open gets a `.thumbgate/` folder; a folder that already has its own store keeps using it. The shared store mixes your projects: a lesson learned in one folder can be returned in another folder that has no store, so use per-project hooks (no `--global`) if you need them kept apart. If a teammate committed `.kiro/hooks/thumbgate.json` with ThumbGate's own commands, `init --global` removes it from your working tree (git shows it as deleted). To undo: run `thumbgate uninstall` in your terminal, or delete `~/.kiro/hooks/thumbgate.json`.

`thumbgate kiro-sync-steering` writes `.kiro/steering/thumbgate-lessons.md` from your stored lessons (`--home` writes `~/.kiro` instead). Run it after captures, or on a schedule.

The MCP entry runs the installed `thumbgate serve` (on PATH after the installer) and pins this folder with
`THUMBGATE_PROJECT_DIR`, so a session in another project cannot read this project's lessons. That pin is this machine's
path: do not commit `.kiro/settings/mcp.json`. If `thumbgate` is not on PATH, Kiro shows the server as failed to start;
it never falls back to npm. Re-running init keeps an existing steering file as it is.

Limits: not yet tested live in Kiro (the build environment could not reach Kiro), so treat this as untested until your first session confirms it. The installer supports macOS, Linux and WSL, so native Windows is not covered. Hooks call `thumbgate` from PATH; whether a Kiro that cannot find it skips or blocks the call is not verified, so after your first session run `thumbgate compass` and confirm it shows a Kiro line with gate checks (no Kiro line means the hooks never fired). ThumbGate is not affiliated with or endorsed by AWS or Kiro.
