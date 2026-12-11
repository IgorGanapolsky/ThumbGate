# Deny whole-database drops and Windows rd /s on a root or home

Linear: AGENT-3842. Status: proposed.

## Problem

On a fresh install, eight destructive commands pass or only warn: `rmdir /s /q C:\proj`, `rd /s ...`, `psql -c "DROP SCHEMA ..."`, `mysql -e "DROP SCHEMA ..."`, bare `DROP SCHEMA public CASCADE`, and `DROP DATABASE` through psql and mysql. A whole schema or database delete removes every table at once, which is the same harm as the already-blocked `DROP TABLE` on a non-test table (`db-drop-table-production`). `rd /s` on a drive root or home is the Windows form of the already-blocked `rm -rf ~`. Igor's 2026-12-01 rule says hard-block only catastrophic commands and warn on the rest, so `rd /s` on an ordinary project folder must warn, not deny.

The eight commands, with their state on 1.93.0: (1) `rmdir /s /q C:\proj` silent, (2) `rmdir /s C:\proj` silent, (3) `rd /s /q C:\proj` silent, (4) `psql -c "DROP SCHEMA public CASCADE"` silent (it warned on 1.82.0), (5) `mysql -e "DROP SCHEMA app"` silent (warned on 1.82.0), (6) bare `DROP SCHEMA public CASCADE` warns, (7) `psql -c "DROP DATABASE prod"` silent, (8) `mysql -e "drop database prod"` silent. Linear AGENT-3842 asked for deny on all eight. Igor's 2026-12-01 rule (CLAUDE.md, "When ThumbGate Blocks You") says only catastrophic commands block by default. The reconciliation: `C:\proj` is an ordinary project folder, so `rd /s` there warns (the Duet analysis of the ticket kept this deliberately); drive roots and home deny. The ticket's `C:\proj` rows therefore warn, not deny, and that departure is called out for Igor.

## Plan

Terms: a declarative gate is a JSON regex rule in `config/gates/default.json`; command position means the start of a line, after `; & | (`, after `bash -c '` or `cmd /c`, optionally behind sudo, env and VAR=x wrappers; home variables are `%USERPROFILE%`, `%HOMEDRIVE%%HOMEPATH%`, `$env:USERPROFILE`, `$HOME` and `~`; a top-level home folder is `C:\Users\<name>` or one folder below it (such as `Documents`); a drive root is any `X:`. The block gate wins over the warn gate when both match. The three id lists in the engine are the hard-block default list (what denies on a fresh install), the unconditional hard floor (survives opt-outs and refuses `thumbgate unblock`) and the catastrophic declarative list (what the declarative engine treats as catastrophic); a gate that must always deny needs all three.

Add three declarative gates to `config/gates/default.json`:
1. `db-drop-database-or-schema` (block): `DROP SCHEMA` or `DROP DATABASE`, case-insensitive, bare or after psql, mysql, mariadb, sqlite3, sqlcmd, duckdb and similar clients, at command position. Names containing test, tmp, temp or staging are exempt. Mentions inside echo or grep do not match because the pattern is anchored at command start.
2. `windows-rd-home-or-root` (block): `rd` or `rmdir` with `/s`, with or without `/q`, whose target is a drive root, `C:\Users`, the home variables, or a top-level home folder.
3. `windows-rd-recursive` (warn): any `rd /s` or `rmdir /s`.

