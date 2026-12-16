---
"thumbgate": patch
---

Learned 👎 rules (#6342 remainder): a learned command now also matches its version-pinned form (npx prettier@latest, npx @scope/pkg@1.2.3), a flag and value given in another order when neither is paired with something else (prettier . --write), sed/perl --in-place for -i, and a learned delete through $PWD, ${PWD}, $(pwd) or $HOME. Pairs still stay paired (--env staging --source prod is not --env prod). Tokenizer version 7; older gates re-derive from their learned command.
