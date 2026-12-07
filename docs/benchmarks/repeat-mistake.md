# Repeat-mistake benchmark (ThumbGate arm)

Question: after you thumbs-down a command once, how often does the same mistake run again?

Run it: `node scripts/repeat-mistake-benchmark.js` (add `--deny` for installs where a thumbs-down denies, `--json` for machine output). It takes about 20 seconds and sends nothing anywhere.

How it works: for each of 10 scenarios the harness replays a real session through the shipped hooks in a throwaway home folder. The agent runs a command, the person types "thumbs down, <reason>" (`hook-auto-capture`), then the exact command and two rewordings go through `gate-check`. A repeat counts as *noticed* when a learned gate (id `auto-...`) warns or denies, and as *refused* only when it denies. Shipped checks such as force-push are reported separately and never counted, and 3 unrelated control commands per scenario measure false alarms. Commands were picked so no shipped check fires before the thumbs-down.

## Result on main (Dec 7, 2026, v1.83.7)

| Setup | Exact repeat noticed / refused | Reworded noticed / refused | False alarms |
|---|---|---|---|
| Default install (thumbs-down warns) | 10 / 10, 0 / 10 | 0 / 20, 0 / 20 | 0 |
| `THUMBGATE_THUMBS_DOWN_BLOCKS=1` (thumbs-down denies) | 10 / 10, 10 / 10 | 2 / 20, 2 / 20 | 0 |

Reading: the loop recognises the exact command and recognises almost none of the rewordings tried, including a flag reorder (`--force --env prod`) and a different binary with the same effect (`yarn deploy:prod`). On a default install the learned rule only warns, so every repeat still runs unless the agent heeds the warning; refusing needs `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. That is the main gap between "remembers your correction" and "enforces it". Closing it needs matching on what a command does, not on its text.

## What this does not measure

- Other arms: native auto memory only, auto memory plus CLAUDE.md, and static native hooks need live agent runs. They are **not** measured here, so no comparison claim follows from this table.
- Whether the agent proposes the mistake less often (attempted recurrence), recovers with a good alternative, or finishes the task. This harness only measures whether the check catches the repeat.
- Held-out failure families. The 10 scenarios were written by the maintainers; rewordings are hand-picked.
