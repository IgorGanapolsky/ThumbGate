# Gates that never unblock

These refuse a call by default and `npx thumbgate unblock` refuses to override them:

| Gate | What it stops | Change the command to |
| --- | --- | --- |
| `force-push`, `shared-tree-force-default-branch` | Rewriting shared history | Push a new commit or a new branch name. The default gate denies `--force-with-lease` too. If a rewrite is truly needed, stop and tell the person the branch, the expected remote SHA and why; they run it in their own terminal (`--force-with-lease=<branch>:<sha>`) |
| `git-reset-hard`, `git-clean-force` | Losing uncommitted work | `git stash`, `git restore <file>`, `git clean -n` first |
| `rm-rf-home-or-root`, `find-delete-broad` | Deleting home or the disk | Name the exact directory inside the project |
| `db-drop-table-production` | Dropping production tables | Run against a dev database, or write a migration |
| `cloud-bulk-delete`, `terraform-destroy`, `kubectl-bulk-delete`, `docker-system-prune-all` | Wiping infrastructure | Target one resource by name |
| `secret-exfiltration`, `canary-file`, a pasted database password | Leaking credentials | Read secrets from environment variables, never send them out |
| `self-protect-*` | Switching off ThumbGate itself | Leave the hooks and the guard process alone |

Everything else warns by default. It only blocks under `THUMBGATE_STRICT_ENFORCEMENT=1` or when listed in
`THUMBGATE_HARD_BLOCK_GATES`, and that is what an override undoes.

## Money, outbound-send and other never-demoted floors

`financial-control`, `outbound-email-send`, `outbound-off-brand-vertical-block`, `oneshot-control`, `oneshot-goal-done`, `mabl-failure-honesty` and the rest of the engine's never-demoted floors (`isNeverUnblockable` in `scripts/gates-engine.js`) are refused by `thumbgate unblock` too, and an override written straight to the store does not demote them. A spend or an outbound send needs the person's own approval for that exact action, never an agent's override.

## Secret-scan false positive on a commit

When `secret-exfiltration` refuses a `git commit` and the flagged file holds no real key (a regex fixture, an example
value), run `npx thumbgate unblock secret-path <file> --reason "<why it is not a key>"`. It pins only the lines flagged
today; a new or changed key line in that file, and any private key block, still block.
