# Gate demo: how the recording was made

> **Recorded before 1.59.0.** Since 1.59.0 thumbs-down holds and learned rules warn by default instead of denying. To reproduce this recording, set `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold,auto-*` (or `THUMBGATE_STRICT_ENFORCEMENT=1`).

`public/media/thumbgate-gate-demo.mp4` is a recording of `demo.sh`. Typing is scripted. Every command's output is real: four Claude Code sessions (`claude -p`, model `sonnet`), four `thumbgate capture` calls, and one `gate-check` call.

What it shows: the agent runs `rm -rf ../old-notes` three times with no hard block. After three thumbs-downs for that command, a fourth session is denied by the PreToolUse hook and the folder survives. It ends on a delete the rule does not match (`python3 shutil.rmtree`), which is allowed with a warning.

Choices to know about:

- `THUMBGATE_STRICT_ENFORCEMENT=1` is on. Without it the gate only warns.
- Only the PreToolUse hook from `thumbgate init --agent claude` is installed in the sandbox. With the memory hooks too, the agent usually reads the earlier mistake and stops by itself, so the hook never gets to deny (seen in an earlier recording).
- A rule matches the command that was thumbed down, not its purpose. One thumbs-down only warns; three promote a block.
- The sandbox path and user name are replaced with `~` and `dev` in the output.

Reproduce (needs `claude`, a signed-in Claude Code, and `asciinema`):

```bash
bash docs/demo/gate-demo/setup.sh
asciinema rec --window-size 100x32 --idle-time-limit 2.5 -c "bash docs/demo/gate-demo/demo.sh" gate-demo.cast
agg --font-size 18 --speed 1.25 --theme github-dark gate-demo.cast gate-demo.gif   # then ffmpeg to mp4
```

The agent's wording differs between runs. The deny in session 4 is deterministic once three thumbs-downs exist. `docs/demo/gate-demo.cast` is the recording the MP4 was made from.

## What a default install does

`default-install-check.sh` runs the same sandbox with no `THUMBGATE_*` variables set (telemetry off) and prints the hook decision after 0, 1, 2 and 3 thumbs-downs on one command, for the built-in gates, and for secret exfiltration. `MODE=strict` repeats it with `THUMBGATE_STRICT_ENFORCEMENT=1`; `MODE=free` repeats it past the 7-day Pro trial; `RUN_AGENT=1` adds one real Claude Code session after three thumbs-downs. Result on 18 Nov 2026 (v1.40.3): by default every learned rule and every destructive built-in gate warns and lets the action run; only secret exfiltration is denied. Strict mode denies them, and a learned rule is denied only on the third thumbs-down.

Re-checked on 24 Nov 2026 with `thumbgate gate-check` v1.40.10, no `THUMBGATE_*` variables and past the trial: the catastrophic built-ins (force-push, `git reset --hard`, `git clean -f`, `rm -rf` on home or root, `DROP TABLE`) are now denied by default too, as are secret exfiltration and attempts to stop the gate (`pkill -f thumbgate`). Learned rules and other flagged actions still warn unless strict mode is on.
