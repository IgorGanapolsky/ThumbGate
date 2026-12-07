# Command-family matching for learned rules

## Problem

ThumbGate is a pre-action check for AI coding agents: before a tool call such as a shell command runs, a PreToolUse hook compares it with learned and built-in "gates". When a person types a thumbs-down on a command, ThumbGate learns a gate whose pattern is the literal text of that command. The same action written another way slips past it.

Measured with the repeat-mistake benchmark (`node scripts/repeat-mistake-benchmark.js`: 10 scenarios, each learned from one thumbs-down, then the exact command, 2 hand-written rewordings and 2 near-miss commands are replayed through the real hooks): the learned rule noticed the exact repeat 10 of 10 times and the rewordings **2 of 20** times, on the default install and with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. (An earlier published figure of 0 of 20 was wrong: a warning shows once per gate per session and the harness reused one session, so the first repeat hid the rest. The 2 of 20 is the old code re-measured with one session per call.) Typical misses: `--force --env prod` for `--env prod --force`, `yarn deploy:prod` for `npm run deploy:prod`, `cd scripts && node migrate.js` for `node scripts/migrate.js`, `-a` for `--app`, `pm2 del` for `pm2 delete`.

This is the gap between "remembers your correction" and "enforces it", and outside reviews of thumbgate.ai in Dec 2026 named it as the missing proof.

Goals: raise rewordings noticed by the learned rule from 2 of 20 toward 16 of 20 (the original target, which counted any rewording flagged), with no new false alarms on the in-sample controls (3 unrelated commands and 2 near-miss commands per scenario). The published headline counts only the learned rule noticing; this change reaches 14 of 20 on that count and 16 of 20 if the 2 that a built-in check already answers are added, so the 16 target is met only on the broader count. Publish before and after.

Non-goals: effects that leave the command text (`psql -f wipe.sql`); changing which gates block by default; anchoring the existing literal-text pattern.

Terms: a *gate* is a rule with a pattern and an action (warn or block). An *intent* is an extra description stored on a learned gate of what its command does, so other spellings can match (`scripts/rule-mutation.js`). *Law 12* is the project rule "new gates ship warn-only": a match that comes only through the intent warns unless `THUMBGATE_INTENT_GATES=enforce`. `hardDeny` is set on a gate learned from a person's own typed thumbs-down (not from an agent's feedback); with `THUMBGATE_THUMBS_DOWN_BLOCKS=1` such a gate refuses the exact command.

## Technical Plan

### What a family is

New module `scripts/command-family.js`. A command is split into shell segments (on `&&`, `||`, `;`, `|`, newline, never inside quotes; backslash-newline joins lines; `bash -c "..."` is expanded into its own segments; surrounding `( )` removed). Each segment becomes `{ prog, tokens }`:

- Wrappers dropped: `sudo`, `nohup`, `time`, `command`, `exec`, `env`; `npx`/`bunx` and `npm exec`/`pnpm dlx`/`yarn dlx` run the command that follows. `git -C dir` and `git -c k=v` are skipped.
- Things that pick the target are kept as tokens, never dropped: `VAR=value` prefixes (`env:AWS_PROFILE=prod`); the working directory from `cd` (a relative file argument absorbs it, so `cd scripts && node migrate.js` and `node scripts/migrate.js` are both `scripts/migrate.js`; for a command with no file argument it becomes a `cwd:infra/prod` token); full paths and branch names with their case (`Release/x` is not `release/x`).
- Plain words are lowercased (`FLUSHALL` is `flushall`); long flags are lowercased; short flags keep their case (`-D` is not `-d`, `-X` is not `-x`).
- Package runners: `npm run x`, `npm run-script x`, `yarn x`, `pnpm x`, `pnpm run x`, `bun run x` become `run x`; install, add, remove, upgrade, publish and the other package verbs keep their runner name.
- Short-flag aliases are per program (`-a` is `--app` only for heroku, `-f` is `--force` only for rm, git, cp, mv; `-e` is never aliased); long ones global: `--environment` is `--env`; `del`, `remove`, `destroy`, `run:detached` map to `delete` or `run`; `terragrunt`, `tofu` map to `terraform`; `--flag=value` and `-var=a=b` split into flag and value; `git branch -D` is `--delete --force`; `rm -rf`, `-fr` and `-r -f` give the same tokens (bundle expansion only for `rm`, `git`, `cp`, `mv`, because `-var` in terraform is not four flags). Programs where argument order is the meaning (`cp a b`, `mv`, `ln`, `rsync`, `scp`, `diff`) get no family. Redirections (`2>&1`, `>/dev/null`) are ignored. `git -C <dir>` keeps the directory as a `cwd:` token..
- Noise flags that change printing or confirmation only are dropped: `--yes`, `--quiet`, `--silent`, `--verbose`, `--no-input`, `--async`, `--no-color`, `--`, `--non-interactive`, `--terragrunt-non-interactive`. `-v`, `-q`, `-y` are kept (`docker compose down -v` deletes volumes).
- Two effect rules add one more family, on the candidate side, for a segment that spells the same effect another way (the learned side keeps its own tokens): `gh api -X DELETE .../releases/<id>` adds `gh release delete`; `git push <remote> :<ref>` and `git push <remote> --delete <ref>` add `git branch --delete --force <ref>`.

