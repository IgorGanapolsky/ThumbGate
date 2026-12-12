# ThumbGate for Freehand

[Freehand](https://github.com/microsoft/FreeHand) (MIT, `pip install freehand-ai`, alpha) is an open-source terminal
agent harness. Its model gets one `bash` tool and no approval prompt or sandbox; Freehand's own security page says a
`pre_bash` hook "sees every command first and can refuse it, which is where a policy of your own goes". ThumbGate's
`freehand-gate` is that hook. ThumbGate is not affiliated with or endorsed by Microsoft or the Freehand authors.

## Set up

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent freehand
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows, or without a global install, use `npx thumbgate init --agent freehand`; npm is frozen at 1.93.0 while it reviews our publishing account, so that gives you an older release.

This adds one `pre_bash` entry to `$FREEHAND_HOME/config.json` (else `~/.freehand/config.json`). Other keys and hooks
are kept, running it twice adds nothing, and a file that is not valid JSON is left alone. Freehand reads hooks only
from your own config, never from a repository. Run it while Freehand is closed (Freehand rewrites that file under a
lock `init` does not take), and again after upgrading to raise a too-short hook timeout.

Manual config:

```json
{
  "hooks": {
    "pre_bash": [
      {"command": "npx --yes --package thumbgate@latest thumbgate freehand-gate", "timeout_s": 60}
    ]
  }
}
```

To remove it, delete that entry from `config.json` in an editor.

## What it does

Freehand sends each bash command to the hook as JSON on stdin. ThumbGate runs the same checks it runs for Claude Code,
Cursor and Pax. A catastrophic command, a secret, or a held thumbs-down rule is refused: the hook exits `2` and its
stderr is the reason Freehand hands to the model. Everything else runs, and the other Freehand events (`post_bash`,
`post_turn`, `on_session_start`) are ignored.

## Limits, stated plainly

- Warnings are silent: Freehand discards a hook's output on exit `0`, so only denials reach the model.
- Fail closed. Freehand blocks a command when its hook times out or cannot start, and ThumbGate blocks when it cannot
  decide, hence `timeout_s: 60` (Freehand's default is 15 s) for a cold `npx` start. Without network access to `npx`,
  bash commands are refused.
- ThumbGate refuses ordinary shell writes to the Freehand `config.json` or `config.lock` (they would remove the hook).
  An interpreter (`python -c`), a glob or a symlink swap can still rewrite it, and a config that stops naming the hook
  or stops parsing is never reported. This guards against mistakes; it is not a sandbox, so use a container for code
  you do not trust, as Freehand's docs advise.
- Checked against Freehand 0.1.3's hook contract. CI feeds the documented payload to the adapter and does not run a
  Freehand binary.
