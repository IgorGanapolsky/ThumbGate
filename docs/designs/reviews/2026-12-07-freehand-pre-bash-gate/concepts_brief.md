# Concepts brief: ThumbGate gate for Freehand's `pre_bash` hook

Author: Claude (thread "Borrow Microsoft FreeHand ideas for ThumbGate"). Date: 2026-12-07.

## Idea

Freehand (github.com/microsoft/FreeHand, MIT, PyPI `freehand-ai`) is a new agent harness whose model gets one `bash`
tool and no approval prompt and no sandbox. Its own security page says a `pre_bash` hook in `~/.freehand/config.json`
"sees every command first and can refuse it, which is where a policy of your own goes". ThumbGate already ships the
same kind of adapter for Pydantic AI Pax (`scripts/pax-hook-gate.js`). Add the Freehand one, so Freehand users get
ThumbGate's catastrophic-command, secret and thumbs-down checks in the only place the harness leaves open.

## Verified facts (read from the `freehand-ai` 0.1.3 wheel, `freehand/hooks.py`, and the docs, 2026-12-07)

- A hook is a shell command string under `hooks.pre_bash` in `config.json`; entries are strings or
  `{"command": str, "timeout_s": number}`; default timeout 15 s, capped at 120 s.
- stdin is one JSON line: `{"event": "pre_bash", "session": <id>, "cwd": <dir>, "command": <text>}`.
- Any non-zero exit blocks the command; stderr (else stdout), first 1000 chars, goes to the model as the reason.
- A hook timeout or a hook that cannot start also blocks the command (Freehand fails closed).
- Hooks are user-only: read from the person's `config.json`, never from a repository.
- The model's bash runs as the person, so it can edit `config.json` and remove the hook.
- Config home is `$FREEHAND_HOME` when set, else `~/.freehand`.

## Decisions (answers to the Elephant's own questions, from the repo and memory)

1. Same engine, new thin adapter: map the payload to a Claude `Bash` PreToolUse input, call `gates-engine`
   `runAsync`, map the verdict to an exit code. Only a deny exits non-zero (2). Warnings print on stderr and exit 0.
   The default policy (catastrophic and secrets block, everything else warns) is unchanged.
2. Fail closed when the gate cannot decide, as Pax and Cursor do. Freehand already fails closed on timeout, so
   `init` writes `timeout_s: 60` to leave room for a cold `npx` start.
3. Other events (`on_session_start`, `post_bash`, `post_turn`) exit 0 untouched, so one command can be listed anywhere.
4. Self-protect: deny a shell command that changes `config.json` under a `.freehand` folder (or `$FREEHAND_HOME`),
   because that removes the hook. Honest limit: an agent that runs an interpreter can still do it; this is the same
   limit as every other host adapter.
5. `thumbgate init --agent freehand` merges one entry into the user config, keeps every other key, adds nothing twice,
   leaves a file that is not valid JSON alone and says so.
6. Claims stay small: the adapter checks bash commands that Freehand runs. No claim of benchmark effect, no Microsoft
   endorsement, and the docs say ThumbGate is not affiliated with Microsoft.

## Other Freehand ideas considered and set aside

- Model-visible cost and context meter: ThumbGate does not own the model's context, so nothing to build here.
- Snapshot-before-turn undo: real and useful (it answers the "git status before a work-discarding command" gap in
  the auto-mode notes) but it is new gate logic that overlaps the dejavu-gates thread. Parked as a follow-up.
- Untrusted-repo rule (`AGENTS.md` loads only in trusted folders): Claude Code already has folder trust.
- `shell_environment_policy` secret scrubbing: an env-level control, outside a hook adapter.