A gate holds one intent. `intentFor` tries delete-path, then force-push, then command-family, then the older `command-words` (which a compound command falls through to). `learnedFamily(command)` returns the tokens of a learned command only when it has exactly one real step (not counting `cd`) and at least 2 tokens. For `a && b` it returns nothing: we cannot know which half was the mistake, and guessing would flag every use of the other half. Such a gate keeps its exact-text behaviour.

`familyCovers(tokens, command)` is true when at least one segment family of `command` (1) has the same program as the learned command (`echo vercel --prod` and `xargs echo ...` do not match `vercel --prod`), (2) holds every learned token, in any order, and (3) carries none of `--dry-run`, `--dryrun`, `--noop`, `--help`, `-help`, `-h`, `--version`, `--check`, `--plan` unless the learned command had it. Extra flags on the candidate otherwise never stop a match; any missing or different token (another environment, directory, branch, app, script) always does.

### Where it plugs in

`rule-mutation.js` already records an `intent` when reworded variants get past the literal pattern, and `matchGate` in `scripts/gates-engine.js` already consults `intentMatches` when the pattern fails. Add one intent kind, `{ kind: 'command-family', v, tokens }`, returned by `intentFor` after the delete-path and force-push kinds and before the old `command-words` fallback, and handled in `intentMatches`. `v` is the tokenizer version: a stored family from another version never matches, so changing aliases later cannot make old gates misfire; they keep their exact-text behaviour until re-learned. Gates stored without an intent are not back-filled.

### What a family match does

Law 12 stays: an intent-only match warns (`gateForIntentMatch`). One change in `scripts/gates-engine.js`: when the person has set `THUMBGATE_THUMBS_DOWN_BLOCKS=1`, the gate is `hardDeny` and its intent is `command-family`, `gateForIntentMatch` returns the gate unchanged, so the family match refuses like the exact one. It is the same code path that already returns the gate when `THUMBGATE_INTENT_GATES=enforce`; nothing else about default enforcement changes, and the default install still only warns. A refusal can be released the usual way (`thumbgate unblock <gate id>`).

### Measurement

Each benchmark call has its own session id (baseline keeps `bench`, which the capture needs). The headline number is rewordings **noticed by the learned rule** (a gate id starting `auto-` in the hook output). A *shipped check* is a built-in gate that ships with ThumbGate (for example the force-push or branch-delete checks) as opposed to a gate learned from a thumbs-down; when one fires first, the output carries its id, so the learned rule cannot be seen and the benchmark does not credit it. Those rewordings (not counted in the 2 of 20 baseline) are reported separately and are not added to the headline. Near-miss commands (same program, different target: another environment, branch, app, `--dry-run`, `echo <command>`, a sibling script) are replayed per scenario and counted as false alarms if a learned rule warns or refuses. The rewordings were written by the maintainers who wrote the alias table, so the result is in-sample.

