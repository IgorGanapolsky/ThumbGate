# Read brace expansions the way bash does

## Problem

The security baseline (`scripts/security-baseline.js`) splits a command into words and judges those words. Bash also
expands braces before a program sees its arguments: `a{b,c}d` becomes `abd acd`, and `f{1..3}` becomes `f1 f2 f3`.
The parser kept the unexpanded text, so its checks could judge a different word from the one the command receives, and
allow a command they are meant to stop.

## Plan

Expand once, in the parser (`parseShell`), so every baseline check sees the same words bash would pass on.

- The tokenizer marks each unquoted, unescaped `{`, `,`, `}` and `.` with a private stand-in character. Quoted, escaped
  and variable-supplied braces are never marked, so they stay literal, as in bash.
- When a word ends, `braceWords` expands the marked lists (nested ones too) and letter or number ranges, then restores
  the braces that did not form a list. `{a}` and `{}` stay literal. Empty results are dropped, as bash drops them.
- Leading assignments (`X={a,b} cmd`) and here-strings are not expanded. A redirect target is expanded, and used
  when it comes to one word, which is the only case bash runs.
- A `}` closes a list only after a top-level `,` or `..`, as in bash (`{x},y}` is `x}` and `y`).
- For the reader commands the credential read check lists (`cat`, `head`, `base64` and so on), a file read through
  `<` is now judged like a file argument.
- Limits: 1024 words from one word, 4096 words in one simple command, and 4 million characters of expansion work.
  The work budget is shared by every nested script in one evaluation, including a written `package.json` install
  script or git hook. Each `simpleCommands` call starts its own. Past a limit the word stays as written and the
  baseline asks for approval (`tg-sec-parse-error`, catastrophic tier, so warn mode still stops).
- A typed private-use stand-in character is replaced before parsing. CMD bodies are not expanded.

Commands given to `bash -c`, `eval` and substitutions are parsed by the same function, so they are covered.

## Alternatives

- Expand inside each path check: every check needs its own copy and quoting is already lost there.
- Ask on any brace: blocks everyday commands such as `mkdir -p src/{a,b}`.

## Known limits

- `sh` and PowerShell do not expand braces this way; the parser may read other words than they would.
- A quoted empty word inside a list (`{a,''}`) is dropped with the unquoted ones.
- The gate patterns in `config/gates/default.json` still match the command text as written. Gates in
  `scripts/gates-engine.js` that read parsed commands see the expanded words, without the limit warning.
- A legitimate command that expands past a limit now needs approval.
- A `<` on something other than the reader itself is not judged by the credential read check, as before: with no
  command (`$(< file)`), or on a group or subshell (`{ cat; } < file`, `(cat) < file`).

## Files

- `scripts/security-baseline.js`
- `tests/security-baseline.test.js`
- `.changeset/brace-read-paths.md`

<!-- design-review
verdict: GO
doc_sha256: b288384beffbdca2e44452c983ad73b52d37f5b7acd8777d50dea733fd51c2e8
author_run: session_01XTbxEaXdAce34qZ7tP48qQ
stamped_at: 2026-12-30T00:23:19Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-shell-word-expansion/comprehension.md
report_sha256 comprehension: 13eac6dc2fcb4d1493acfbacf078cdd19ec8ca7aff4ed4f79d33499af16f62c7
review adversarial: docs/designs/reviews/2026-12-29-shell-word-expansion/adversarial.md
report_sha256 adversarial: 2cd1b4fa043ee5dcc80411e8f96de710393c7aa8b23fd0c0783c670993afe83e
review readiness: docs/designs/reviews/2026-12-29-shell-word-expansion/readiness.md
report_sha256 readiness: e17a8ef5b5fd0ea630e682f25266c3b895fc6e7a6d8136b3d117ce2a1826ed95
-->
