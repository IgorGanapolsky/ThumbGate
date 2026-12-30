# Read brace expansions the way bash does

## Problem

The security baseline (`scripts/security-baseline.js`) splits a command into words and judges those words. Bash also
expands braces before a program sees its arguments: `a{b,c}d` becomes `abd acd`, and `f{1..3}` becomes `f1 f2 f3`.
The parser kept the unexpanded text, so its checks could judge a different word from the one the command receives, and
allow a command they are meant to stop.

## Plan

Expand once, in the parser (`parseShell`, which the baseline and `simpleCommands` share), when it reads a word. The
scope is brace text written directly in a word of a simple command; it is not a full emulation of bash.

- The tokenizer marks each unquoted, unescaped `{`, `,`, `}` and `.` with a private stand-in character. Quoted, escaped
  and variable-supplied braces are never marked, so they stay literal, as in bash.
- When a word ends, `braceWords` expands the marked lists (nested ones too) and letter or number ranges, then restores
  the braces that did not form a list. `{a}` and `{}` stay literal. A range needs endpoints written literally, without
  quotes or variables (`{'1'..3}` and `{1..$N}` stay as text), as in bash.
- Empty results of a brace expansion are dropped unless a quote or backslash after the word's first `{` produced that result. Text from a
  substitution or variable never counts as quoting. Words without braces are handled as before.
- Leading assignments (`X={a,b} cmd`) and here-strings are not expanded. A redirect target is expanded, and used
  when it comes to one word, which is the only case bash runs.
- A `}` closes a list only after a top-level `,` or `..`, as in bash (`{x},y}` is `x}` and `y`).
- For the reader commands the credential read check lists (`cat`, `head`, `base64` and so on), a file read through
  `<` is now judged like a file argument.
- Limits: 1024 words from one word, 4096 words in one simple command, and 4 million characters of expansion work.
  The work budget is shared by every nested script in one evaluation, including a written `package.json` install
  script or git hook. Each `simpleCommands` call starts its own. Past a limit the word stays as written and the
  baseline asks for approval (`tg-sec-parse-error`, catastrophic tier, so warn mode and the hotfix bypass still stop).
- A typed private-use stand-in character is replaced before parsing. CMD bodies are not expanded. A range whose
  numbers are too large to count exactly is treated as past a limit. Checks that judge one target at a time judge each
  distinct target once, so repeated expansions stay small in memory.

Commands given to `bash -c`, `eval` and substitutions are parsed by the same function, so they are covered.

## Alternatives

- Expand inside each path check: every check needs its own copy and quoting is already lost there.
- Ask on any brace: blocks everyday commands such as `mkdir -p src/{a,b}`.

## Known limits

- A word without braces that an empty substitution produced (`$(echo) cmd`) is still read as an empty word, as
  before this change. It is separate work.
- Braces that interact with other shell features (loop lists, names of variables and the like) are outside this
  change and are judged as before.
- `sh` and PowerShell do not expand braces this way. The parser judges the expanded words, which can ask or deny
  where those shells would have passed the braces through as text.
- A quoted empty word written before the braces (`''{a,}`): bash keeps an empty argument, the parser drops it.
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
doc_sha256: fe4ca0fdf97bee485aef558a7a8bed80fcad258f0bde08f10a4417b86ef00a63
author_run: session_01XTbxEaXdAce34qZ7tP48qQ
stamped_at: 2026-12-30T00:44:04Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-shell-word-expansion/comprehension.md
report_sha256 comprehension: 3c752f0a94d84afd503f8436923ca4236fc287d7b3d91d2cbdc3f48f1bae022e
review adversarial: docs/designs/reviews/2026-12-29-shell-word-expansion/adversarial.md
report_sha256 adversarial: 6f46509c75a0899cf0ed324cc3e27f2f3ec54390b7a5aa7a638ff4e904cc8707
review readiness: docs/designs/reviews/2026-12-29-shell-word-expansion/readiness.md
report_sha256 readiness: 0b7c99de990a7225a67b525d5bb38008f2b2c6944529a1dc5990d16e14f0f338
-->