Expected after, from a run on this branch: 14 of 20 noticed (14 of 20 refused with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`), 2 more answered by a shipped check, 0 false alarms on controls. Near misses: 3 of 20 alarm, all three also alarm with family matching off (`THUMBGATE_RULE_MUTATION=0`) because the existing literal pattern is an unanchored substring (`redis-cli FLUSHALL --help`, `echo vercel --prod`, `npm run deploy:prod --dry-run` contain the learned text); family matching adds none. So 14 of 20 is the learned-only headline and falls short of the 16 goal by the 2 that a shipped check pre-empts; 16 of 20 are flagged by something. The 4 true misses: `psql -f file.sql` (SQL in a file), `gh api -X DELETE .../releases/123` after learning `gh release delete v1.2.0` (a different release id: the effect rule only covers a learned command without a tag), `pm2 kill` (bigger effect), `terragrunt apply` without the learned `-var env=prod`.

### Risks and mitigations

- False refusal under `THUMBGATE_THUMBS_DOWN_BLOCKS=1`: mitigated by the same-program and all-tokens rule, target-bearing tokens kept, dry-run disqualifier, compound commands excluded, near-miss negatives in tests and benchmark; a person can run `thumbgate unblock <id>`.
- Latency: `familyOf` runs a few string passes per gate per PreToolUse call, only for gates that carry a family intent and only after the literal pattern already failed.
- Stale data: `v` guards tokenizer changes. No back-fill, so existing gates gain nothing until re-learned.
- Bypasses stay easy: wrappers with arguments (`sudo -u x`, `timeout 60`, `nice -n 5`), `xargs`, `eval`, `$(...)`, pipes of a learned compound command and scripts the gate cannot read are not looked through. They are non-goals; the rule falls back to exact text. A learned two-token command (`git push`, `terraform apply`) covers every use of it, as the literal substring already did.
- Over-trust: the benchmark says 14 of 20 on maintainer-written rewordings; no claim about held-out rewordings is made.

### Tests

`tests/command-family.test.js`: positive pairs per rule; near-miss negatives (different directory, `AWS_PROFILE`, monorepo sibling, branch case, `--dry-run`, `-help`, `echo`/`xargs` prefix, `docker down -v`, `git clean -X`); compound learned commands get no family; bash -c chains, `npm exec`, `git -C`, `git push --delete`, line continuations, `-var=a=b`, rm bundles; gh api effect rule with a tag-less learned command; `yarn remove` is not a script. `tests/rule-mutation.test.js` (the `intentFor and variantsFor` test) now expects `command-family` for `npm publish --tag latest`. The benchmark test keeps passing.

## Alternatives

1. Embedding or model judge per command. Rejected: not deterministic, hot-path cost, unbounded false alarms.
2. Loosen the regex built from learned text. Rejected: cannot see `yarn` for `npm run`, wrappers or aliases; prefix matching raises false alarms.
3. Per-program parsers (one for git, one for terraform). Better precision, much more code; the head-anchored token rule plus per-spelling aliases is the cheap middle, and per-program parsers can replace it later behind the same `command-family` kind.
4. An ordered match of the learned tokens. Rejected: flag order is the rewording we want to catch.
5. Refuse family matches by default. Rejected: Law 12; only the person who set `THUMBGATE_THUMBS_DOWN_BLOCKS=1` has asked for refusals.

## Accepted trade-offs

- A learned command with a specific target (`gh release delete v1.2.0`) does not cover the same delete through the API with a different id.
- `terragrunt apply` without the learned `-var env=prod` is not covered; it may point elsewhere.
- Rewordings are hand-picked and in-sample; held-out families are not measured.
- Three near-miss alarms come from the existing substring pattern, not from this change; anchoring it is a separate gate-logic change.
- `-n` and `-h` are not treated as dry-run or help flags (`redis-cli -n 0` is a database, `-h` is a host); a tokenizer-version bump after a table change is a review rule, not an automated test.

## Files

- `scripts/command-family.js` (new): tokenizer, aliases, effect rules, `familyOf`, `learnedFamily`, `familyCovers`, `TOKENIZER_VERSION`.
- `scripts/rule-mutation.js`: `command-family` intent in `intentFor` and `intentMatches`.
- `scripts/gates-engine.js`: `gateForIntentMatch` keeps a `command-family` match as a refusal for a `hardDeny` gate when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`.
- `scripts/repeat-mistake-benchmark.js`: one session per call, near-miss commands, shipped-check count, exports `world` and `hook`.
- `tests/command-family.test.js` (new), `tests/rule-mutation.test.js`, `package.json` (file list and test list), `docs/benchmarks/repeat-mistake.md`, `.changeset/command-family-matching.md`.

<!-- design-review
verdict: GO
doc_sha256: a765d75d8c1e7044225f2527c1bc38c591c4e56a3c1ebc10651603d5e9965caf
author_run: session_01XTbxEXTUo3xnEPt8fouucF
stamped_at: 2026-12-07T15:47:35Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-07-command-family-matching/comprehension.md
report_sha256 comprehension: 198febf047073cabd1bfda00232126c52e9cd2bed8cedd0553915808acbc3273
review adversarial: docs/designs/reviews/2026-12-07-command-family-matching/adversarial.md
report_sha256 adversarial: 1104bc0d853e90252fb88a00aefe88f87c18b5f9fa1c3e3bbc76eb6d9f2e8d43
review readiness: docs/designs/reviews/2026-12-07-command-family-matching/readiness.md
report_sha256 readiness: 432b3970748deb104e49677b504da508702daaf655ead1701fc2686b1860dfbe
-->
