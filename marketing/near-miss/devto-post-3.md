The expensive agent mistakes are not exotic. They are `terraform destroy` in the wrong directory, a `DROP TABLE` against the wrong connection, or a migration reset that wipes data you needed.

I build ThumbGate, an open-source PreToolUse hook for Claude Code, Cursor and similar agents. I replayed three of those commands through `gate-check` on purpose to capture what it says. Nothing was executed.

![Flow: the agent proposes an infrastructure command, the gate returns a block or an advisory warning](https://raw.githubusercontent.com/IgorGanapolsky/ThumbGate/claude/project-thread-cpcnpi/marketing/near-miss/infra-flow.png)

## 1. terraform destroy

```
terraform destroy -auto-approve
```

Result: **block**.

```
[GATE:terraform-destroy] terraform destroy (and apply -destroy) is blocked
because it tears down real infrastructure. Run it yourself in a terminal if you
mean it.
No override for terraform-destroy: change the command.
```

## 2. DROP TABLE on a table that is not a test table

```
psql $DATABASE_URL -c 'DROP TABLE users CASCADE;'
```

Result: **block**.

```
[GATE:db-drop-table-production] DROP TABLE on a non-test table is blocked. Use a
migration with a rollback path or confirm this is against a test/staging
database.
No override for db-drop-table-production: change the command.
```

The pattern lets names containing test, tmp, temp or staging through. That is a judgment call: it keeps throwaway work unblocked, and it also means a production table called `staging_orders` would slip past. Tell me if you would draw the line elsewhere.

## 3. A Prisma migration reset

```
npx prisma migrate reset --force
```

Result: **warn**.

```
[GATE:schema-migration-approval] WARNING: Database schema migration detected.
Human approval required before this action can proceed.
```

A warning, not a block, because resetting a local dev database is routine. A warning is advisory: the agent receives it as context, but the hook does not stop the command by itself, even though the message says approval is required. If you want it to hard-block, ThumbGate has a strict mode, set with `THUMBGATE_STRICT_ENFORCEMENT=1`.

## The pattern behind the three

Hard blocks have no agent override, so the agent cannot talk its way past them. Warnings are logged and shown to the agent, but they are advisory and do not pause execution. The split is deliberate: only commands that are catastrophic by default are hard blocks.

## Try it

```
npx thumbgate init
```

Free local CLI, MIT licensed: https://github.com/IgorGanapolsky/ThumbGate. Install steps: https://thumbgate.ai/?utm_source=devto&utm_medium=post&utm_campaign=near-miss-3

What destructive command would you add to the block list?
