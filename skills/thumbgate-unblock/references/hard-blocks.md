# Gates that never unblock

These refuse a call by default and `npx thumbgate unblock` refuses to override them:

| Gate | What it stops | Change the command to |
| --- | --- | --- |
| `force-push`, `shared-tree-force-default-branch` | Rewriting shared history | Push a new commit, or `--force-with-lease` on your own branch |
| `git-reset-hard`, `git-clean-force` | Losing uncommitted work | `git stash`, `git restore <file>`, `git clean -n` first |
| `rm-rf-home-or-root`, `find-delete-broad` | Deleting home or the disk | Name the exact directory inside the project |
| `db-drop-table-production` | Dropping production tables | Run against a dev database, or write a migration |
| `cloud-bulk-delete`, `terraform-destroy`, `kubectl-bulk-delete`, `docker-system-prune-all` | Wiping infrastructure | Target one resource by name |
| `secret-exfiltration`, `canary-file`, a pasted database password | Leaking credentials | Read secrets from environment variables, never send them out |
| `self-protect-*` | Switching off ThumbGate itself | Leave the hooks and the guard process alone |

Everything else warns by default. It only blocks under `THUMBGATE_STRICT_ENFORCEMENT=1` or when listed in
`THUMBGATE_HARD_BLOCK_GATES`, and that is what an override undoes.