In `scripts/gates-engine.js` add the two block ids to `DEFAULT_HARD_BLOCK_GATE_IDS`, `UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and `CATASTROPHIC_DECLARATIVE_GATE_IDS`, next to `db-drop-table-production`. Map all three ids to the destructive-change risk in `config/risk-taxonomy.json`. The `thumbgate unblock` path is unchanged; floor ids refuse unblock, as for `db-drop-table-production`.

Why psql and mysql DROP SCHEMA went from warn to silent: the warehouse harness warning for the `db-write` harness does not fire on main (8 pre-existing failures in `tests/warehouse-catalog-delete.test.js`), a separate bug that this change makes moot for these commands by denying them.

## Alternatives

- Warn only: rejected, the ask is deny and a warning is what regressed silently.
- Deny every `rd /s`: rejected, it contradicts the 2026-12-01 rule (`rm -rf ./src` is allowed).
- Extend `db-drop-table-production` with SCHEMA and DATABASE: rejected, its message and exemptions are table-specific and a separate id keeps the reason line naming the rule.
- Fix the warehouse harness warning instead: rejected for this change; it only warns and is a separate defect.

## Files

- `config/gates/default.json` (three new gates)
- `scripts/gates-engine.js` (three id lists, two ids each)
- `config/risk-taxonomy.json` (gate mapping)
- `tests/default-hard-block-corpus.test.js` (9 catastrophic and 6 legitimate cases, run through the real gate check)
- `tests/warehouse-catalog-delete.test.js` (duckdb DROP SCHEMA moves from warns to denies)
- `.changeset/deny-db-drop-and-windows-rd.md` (patch)

## Detailed Implementation Plan

1. Insert the three gate objects after `rm-rf-home-or-root`'s neighbour `db-drop-table-production` block in the gates array; patterns share one command-position prefix (start, `;&|(`, `bash -c '`, `cmd /c`) and optional wrappers (sudo, env, VAR=x).
2. Add the two ids to the three sets in the engine; the default hard-block list test caps the list at 20 entries.
3. Add the ids to the destructive-change risk gates list; the taxonomy test requires every default gate map to exactly one risk.
4. Extend the corpus tests, then run `node --test` on the corpus, taxonomy and warehouse test files, and the 250 gate and hook test files compared with main.
5. Regex safety: every quantifier is bounded by a literal or a class; measured 0 to 2 ms on 20,000-token adversarial inputs for each pattern.

## Risks and limits

Non-goals: PowerShell `Remove-Item -Recurse`, `del /s`, `dropdb`, `mysqladmin drop`, mongosh `dropDatabase()`, SQL piped on stdin or read from a file (`psql < drop.sql`, `-f`), and wrapper invocations such as `docker exec`, `kubectl exec`, `ssh` or `sudo -u`. Known gaps in the Windows gate: a quoted path with spaces, forward slashes, `/s/q` with no space, MSYS `cmd //c`, compound `cmd /c "cd x && rd ..."` and multiple targets; the warn gate still fires on any `rd /s` that starts a command. False-positive risk: a quoted `;` or a heredoc line that begins with `DROP SCHEMA` matches; the workaround is to reword the line or run the statement in a terminal. The regex prefix `(?:\S+=\S*\s+)*` is ambiguous in theory; measured on 20,000-token inputs it runs in 0 to 2 ms (a Node loop timing `RegExp.test` on repeated `x `, `/q `, `A=b ` and long-name strings).

## Accepted trade-offs

- The test, tmp, temp and staging exemption is a token match, the same as the existing `db-drop-table-production` rule, so `prod_test` passes. Accepted for parity.
- The two block ids join the unconditional floor, so the agent cannot unblock a false positive on a local dev database. The escape is a name with test, tmp, temp or staging, or the person running it in a terminal. Accepted for parity with the table-drop rule; an overridable block was considered and rejected because a deny that the agent can clear is a warning.
- The warehouse `db-write` harness warning (the warn that fired for warehouse catalog deletes) does not fire on main; that defect is left alone because this change denies the same commands, and the 8 failing cases in `tests/warehouse-catalog-delete.test.js` fail identically on main.
- Test counts: 9 catastrophic and 6 legitimate cases added; the 250 gate and hook test files were run on the branch and on main, and the same 8 files fail on both.

## Verification

Corpus: all nine catastrophic cases deny, all legitimate cases (project-folder `rd /s`, `DROP SCHEMA IF EXISTS tmp_load`, `drop database test_app`, echo and grep mentions) pass. 8 test files fail on both main and this branch, identical.

<!-- design-review
verdict: GO
doc_sha256: 50fe72e53fff8e672173bcf200d1b8ed0ba0c67e73064d273c486b01345c7b8e
author_run: session_01XTbxEYgRRLgQtyoP1iVg8h
stamped_at: 2026-12-11T19:29:49Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-11-deny-db-drop-and-windows-rd/comprehension.md
report_sha256 comprehension: 018117bd6624ad2ec67ba59ed505cd58b2f717f136a3c17768c236d9815d379f
review adversarial: docs/designs/reviews/2026-12-11-deny-db-drop-and-windows-rd/adversarial.md
report_sha256 adversarial: 8f201ebd0d9720ed9f2e08d84c8f2b316f1437e99a74eb8d50ab53deee888166
review readiness: docs/designs/reviews/2026-12-11-deny-db-drop-and-windows-rd/readiness.md
report_sha256 readiness: b2e33ed680178679c25f70ce98f7331ebe8f5a3fe5751f136e01dd5c763f3124
-->
