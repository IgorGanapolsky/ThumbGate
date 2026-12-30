# Judge four more shell word forms

## Problem

The security baseline (`scripts/security-baseline.js`) splits a command into words and judges them: deny, ask a
person, or allow. In four forms it judges different words from the ones bash builds, and allows a dangerous command:

1. A brace list among the items of a `for` loop (`for f in a{b,c}; do ... "$f"`): the item is treated as unknown.
2. A brace list in an `export`, `local` or `readonly` value: the unexpanded text is stored as the variable's value.
3. A command whose first word is an expansion that may be empty (`$(echo) cmd`, `E=; $E cmd`, `$SUDO cmd`): bash
   drops an empty word, so the next word is the command. The parser judges only the empty or unknown first word.
4. A brace list written against a variable name (`$NAM{E,}`): bash expands braces first and reads `$NAME` and `$NAM`.

## Goals and non-goals

Goal: the examples above are denied or asked. Rule for every item: today's readings stay exactly as they are and new
readings are only added, so no command that is denied or asked today becomes allowed. Non-goal: emulating bash.

## Plan

All changes are in `scripts/security-baseline.js`.

1. **A second script for items 1 and 2.** A new function rewrites the command text the way bash expands it, in
   executable text only (`maskInertText` blanks quotes, comments and heredoc bodies first). In a `for NAME in ...`
   list, an item holding a brace list becomes its words (`a{b,c}` becomes `ab ac`). In `export`, `local` or
   `readonly`, `NAME=<list>` becomes `NAME=<last word>`, which is what bash leaves in the variable (`readonly` keeps
   the first, so it gets the first). Only items made of letters, digits, `@%+=:,./~_-` and braces are rewritten, with
   `braceWords` and its own work budget. If the text changed, it is analyzed once more, after the normal analysis has
   finished, in a fresh context with its own budgets; its findings are added to the first ones. The first analysis
   is not touched.
2. **Possibly empty command word (item 3).** In `analyzeShell`, when the first word of a command is empty or entirely
   unknown, one extra variant is judged: the same command with all such leading words removed. It keeps the
   redirects, heredoc, here-string, process substitutions, environment, per-word flags and the real pipeline
   neighbors, is run through `normalizeSimple` on a copy of the context, then `checkCommand`. The original is judged
   as before. It is skipped when the next word is `eval`, `source` or `.`, because `"$YQ" eval ...` is an everyday
   subcommand.
3. **Variable names (item 4).** When an unquoted `$name` is directly followed by `{`, the rest of that word is read
   from the `{`. If a `,` or `..` is present and any expansion of it (quotes removed) starts with a letter, digit or
   underscore, or the brace does not close within the word, the baseline asks (`tg-sec-parse-error`, the tier that
   warn mode does not silence). Not applied where bash expands no braces: leading assignments, here-strings, CMD
   bodies. `$FILE{,.bak}` and `$DIR{/a,/b}` do not extend the name.

## Alternatives

- Change the values inside the existing loop and assignment readers: an earlier draft did, and review showed it could
  remove a value that is denied today or use up limits before today's values were judged.
- Drop empty words as bash does: the parser's empty value is not always bash's, so dropping can lose a word today's
  checks depend on.
- Ask on every brace in a loop or export: blocks everyday commands such as `for f in src/{a,b}.js`.

## Risks

- Item 3 can ask or deny where the variable is never empty (`$TOOL rm -rf /`, `"$GIT" rm -r "$DIR"`). Those words
  would be dangerous as a command, so this is accepted.
- The second script doubles the work for commands with a brace loop or brace export. It is bounded by the same limits
  as the first.

## Known limits

- The second script is made from the top-level command only, not from a script inside `bash -c` or `eval`.
- Loop items with quotes, variables or globs beside the braces stay unknown. Loop size limits apply to the rewritten
  list as to any long list.
- A variable written inside the list itself (`{$NA,}ME`) is not caught.
- `declare` and `typeset` values are unchanged. `sh` expands no braces; the parser follows bash.
- Gate patterns in `config/gates/default.json` still match the command text as written.

## Detailed Implementation Plan

1. New `expandDeclaredLists(text)` returning the rewritten text; the caller of the top-level `analyzeShell` runs the
   second analysis when it differs.
2. `analyzeShell`: after the existing `checkCommand`, build the variant of item 2 from `n` by slicing `argv`, `dyn`,
   `quoted` and `wordVars` together.
3. `parseShell` `dollar()`: set `cmd.braceName`; `reportBraceOverflow` adds the ask with its own message.
4. Tests in `tests/security-baseline.test.js`, judging strings only. Denied or asked: each form in Problem;
   `export K=~/.ssh/id_{ed25519,rsa}; cat $K`; `export F=--{x,force}; git push $F origin main`; `curl u | $SUDO
   bash`; `$E bash <<< 'rm -rf ~'`; `echo 'rm -rf /' | $E sh`; `$NAM{,}E rm`; `$NAM{"",}E rm`. Still denied:
   `export D=/etc/{sudoers,x}; echo hi >> $D`. Allowed: a `src/{a,b}.js` loop, `export PATH=$PATH:/opt/{a,b}`,
   `cp $FILE{,.bak}`, `mkdir -p "$DIR"/{a,b}`, `echo $(echo)`, `$EDITOR notes.txt`, `"$YQ" eval ".a" f.yml`,
   `$SUDO "$@"`.

## Files

- `scripts/security-baseline.js`
- `tests/security-baseline.test.js`
- `.changeset/shell-word-forms.md`
