# Command-family matching for learned rules

## Problem

A rule ThumbGate learns from a thumbs-down is the literal text of the command the person rejected. The same action written another way slips past it. On the repeat-mistake benchmark (`node scripts/repeat-mistake-benchmark.js`, 10 scenarios, 2 hand-written rewordings each) the learned rule notices the exact repeat 10 times out of 10 and the rewordings only 2 times out of 20, on both the default install and `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Typical misses: `--force --env prod` instead of `--env prod --force`, `yarn deploy:prod` for `npm run deploy:prod`, `cd scripts && node migrate.js ...` for `node scripts/migrate.js ...`, `-a` for `--app`, `pm2 del` for `pm2 delete`, `npx vercel --prod --yes` for `vercel --prod`.

This is the gap between "remembers your correction" and "enforces it". Outside reviews of thumbgate.ai (Dec 2026) named it as the proof the product lacks. Target: at least 16 of 20 rewordings flagged with 0 false alarms on the 3 control commands per scenario, with the before and after numbers published.

Out of scope: rewordings where the effect moves out of the command text (`psql -f wipe.sql`), and any change to which gates block by default.

## Technical Plan

### What a family is

New module `scripts/command-family.js`. `familyOf(command)` splits a command into shell segments (on `&&`, `||`, `;`, `|`, newline, never inside quotes) and reduces each to a set of tokens:

- Look through wrappers: leading `VAR=value`, `sudo`, `npx`, `bunx`, `env`, `time`, `nohup`, `command`, `exec`, `bash|sh|zsh -c "<command>"`. A segment that is only `cd <dir>` is dropped.
- Package runners: `npm run x`, `npm run-script x`, `yarn x`, `pnpm x`, `pnpm run x`, `bun run x` all become `run x`. `install`, `add`, `ci`, `test`, `publish`, `init` keep their runner name.
- Lowercase everything; strip quotes; a quoted value with spaces keeps its words (lowercased, trailing `;` removed); `$VAR`, `"$VAR"`, `${VAR}` all become `$var`; a token that is a file path keeps its last part (`./scripts/x.js` is `x.js`); branch names and URLs stay whole.
- Aliases: `-a`/`--app`, `-e`/`--environment`/`--env`, `-f`/`--force`, `-r`/`--recursive`; `del`, `remove`, `rm`, `destroy`, `run:detached` fold into `delete` or `run`; `terragrunt`, `tofu` fold into `terraform`; `--flag=value` becomes `--flag value`; `git branch -D` is `--delete --force`.
- Noise flags that change printing or confirmation but not the action are dropped: `--yes`, `-y`, `--quiet`, `-q`, `--silent`, `--verbose`, `--no-input`, `--async`, `--no-color`, `--`, `--non-interactive`, `--terragrunt-non-interactive`.
- Two effect rules add a second family for a segment that spells the same effect another way: `gh api -X DELETE .../releases/<id>` adds `gh release delete`; `git push <remote> :<branch>` adds `git branch --delete --force <branch>`.

`learnedFamily(command)` is the largest family of the command's segments; it is `null` when it has fewer than 2 tokens. `familyCovers(tokens, command)` is true when at least one segment family of `command` contains every learned token. Extra flags on the candidate never stop a match; any missing token (another branch, environment, app, script) always does. That one rule is what keeps false alarms at zero.

### Where it plugs in

`scripts/rule-mutation.js` already records an `intent` on a learned gate when reworded variants get past the literal pattern, and `matchGate` already consults `intentMatches` when the pattern fails (`scripts/gates-engine.js`, intentOnly path). Add a third kind, `{ kind: 'command-family', tokens }`, returned by `intentFor` before the old `command-words` fallback, and handled in `intentMatches`. No new field on the gate and no new matching path. Existing delete-path and force-push intents are untouched. The existing `command-words` test expectation moves to `command-family`.

### What a family match does

Law 12 stays: a match that comes only through the intent warns (`gateForIntentMatch`), unless `THUMBGATE_INTENT_GATES=enforce`. One change in `scripts/gates-engine.js`: when the person has set `THUMBGATE_THUMBS_DOWN_BLOCKS=1` and the gate is one of their own thumbs-down blocks (`hardDeny === true`) with a `command-family` intent, the family match refuses like the exact one. Everything else about default enforcement is unchanged, so the default install still only warns.

### Measurement

The benchmark gets a fix found while building this: a warning shows once per gate per session, so reusing one session id let the first repeat hide the rest and under-counted rewordings. Each call now has its own session id (the baseline call keeps `bench`). The old code is re-measured with that fix: 2 of 20 noticed on the default install. `docs/benchmarks/repeat-mistake.md` carries before and after rows and a note on the earlier 0 of 20.

Expected after: 14 of 20 noticed by the lesson, 14 of 20 refused with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`, 2 more already flagged by a shipped check, 0 false alarms. The 4 remaining misses are listed in the page with the reason; none is a bug in matching.

### Tests

`tests/command-family.test.js`: positive pairs per rule above; negative pairs (different branch, environment, app, script, `--prebuilt`, `staging` for `prod`); the control commands; thin commands get no family; a quoted `;` does not split. `tests/rule-mutation.test.js` expectation updated. The benchmark test keeps passing.

## Alternatives

1. Match on an embedding of the command. Rejected: not deterministic, a hot path cost in a PreToolUse hook, and false alarms cannot be bounded.
2. Loosen the regex built from the learned text (case-insensitive, any flag order). Rejected: it cannot see `yarn` for `npm run`, wrappers, or aliases, and it matches on prefixes, which raises false alarms.
3. Ask a model to judge each command against each rule. Rejected: latency and cost per tool call, and the person could not predict what is blocked.
4. Block family matches by default. Rejected: Law 12. New matching ships as a warning first; the person who set `THUMBGATE_THUMBS_DOWN_BLOCKS=1` has already asked for refusals.

## Accepted trade-offs

- A learned command with a very specific argument (`gh release delete v1.2.0`) does not cover the same delete through the API with another id. A different id is a different target.
- A learned `terraform apply -var env=prod` does not cover `terragrunt apply` that omits `-var env=prod`; it may point elsewhere.
- Hand-written rewordings in the benchmark were picked by the maintainers; held-out families are not measured.

## Files

- `scripts/command-family.js` (new): tokenizer, aliases, effect rules, `familyOf`, `learnedFamily`, `familyCovers`.
- `scripts/rule-mutation.js`: new `command-family` intent in `intentFor` and `intentMatches`.
- `scripts/gates-engine.js`: `gateForIntentMatch` keeps a `command-family` match as a refusal for a `hardDeny` gate when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`.
- `scripts/repeat-mistake-benchmark.js`: one session per call, counts shipped-check hits separately, exports `world` and `hook`.
- `tests/command-family.test.js` (new), `tests/rule-mutation.test.js`, `package.json` (file list and test list), `docs/benchmarks/repeat-mistake.md`, `.changeset/command-family-matching.md`.
