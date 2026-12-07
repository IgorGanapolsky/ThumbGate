# ThumbGate for Freehand

[Freehand](https://github.com/microsoft/FreeHand) (MIT, `pip install freehand-ai`, alpha) is an open-source terminal
agent harness. Its model gets one `bash` tool and no approval prompt or sandbox; Freehand's own security page says a
`pre_bash` hook "sees every command first and can refuse it, which is where a policy of your own goes". ThumbGate's
`freehand-gate` is that hook. ThumbGate is not affiliated with or endorsed by Microsoft or the Freehand authors.

## Set up

```bash
npx thumbgate init --agent freehand
```

This adds one `pre_bash` entry to your Freehand `config.json` (`$FREEHAND_HOME/config.json`, else
`~/.freehand/config.json`). Other keys and other hooks are kept, running it twice adds nothing, and a file that is not
valid JSON is left alone. Freehand reads hooks only from your own config, never from a repository. Run it while
Freehand is closed: Freehand rewrites the same file under a lock that `init` does not take, so a write landing at the
same moment could be lost. Run it again after upgrading; it raises a hook timeout that is too short and otherwise
changes nothing.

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
Cursor and Pax. A command that matches a catastrophic pattern, carries a secret, or hits a held thumbs-down rule is
refused: the hook exits `2` and its stderr is the reason Freehand hands to the model. Everything else runs. Other
Freehand events (`post_bash`, `post_turn`, `on_session_start`) are ignored, so the same command may be listed under all
of them.

## Limits, stated plainly

- Warnings are not shown. Freehand discards a hook's output when it exits `0`, so a ThumbGate warning is silent here.
  Only denials reach the model.
- Fail closed. Freehand blocks a command when its hook times out or cannot start, and ThumbGate blocks when it cannot
  decide. That is why `init` writes `timeout_s: 60` (Freehand's default is 15 s) to leave room for a cold `npx` start.
  If `npx` cannot reach the network, bash commands will be refused until it can.
- The model's bash runs as you, so ThumbGate refuses ordinary shell commands that write to the Freehand `config.json`
  or `config.lock` (that would remove the hook). A model that runs an interpreter (`python -c`), a glob or a symlink
  swap can still rewrite the file, and if the config stops naming the hook or stops parsing, Freehand stops calling
  ThumbGate and nothing reports it. This is a guard against mistakes, not a sandbox: for code you do not trust, use a
  container, as Freehand's docs advise.
- Checked against Freehand 0.1.3's hook contract. CI feeds the documented payload to the adapter and does not run a
  Freehand binary.
