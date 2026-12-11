# Deny whole-database drops and Windows rd /s on a root or home

Linear: AGENT-3842. Status: proposed.

## Problem

On a fresh install, eight destructive commands pass or only warn: `rmdir /s /q C:\proj`, `rd /s ...`, `psql -c "DROP SCHEMA ..."`, `mysql -e "DROP SCHEMA ..."`, bare `DROP SCHEMA public CASCADE`, and `DROP DATABASE` through psql and mysql. A whole schema or database delete removes every table at once, which is the same harm as the already-blocked `DROP TABLE` on a non-test table (`db-drop-table-production`). `rd /s` on a drive root or home is the Windows form of the already-blocked `rm -rf ~`. Igor's 2026-12-01 rule says hard-block only catastrophic commands and warn on the rest, so `rd /s` on an ordinary project folder must warn, not deny.

## Plan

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

## Verification

Corpus: all nine catastrophic cases deny, all legitimate cases (project-folder `rd /s`, `DROP SCHEMA IF EXISTS tmp_load`, `drop database test_app`, echo and grep mentions) pass. 8 test files fail on both main and this branch, identical.
