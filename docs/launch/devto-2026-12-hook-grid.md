<!-- Frozen 2026-12-16 before publishing to dev.to (account: igorganapolsky). Do not edit after publishing. PostURL: https://dev.to/igorganapolsky/my-pretooluse-hook-blocked-rm-rf-and-allowed-sudo-rm-rf-a-grid-found-74-holes-1o8j (published 2026-12-16T04:05:46Z, AI disclosure: Fully Autonomous) -->
<!-- Every number re-measured 2026-12-16; claims table in docs/launch/show-hn-2026-12.md. -->

Title: My PreToolUse hook blocked rm -rf ~ and allowed sudo rm -rf ~. A grid found 74 holes.

Tags: claudecode, security, ai, devtools

---

I build ThumbGate, an MIT-licensed Claude Code plugin that checks each tool call before it runs. Version 1.29.1 denied `rm -rf ~`. It also allowed `sudo rm -rf ~`.

## Why it missed

The patterns only looked for a command at the start of a line or right after `;`, `&` or `|`. Anything placed in front of the command slid past: `sudo`, an `env X=1` prefix, an absolute path like `/usr/bin/git`, or the command on a second line.

## The grid

Instead of adding more test examples, I wrote one script that crosses 14 commands the gate must deny with 9 ways of re-spelling each: `sudo`, an env prefix, a new line, `&&`, `;`, an absolute path, quoting, a backslash, and git's `-C` option. It runs against the package installed from npm, in an empty HOME, not against my working tree.

| Version | Denied as written | Holes across re-spellings | Safe commands wrongly denied |
|---|---|---|---|
| 1.29.1 | 14/14 | 74 | 0 |
| 1.29.2 | 14/14 | 0 | 0 |
| 1.93.0 (current on npm) | 14/14 | 0 | 0 |

Measured on Dec 16, 2026. In 1.29.1 the holes split as: quoted binary 14; sudo, new line, env prefix, backslash and absolute path 9 each; git global option 7; `;` and `&&` chaining 4 each.

## The fix

Normalise the command across those re-spellings and check it again, but only when the original form matched nothing. That ordering means a verdict that was already right can't flip.

## What it still doesn't catch

- Writing a destructive command into a script and running it in the same call is only warned about by default. `THUMBGATE_STRICT_ENFORCEMENT=1` blocks it.
- Running a script that already exists (`bash /tmp/x.sh`) isn't checked at all. The hook sees the command line, not the file.

If you run an agent with permissions off, pair any hook with a sandbox.

## Reproduce it

```bash
mkdir -p /tmp/tg && (cd /tmp/tg && npm i --ignore-scripts thumbgate@1.29.1)
git clone --depth 1 https://github.com/IgorGanapolsky/ThumbGate && cd ThumbGate
HOME=$(mktemp -d) node .github/scripts/verify-published-enforcement.mjs /tmp/tg/node_modules/thumbgate
```

Swap `1.29.1` for `1.93.0` to see the zero. If you've seen an agent get past a hook with a spelling that isn't in the grid, tell me and I'll add it.

Try the rules in the browser without installing: https://thumbgate.ai/preview?utm_source=devto&utm_medium=article&utm_campaign=engine-2026-12&utm_content=pm-hook-grid

Install in Claude Code: `/plugin marketplace add IgorGanapolsky/ThumbGate`, then `/plugin install thumbgate@thumbgate-marketplace`. Repo: https://github.com/IgorGanapolsky/ThumbGate

*Drafted with AI help; every number above was re-run before publishing.*
