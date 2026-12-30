# Read four more shell word forms the way bash does

## Problem

The security baseline (`scripts/security-baseline.js`) judges the words of a command. In four forms the parser still
reads different words from the ones bash builds, so a check can judge the wrong word and allow the command:

1. A brace list among the items of a `for` loop (`for f in a{b,c}; do ... "$f"`): the item is treated as unknown.
2. A brace list in an `export`, `local` or `readonly` assignment: bash expands it into several assignments and the last
   one wins. `prescanAssignments` stores the unexpanded text.
3. An unquoted substitution or variable that is empty (`$(echo) cmd`, `E=; $E cmd`): bash drops the word, so the next
   word is the command. The parser keeps an empty word as the command name.
4. A brace list written against a variable name (`$NAM{E,}`): bash expands braces first, so this reads `$NAME` and
   `$NAM`. The parser expands `$NAM` alone.

## Plan

All changes are in `scripts/security-baseline.js` and keep the first change's limits.

1. Empty words. The tokenizer remembers whether a word contained a quote or backslash. When a word ends empty without
   one, it is dropped. This applies only to command arguments: not to redirect targets, here-strings, CMD bodies, or
   the one-value parse in `prescanAssignments` (`ctx.noBrace`). `""`, `''`, `"$E"` stay as empty words.
2. Declared assignments. When `prescanAssignments` matched through `export`, `local` or `readonly`, the value is parsed
   as `NAME=value` with brace expansion on, and the last resulting `NAME=` word gives the value. An unreadable or
   over-limit expansion, or a dynamic word, leaves the variable unknown, as today.
3. Loop items. In `flattenCompounds`, a literal item whose only special characters are braces is expanded with the
   parser and its words are tried as loop values. Loop size limits must never make things worse than today: if the
   extra values would pass `MAX_LOOP_VALUES` or the script budget, the loop falls back to exactly the values it had
   before (the brace item unknown). Expanded words are written back single-quoted when they hold anything beyond path
   characters.
4. Variable names. When an unquoted `$name` is directly followed by a brace list or range in which an alternative starts
   with a letter, digit or underscore, the command cannot be read, so the baseline asks for approval
   (`tg-sec-parse-error`, catastrophic tier, like an over-limit expansion). `$FILE{,.bak}` and `$DIR{/a,/b}` do not
   extend the name and are unaffected.

## Alternatives

- Emulate bash's brace-then-parameter order for item 4: needs a second expansion pass over raw text for a form that is
  almost always a mistake. Asking is simpler.
- Ask on every brace in a loop or export: blocks everyday commands such as `for f in src/{a,b}.js`.

## Known limits

- `declare` and `typeset` with a brace value are not folded; the variable stays unknown, as today.
- zsh and `sh` differ (`sh` expands no braces); the parser follows bash and can ask or deny where they would not.
- Gate patterns in `config/gates/default.json` still match the command text as written.

## Detailed Implementation Plan

1. `parseShell`: add a `wordKept` flag, set where the tokenizer meets `\`, `'`, `"`, `$'` or `$"` (not a line
   continuation); in `pushWord`, return early (after resetting state) for an empty, unkept argument word.
2. `parseShell` `dollar()`: after an unbraced identifier outside double quotes, test the following brace text and set
   `cmd.braceName`; `reportBraceOverflow` adds the ask for it with its own message.
3. `prescanAssignments`: pass whether the match began with a declaring builtin to `take`.
4. `flattenCompounds`: keep each loop's previous values as `plain`; revert to them before any existing over-budget
   fallback runs.
5. Tests in `tests/security-baseline.test.js`: each form denies or asks on a dangerous string, and the everyday forms
   (`src/{a,b}.js` loop, `export PATH=$PATH:/opt/{a,b}`, `$FILE{,.bak}`, `"$DIR"/{a,b}`, `echo $(echo)`, `""`) stay
   allowed. Tests judge strings only; nothing is executed.

## Files

- `scripts/security-baseline.js`
- `tests/security-baseline.test.js`
- `.changeset/shell-word-forms.md`
