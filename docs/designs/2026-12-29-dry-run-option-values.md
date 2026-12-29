# Read option values the way the tools do before trusting a dry-run flag

## Problem

Before this change, ThumbGate let a delete command through when it carries a dry-run flag. It found that flag by looking for the word
anywhere in the command. Some options take the next word as their value, so the word can be present and still not be a
dry-run flag. `git clean` has one such option, `-e` (`--exclude`). `kubectl` has many, such as `-l`, `-n`, `--context`
and `-v`. In those cases the command really deletes, and ThumbGate should block it.

## Plan

Two checks look at these commands: the gate patterns in `config/gates/default.json` (copied for `git clean` into the
browser check in `public/js/connect-panel.js`) and the parser in `scripts/security-baseline.js`. Either one can block,
so each needs the same reading of option values. The gate pattern blocks every `kubectl delete`; the parser denies
some, asks for others and lets single pods through.

- `git clean` baseline (`scripts/security-baseline.js`): a small `cleanIsDryRun(rest)` walks the arguments. `-e`,
  `--exclude` and its abbreviations swallow the next word. In a short cluster, only letters before `e` count. Scanning
  stops at `--`. `--no-dry-run` (or an abbreviation starting `--no-d`) means not a dry run.
- `git clean` gate pattern (`config/gates/default.json`, mirrored in `public/js/connect-panel.js`): the exemption reads
  the arguments as tokens, where a value option consumes the following token.
- `kubectl delete` parser: `kubeIsDryRun(argv)` skips the word after a value option; the last `--dry-run` wins. In a
  short cluster only boolean letters (`A R h i`) may precede the value letter, so `-ndev` and `-oyaml` (value attached)
  swallow nothing.
- `kubectl delete` gate pattern: no exemption when the word before `--dry-run` is a value option (any amount of space or
  tab between them), when a backslash, quote or `$()` comes before the flag, or when the command also holds a
  `--dry-run` that is not plainly `client` or `server`.
- `aws s3 rm --dryrun` needs no change: the AWS CLI is built on argparse, which refuses to take another option as the
  value of `--exclude`, `--include` or `--profile` (the command fails and deletes nothing); an option with an optional
  value leaves `--dryrun` in force.

## Alternatives

- Drop the dry-run exemptions again: brings back the false blocks they were added to remove.
- Parse every command with each tool's full option table: large, and drifts with tool releases.

## Known limit

The kubectl list of value options is hand kept: an option missing from it, followed directly by `--dry-run=client`,
would be read as a dry run. The patterns also do not decode words split by quotes after the flag (for example
`--dry''-run=none`); that is deliberate obfuscation, which this exemption logic does not claim to catch.

## Files

- `scripts/security-baseline.js`
- `config/gates/default.json`
- `public/js/connect-panel.js`
- `tests/dry-run-gate-precision.test.js`
- `.changeset/dry-run-option-values.md`
