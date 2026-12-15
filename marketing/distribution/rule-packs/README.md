# ThumbGate rule packs

Three extra-gate files for the free ThumbGate CLI. Each gate denies a shell command the built-in set only warns on or does not cover. Every command below is covered by `tests/rule-packs.test.js`, which also checks that the built-in gates alone do not already deny it and that safe lookalikes still pass.

Install ThumbGate first: `npx thumbgate init --agent claude` (Cursor and Codex work the same way).

## Packs

| File | Gates | Denies |
|------|-------|--------|
| `claude-code-cursor-starter.json` | 6 | `rm -r $HOME/.aws`, `rm -rf .git`, remote branch deletes (`git push origin --delete x`), `git branch -D main`, `git checkout .` / `git restore .` / `git stash clear`, `chmod -R 777` |
| `known-footguns.json` | 5 | `git push origin +branch` (a force push by refspec), `aws s3 sync --delete`, `aws ec2 terminate-instances` / `rds delete-db-*` / `dynamodb delete-table` / `cloudformation delete-stack` and similar, `terraform apply -auto-approve`, `alembic downgrade base`, `knex migrate:rollback --all`, `flyway clean`, `rails db:migrate VERSION=0` |
| `database-safety.json` | 4 | `TRUNCATE` and `DELETE FROM x` with no WHERE through `psql`/`mysql`/`sqlite3`, `prisma migrate reset`, `rails db:drop`, `manage.py flush`, `dropdb`, `redis-cli FLUSHALL` |

## Use

Point ThumbGate at the file for one session:

```
export THUMBGATE_EXTRA_GATES=/path/to/claude-code-cursor-starter.json
```

Or install it for every session by copying the gates into `~/.config/thumbgate/extra-gates.json` (the file ThumbGate reads when `THUMBGATE_EXTRA_GATES` is not set). To run several packs, merge the `gates` arrays into one file.

If a gate blocks something you really want, the agent runs `npx thumbgate unblock <gate-id> --reason "<why>" --ttl 1h`. The block message names the id.

## What this does not do

- It covers the Bash tool only. It is pattern matching on the command text, so a command hidden inside a script file, an encoded string or another tool is not seen.
- It does not replace backups or server-side branch protection.
- Learned rules from your own thumbs-down still need Pro to stay active past the third.

Teams: ThumbGate also runs a request-only 14-day team pilot at https://thumbgate.ai/pilot?utm_source=rule_pack. Individuals who want every learned rule active: https://thumbgate.ai/pro?utm_source=rule_pack.
