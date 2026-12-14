---
"thumbgate": patch
---

Learned rules catch more spellings of the same mistake: a leading `ENV=prod` reads as `--env prod`, `node scripts/migrate.js` / `python3 tools/migrate.py` / `python -m app.migrate` read as `migrate`, `-f`/`-r`/`-y` with no value and `-e <value>` read as `--force`/`--recursive`/`--yes`/`--env` (never where the flag takes a value), `TRUNCATE t` reads as `DELETE FROM t`, and `heroku run "rake db:seed"` reads as its words. Held-out rewordings in the three-arm benchmark: 7 of 10 to 10 of 10, with no new near-miss alarms. A learned thumbs-down rule now warns on every repeat in a session instead of only the first (`THUMBGATE_LEARNED_WARN_REPEAT=once` restores the old behaviour), learned families stored by an older tokenizer are re-derived instead of silently switched off, and `thumbgate capture --stats` / `--summary` no longer spend or get refused by the free daily capture count.
