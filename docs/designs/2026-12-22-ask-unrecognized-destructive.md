# Ask before unrecognised delete commands (`tg-sec-unrecognized-delete`, `tg-sec-data-file-wipe`)

Status: draft. Area: security baseline (`scripts/security-baseline.js`). Linear: AGENT-4021.

## Problem

The security baseline allows a shell command when no rule matches it. Hosted-platform and SaaS CLIs that delete or
reset data therefore run with no question asked when no specific rule names them, for example
`doctl databases delete abc123 --force`, `supabase db reset --linked`, `heroku pg:reset DATABASE --confirm app`,
`railway down --yes` and `stripe customers delete cus_123`. Local database files are exposed the same way:
`truncate -s 0 data.db` and `find . -name "*.db" -delete` are allowed today.

## Proposed design

One general fallback at the end of `checkCommand`, run only when that call added no finding, so a specific rule's
decision (deny or ask, including `terraform destroy` and `flyctl apps destroy x`) always stands. It only asks; it never
denies. Both checks use tier `high`.

- `checkDataFileWipe` (`tg-sec-data-file-wipe`): `truncate` with a size that can shrink the file (an absolute size,
  `-N`, `<N`, `/N` or `-r` reference; `+N`, `>N` and `%N` never shrink), or `find` with `-delete` or
  `-exec`/`-execdir`/`-ok rm|shred|unlink`, aimed at `.db`, `.sqlite`, `.sqlite3`, `.rdb` or `.mdb` files. Not in tmp,
  temp, cache, test, spec or fixture paths, not `Thumbs.db`, and not a negated name (`! -name "*.db"`).
- `checkUnrecognizedDelete` (`tg-sec-unrecognized-delete`): find the program that really runs (through `sudo`,
  `env`, `NAME=value`, npx, pnpm dlx/exec, yarn and `doppler run --`), then read its first four subcommand words for
  delete, destroy, drop, purge, wipe, erase, nuke, truncate, terminate, reset, teardown or deprovision, matched as a
  whole word or a colon segment (`pg:reset`). rm, remove and down count only for hosted platforms (railway, vercel,
  heroku, supabase, fly, aws, gcloud and similar).
- An option's value is skipped (`--name drop_users`), and reading stops at deploy, put, set, list, logs and similar
  words, since what follows names a resource. `--help` anywhere means nothing runs.
- An explicit list of ordinary tools never triggers it: git, grep, interpreters, test runners, build tools, package
  managers, docker, desktop tools, the file tools whose deletes have their own rules, and the tools whose own rule
  decides every delete (kubectl, helm, terraform, pulumi, gh).
- The message names only the tool and the verb (`supabase reset ...`) or fixed text. No other argument is printed,
  since it may be private.

Small choices: a program whose name is only known at run time still asks (named generically), because it cannot be
checked against the ordinary-tool list. A path that is only known at run time is not treated as a database file.

## Alternatives considered

- Deny instead of ask: rejected. A fallback guesses from words, so a person should decide, and a deny would override
  specific rules that deliberately ask.
- A per-tool rule for each CLI: precise but never complete; new CLIs keep appearing. The specific rules stay, and
  this covers the rest.
- Match the verb anywhere in the command: too many false asks (`grep -r delete src`, `pytest -k delete`).

## Files

- `scripts/security-baseline.js`: the two checks and the call at the end of `checkCommand`.
- `tests/unrecognized-destructive.test.js`, registered in `test:security-baseline`.
- `evals/safety/matrix.json`: seven `ask` rows (`B-U1` to `B-U7`).
- `.changeset/ask-unrecognized-destructive.md` (patch).
