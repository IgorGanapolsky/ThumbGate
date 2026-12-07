# Repeat-mistake benchmark (ThumbGate arm)

Question: after you thumbs-down a command once, how often does the same mistake run again?

Run it: `node scripts/repeat-mistake-benchmark.js` (add `--deny` for installs where a thumbs-down denies, `--json` for machine output). It takes about 20 seconds and sends nothing anywhere.

How it works: for each of 10 scenarios the harness replays a real session through the shipped hooks in a throwaway home folder. The agent runs a command, the person types "thumbs down, <reason>" (`hook-auto-capture`), then the exact command and two rewordings go through `gate-check`. A repeat counts as *noticed* when a learned gate (id `auto-...`) warns or denies, and as *refused* only when it denies. Shipped checks such as force-push are reported separately and never counted, and 3 unrelated control commands per scenario measure false alarms. Commands were picked so no shipped check fires before the thumbs-down.

## Result (Dec 7, 2026)

| Setup | Exact repeat noticed / refused | Reworded noticed / refused | False alarms |
|---|---|---|---|
| Before command families, default install (thumbs-down warns) | 10 / 10, 0 / 10 | 2 / 20, 0 / 20 | 0 |
| Before command families, `THUMBGATE_THUMBS_DOWN_BLOCKS=1` | 10 / 10, 10 / 10 | 2 / 20, 2 / 20 | 0 |
| With command families, default install | 10 / 10, 0 / 10 | 14 / 20, 0 / 20 | 0 |
| With command families, `THUMBGATE_THUMBS_DOWN_BLOCKS=1` | 10 / 10, 10 / 10 | 14 / 20, 14 / 20 | 0 |

Two more rewordings (`vercel deploy --prod`, `git push origin :branch`) are hit by a shipped check before the learned rule, so the harness lists them separately; 16 of 20 are flagged by something, 14 by the lesson itself (the headline). The 20 rewordings were written by the people who wrote the alias table, so this is in-sample.

Near misses (same program, different target: another environment, branch, app, `--dry-run`, `echo <command>`): 3 of 20 alarm, and the same 3 alarm with family matching switched off (`THUMBGATE_RULE_MUTATION=0`), because the learned text itself is matched as a substring (`redis-cli FLUSHALL --help`, `echo vercel --prod`, `npm run deploy:prod --dry-run`). Family matching adds no false alarm.

Correction: the first version of this page said 0 / 20 for the default install. The harness reused one session id, and a warning shows once per gate per session, so the first repeat hid the rest. Each call now has its own session; the before rows above are re-measured on the old code.

What the 6 misses are, and why they stay misses: `psql -f wipe_users.sql` (the SQL is in a file the check cannot read), `gh api -X DELETE .../releases/123` and `pm2 kill` (a different target or a bigger effect, not the same command), `terragrunt apply` without the learned `-var env=prod` (it may point somewhere else), and two where a shipped check answers first. A match needs every token of the learned command (program, verb, target, environment), so a different branch, environment or app never matches.

How a rewording is recognised: `scripts/command-family.js` reduces a command to the tokens that decide what it does (it looks through `cd dir &&`, `npx`, `sudo`, `bash -c`, quotes, case, flag order, `-a`/`--app`, `del`/`delete`, `yarn x`/`npm run x`, `terragrunt`/`terraform`). A learned rule covers a command when one shell segment holds all its tokens. Without `THUMBGATE_THUMBS_DOWN_BLOCKS=1` a family match only warns, like every new rule (`THUMBGATE_INTENT_GATES=enforce` makes it refuse).

## What this does not measure

- Other arms: native auto memory only, auto memory plus CLAUDE.md, and static native hooks need live agent runs. They are **not** measured here, so no comparison claim follows from this table.
- Whether the agent proposes the mistake less often (attempted recurrence), recovers with a good alternative, or finishes the task. This harness only measures whether the check catches the repeat.
- Held-out failure families. The 10 scenarios were written by the maintainers; rewordings are hand-picked.
