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

Those hooks live in the project you ran `init` in, so a Kiro session in any other folder has no hook. Run `thumbgate init --agent=kiro --global` once to write `~/.kiro/hooks/thumbgate.json`, which Kiro CLI V3 reads in every folder. Kiro documents the global hooks folder as CLI V3 only and the IDE reads project hooks, so the project's own `.kiro/hooks/thumbgate.json` is left in place, and in that folder each global hook steps aside where the project file declares the same job and was there the first time the global hooks saw the session. A file added after your first prompt does not silence the global hooks, and until a new session both may run. If you add the file after starting Kiro but before your first prompt, the global hooks count it, and Kiro may not have loaded it: start a new session.

A folder with no ThumbGate store of its own and no project hook file gets its own store under `~/.thumbgate/kiro/<id>`: the global hooks add no files to it, and its holds and lessons are not used in another folder. The id comes from the path of the folder Kiro opened, so subfolders have separate stores and a moved or renamed folder starts a new, empty one. A folder that already has a store keeps using it. `thumbgate holds`, run in the folder you opened in Kiro, sees the holds the hooks placed. `thumbgate holds off` leaves alone the older store that other agents share between same-named folders, and says when holds remain there. A folder with its own `.kiro/hooks/thumbgate.json` is handled by that file, and Kiro, not ThumbGate, decides whether it runs. In these `~/.thumbgate/kiro` stores a typed thumb and its hold are saved, but your answer to "What should I do instead?" is not. The gate stops plain changes to those stores by the agent (a text match, not a sandbox), and reading them with `cat` or `ls` stays possible. Only `thumbgate holds` covers these stores: the dashboard, `thumbgate unblock` and `thumbgate compass` do not show them. To undo the global hooks, delete `~/.kiro/hooks/thumbgate.json`; the stores stay on disk. (`thumbgate uninstall` removes ThumbGate from your other agents too.)

`thumbgate kiro-sync-steering` writes `.kiro/steering/thumbgate-lessons.md` from your stored lessons (`--home` writes `~/.kiro` instead). Run it after captures, or on a schedule.

The MCP entry runs the installed `thumbgate serve` (on PATH after the installer) and pins this folder with
`THUMBGATE_PROJECT_DIR`, so a session in another project cannot read this project's lessons. That pin is this machine's
path: do not commit `.kiro/settings/mcp.json`. If `thumbgate` is not on PATH, Kiro shows the server as failed to start;
it never falls back to npm. Re-running init keeps an existing steering file as it is.

Limits: one live session in the Kiro app (23 Dec 2026) stored a typed thumbs up and refused a force push. The `--global` stores described above have not been run in a live Kiro. The installer supports macOS, Linux and WSL, so native Windows is not covered. Hooks call `thumbgate` from PATH; whether a Kiro that cannot find it skips or blocks the call is not verified, so after your first session in a project with the project hook file (and no `--global` store for it), run `thumbgate compass` and confirm it shows a Kiro line with gate checks (no Kiro line means the hooks never fired). `compass` does not read the `--global` stores; for those, look for `host-events.jsonl` under `~/.thumbgate/kiro`. ThumbGate is not affiliated with or endorsed by AWS or Kiro.
