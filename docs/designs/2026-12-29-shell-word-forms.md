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

Goal: these forms are denied or asked. Rule for every item: a reading that exists today is never removed or
reordered, so no command that is denied or asked today becomes allowed. Non-goal: a full emulation of bash.

## Plan

All changes are in `scripts/security-baseline.js`.

1. **Loop items.** `flattenCompounds` turns a loop into script texts, one per set of literal values (`texts`), which
   `analyzeCompounds` judges. An item made only of letters, digits, `@%+=:,./~_-` and braces, holding a brace list, is
   expanded with the existing `braceWords` (its own small work budget). Today's values, limits and texts are built
   exactly as now, with the item unknown. The expanded values are then used for additional texts (that loop takes the
   value, every other loop its first), at most 16 in total, returned as `extra` and judged after `texts` and `scripts`.
   If judging them runs past the read budget, the existing "needs a person" ask is added.
2. **Declared values.** `prescanAssignments` folds a constant by parsing the value as a word with brace expansion
   off. When the match came through `export`, `local` or `readonly` (including further `NAME=value` words after it),
   expansion is on. A list that yields several words leaves the variable unknown, so a recursive delete of it asks.
3. **Possibly empty command word.** In `analyzeShell`, when a command's first word is empty or entirely unknown, the
   words after it are also judged as a command of their own, on a copy of the context (`childCtx`, `checkArgv`). The
   original command is judged as before. No word is dropped.
4. **Variable names.** When an unquoted `$name` is directly followed by `{...}` holding `,` or `..`, the text up to
   the next space or operator is expanded (quotes removed). If any result starts with a letter, digit or underscore,
   or it cannot be expanded, the command cannot be read and the baseline asks (`tg-sec-parse-error`, the tier that
   warn mode does not silence). Not applied where bash expands no braces: leading assignments, here-strings, CMD bodies.
   `$FILE{,.bak}` and `$DIR{/a,/b}` do not extend the name.

## Alternatives

- Drop empty words as bash does: the parser's empty value is not always bash's (`${T:-60}` with `T` empty, or a
  variable appended to later), so dropping can remove a word that today's checks depend on.
- Put expanded values among a loop's ordinary values: they would consume the limits and could push out values that
  are judged today.
- Ask on every brace in a loop or export: blocks everyday commands such as `for f in src/{a,b}.js`.

## Risks

- Item 3 can ask or deny a command where the variable is never empty (`$TOOL rm -rf /`). The words would be dangerous
  as a command, so this is accepted.
- Item 2 keeps the one word of a list such as `{a,}`, where bash ends with an empty value: stricter than bash.

## Known limits

- A loop item with quotes, variables or globs beside the braces (`{a,$B}`, `{a,b}/*`) stays unknown, and the 16-value
  cap leaves later values of a longer list unread, as today.
- A variable written inside the list itself (`{$NA,}ME`) is not caught.
- `declare` and `typeset` values are unchanged.
- `sh` expands no braces; the parser follows bash.
- Gate patterns in `config/gates/default.json` still match the command text as written.

## Detailed Implementation Plan

1. `parseShell` `dollar()`: in the unquoted `$identifier` branch, unless `ctx.noBrace`, `ctx.cmdBody`, the word is a
   leading assignment or a here-string is pending, test the following text and set `cmd.braceName`.
   `reportBraceOverflow` (called for each command) also adds the ask for `braceName`, with its own message.
2. `prescanAssignments`: `take(name, value, declared)`; `declared` is true when the match starts with `export`,
   `local` or `readonly`; it sets `noBrace: !declared`.
3. `flattenCompounds`: record `more` on a loop; build `extra` after `choices`; `analyzeCompounds` iterates
   `[...texts, ...scripts, ...extra]`.
4. `analyzeShell`: after the existing `checkCommand`, strip leading words that are empty or only the unknown marker
   and call `checkArgv` on the rest with `childCtx(ctx)`.
5. Tests in `tests/security-baseline.test.js`, judging strings only: each form in Problem is denied or asked, plus
   `$NAM{,}E`, `$NAM{"",}E` and a second export word; `for f in {a,b,c} /etc; do rm -rf "$f"; done` stays denied; and
   these stay allowed: a `src/{a,b}.js` loop, `export PATH=$PATH:/opt/{a,b}`, `cp $FILE{,.bak}`, `mkdir -p
   "$DIR"/{a,b}`, `echo $(echo)`, `$EDITOR notes.txt`.

## Files

- `scripts/security-baseline.js`
- `tests/security-baseline.test.js`
- `.changeset/shell-word-forms.md`
