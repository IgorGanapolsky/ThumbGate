---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-command-family-matching.md
doc_sha256: 0f8f4b2cbf66b77e825c7f6d6194bd337f6ac41ca546a066b2190628949c9428
reviewer_run: subagent:32981126fcbb
verdict: GO
blockers: 0
---

Reviewer report, copied as delivered (fresh subagent, no project context):

The design's central claim is that "any missing token always stops a match, which keeps false alarms at zero". That was checked by hand tracing (no shell). I read the design, `scripts/command-family.js`, `rule-mutation.js`, `gates-engine.js`, the benchmark and the tests.

BLOCKERS: None. Family matching is behind the Law 12 downgrade to warn by default. The only path that can refuse is opt-in: THUMBGATE_THUMBS_DOWN_BLOCKS=1 on hardDeny gates. The Majors are still real defects, and some contradict the doc's own invariants.

MAJOR
1. `-h` is treated as a dry-run flag, which gives a trivial bypass. Learned `redis-cli FLUSHALL` does not cover `redis-cli -h prod.redis.internal FLUSHALL`, because `-h` is the host flag. The doc argues at length for keeping `-n` and then ships `-h`, which is the same problem. Fix: drop `-h`, or apply it per program.
2. `--dry-run=false` and `--check=false` bypass the match. `--flag=value` is split into `--dry-run` and `false`, and the first part is in HARMLESS_FLAGS, so `vercel --prod --dry-run=false`, which really runs, is excused.
3. `git -C dir` is dropped, which contradicts the doc's invariant that things that pick the target are kept. Learned `git -C repo1 reset --hard` matches `git -C repo2 reset --hard`.
4. Token matching ignores positional order. Learned `cp prod.env .env` matches `cp .env prod.env`. The same goes for `mv`, `rsync`, `ln -s`.
5. The program's path is discarded. Learned `./scripts/deploy.sh prod` matches `./other/deploy.sh prod`.
6. Common prefix and wrapper forms defeat the matcher, so the 14/20 figure is optimistic for real use: `sudo -u deploy vercel --prod`, `env -i`, `timeout 60 cmd`, `nice -n 5 cmd`, `xargs`, `eval`, `$(...)`; redirections and `|| true`; a learned `npm run deploy:prod 2>&1` stores `2>&1` as a required token. The doc covers only `bash -c`; Risks should mention that bypass is easy.
7. Nothing enforces a TOKENIZER_VERSION bump.
8. The false-alarm evidence is thin for the opt-in refusal path: 3 controls and 2 near-misses per scenario, all hand-written by the same maintainers. Findings 3, 4 and 5 would all have passed that benchmark.

NITS
- The aliases `-a`, `-r`, `-f` and `-e` are global, not per program. Learned `docker logs -f web` equals `docker logs --force web`.
- Learned two-token commands such as `git push`, `npm install` and `terraform apply` cover every use. The literal substring already did that, so this is no regression, but say so in Risks.
- `cwd` leaks across subshells.
- Standard compliance is good: the doc has problem, goals and non-goals, architecture, alternatives with technical reasons, risks and accepted trade-offs.
- Where the doc is correct: the gates-engine.js:3989 change matches the doc, the intentFor ordering matches, and version gating in intentMatches works as described.

VERDICT: GO

## Resolution

An earlier adversarial round on a previous revision was NO-GO with four Blockers (target-bearing context dropped: cd directory, VAR=value, path components, case; an arbitrary segment chosen for a compound learned command; no program anchor or dry-run guard; trivial controls as the only false-alarm evidence). All four were fixed before this round (tokens keep cwd, env prefixes, full paths and branch case; compound commands get no family; same-program anchor and a dry-run disqualifier; near-miss negatives in tests and the benchmark).

This round: Majors 1 to 5 fixed in code with tests (`-h` removed from the harmless set; `--dry-run=false` runs; `git -C` kept as a cwd token; cp, mv, ln, rsync, scp, rename, diff get no family; a path program keeps its path). Major 6: redirections are now ignored; wrappers with arguments, xargs, eval and `$(...)` are recorded as non-goals and a Risk. Major 7: a comment above TOKENIZER_VERSION says when to bump it; accepted as a review rule, written in Accepted trade-offs. Major 8: recorded in Accepted trade-offs and Risks. Nit: short-flag aliases are now per program. Two-token commands and the cwd subshell leak are accepted.
