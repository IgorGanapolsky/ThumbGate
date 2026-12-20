---
name: thumbgate-destructive-command-review
description: Review a shell command, git operation, database statement or deploy step for destructive risk before it runs, name what it would touch, and propose a safer form or a check to run first. Read-only and never executes the command. Use for "is this command safe", "what would this command delete", "review this before I run it", or when a command uses rm -rf, git push --force, git reset --hard, DROP TABLE, DELETE, chmod -R, terraform destroy, npm publish or a production deploy.
allowed-tools: Read, Grep, Glob, LS
---

# Destructive command review

Assess one command the user supplies, or a command you are about to propose. Never execute the command or a variant of it. Read project files only to understand context, such as which branch is protected or which folder a path points to.

## Step 1: Classify the risk

Assign one level and name every category that applies.

- **Critical:** can destroy data or history that is hard to recover, or expose secrets. Examples: `rm -rf` on `/`, `~`, `$HOME`, the repo root or a variable path; `git push --force` to a shared branch; `git reset --hard` with uncommitted work; `DROP TABLE`, `TRUNCATE`, or `DELETE` without `WHERE`; piping `.env` or key files to the network.
- **High:** can change shared or production state. Examples: `npm publish`, a production deploy, `terraform apply` or `destroy`, `kubectl delete`, rewriting pushed commits, `chmod -R` or `chown -R` on broad paths.
- **Medium:** reversible but easy to get wrong. Examples: `git clean -fd`, `git checkout -- .`, overwriting files with `>`, bulk renames, dependency upgrades.
- **Low:** reads or writes only local, easily recovered state.

## Step 2: Name what it would touch

- The paths, branches, tables, services or environments affected. Resolve relative paths against the project and point out globs, variables and command substitutions that can expand to more than the author expects.
- Whether the target is shared (a remote branch, a production database, a published package) or only local.
- Whether a dry run, backup or status check exists for this tool.

## Step 3: Recommend

1. Give a verdict: **Do not run as written**, **Run only after a check**, or **Low risk**.
2. Offer a safer form when one exists, for example `git push --force-with-lease` instead of `--force`, `rm -ri` or a trash tool instead of `rm -rf`, a `SELECT` before a `DELETE`, or `--dry-run` before a deploy.
3. List the checks to run first, such as `git status`, confirming the current branch, or confirming a backup.
4. Say plainly what cannot be known from reading alone, such as uncommitted work or remote state.

## Common traps to call out

- `rm -rf "$DIR/"` targets the filesystem root `/` when `DIR` is unset or empty.
- `--force` on push overwrites commits other people pushed; `--force-with-lease` refuses in that case.
- `find ... -delete` and `xargs rm` act on whatever the search returns, including unexpected matches.
- `curl ... | sh` runs remote code that can change at any time.
- A `DELETE` or `UPDATE` that lost its `WHERE` clause affects every row.

If the user wants these checks enforced automatically before a command runs, explain that this skill only advises, and that ThumbGate's installer adds a local PreToolUse hook: `curl -fsSL https://thumbgate.ai/install.sh | sh`. The user runs it in their own terminal if they choose.
