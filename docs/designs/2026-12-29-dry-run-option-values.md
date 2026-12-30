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
some, asks for others and lets pod deletes through outside production.
Below, "gate pattern" is the regular expression and its dry-run exemption, and "parser" is the security baseline.

- `git clean` baseline (`scripts/security-baseline.js`): a small `cleanIsDryRun(rest)` walks the arguments. `-e`,
  `--exclude` and its abbreviations swallow the next word. In a short cluster, only letters before `e` count. Scanning
  stops at `--`. Any `--no-dry-run` (or an abbreviation starting `--no-d`) means not a dry run, even if `-n` follows;
  this is stricter than git on purpose.
- `git clean` gate pattern (`config/gates/default.json`, mirrored in `public/js/connect-panel.js`): the exemption reads
  the arguments as tokens, where a value option consumes the following token. A token with a quote or `$` ends the exemption, so
  `-e '*.log' -n` stays blocked, as it did before. `#`, a backtick, parentheses or a redirect before the dry-run flag end it
  too. The pattern sees a `--no-d...` only up to the first `;`, `&`, `|` or newline; the parser is what denies one that
  comes after those.
- `kubectl delete` parser: `kubeIsDryRun(argv)` skips the word after a value option; the last `--dry-run` wins. In a
  short cluster only boolean letters (`A R h i`) may precede the value letter, so `-ndev` and `-oyaml` (value attached)
  swallow nothing.
- `kubectl delete` gate pattern: it exempts only a literal `--dry-run=client` or `--dry-run=server` (a bare
  `--dry-run` is a dry run to the parser but stays blocked here, as before). No exemption when the word before `--dry-run` is a value option (any amount of space or
  tab between them), when a backslash, quote, `$`, backtick, parenthesis, redirect, `#` or ` -- ` comes before the flag (ordinary
  cases such as `-n $NS` or a Windows path included), or when the command, outside a trailing comment, also holds a
  `--dry-run` that is not plainly `client` or `server`. A `#` counts as a comment only when no quote, backslash, `$`,
  backtick, parenthesis or redirect (`&>` included) comes before it; after one of those, every later mention in the whole command counts.
- In both the kubectl and aws gate patterns the dry-run flag must be on the same line as the command: a flag on the
  next line belongs to another command.
- `aws s3 rm --dryrun` needs no option-value change: the AWS CLI is built on argparse, which refuses to take another option as the
  value of `--exclude`, `--include` or `--profile` (the command fails and deletes nothing); an option with an optional
  value leaves `--dryrun` in force.

## Alternatives

- Drop the dry-run exemptions again: brings back the false blocks they were added to remove.
- Parse every command with each tool's full option table: large, and drifts with tool releases.

## Known limit

The kubectl value options are two hand-kept lists (gate pattern and parser): an option missing from either, followed directly by `--dry-run=client`,
would be read as a dry run. The patterns also do not decode words split by quotes after the flag (for example
`--dry''-run=none`); that is deliberate obfuscation, which this exemption logic does not claim to catch.

## Files

- `scripts/security-baseline.js`
- `config/gates/default.json`
- `public/js/connect-panel.js`
- `tests/dry-run-gate-precision.test.js`
- `.changeset/dry-run-option-values.md`

<!-- design-review
verdict: GO
doc_sha256: 12b85d4700fe0d952b1555526b5e3b9e6280549860ced1f1448fb16f1f70336d
author_run: session_01XTbxEaXdAce34qZ7tP48qQ
stamped_at: 2026-12-30T00:07:39Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-dry-run-option-values/comprehension.md
report_sha256 comprehension: 08cd940d1e02410b29c2d85c6af9a9f069aae9dc3f313d9181f56536dfee9bd3
review adversarial: docs/designs/reviews/2026-12-29-dry-run-option-values/adversarial.md
report_sha256 adversarial: 04e74a4b32fadf92b7abe9d8f2a8f8bc00ec674a7d9f49af6dd8488399039ec3
review readiness: docs/designs/reviews/2026-12-29-dry-run-option-values/readiness.md
report_sha256 readiness: 26e44da2a4c821b3676086c1a615815b9e70a716b57618310a8a41121d61f491
-->
