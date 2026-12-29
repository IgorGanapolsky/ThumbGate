---
"thumbgate": patch
---

Learned rules: one thumbs-down that lands on a plain file move (`cd`, `mkdir`, `mv`, `cp`, `ls`, `touch`, no dotfiles, system paths, force flags, pipes or substitutions) now makes a warning instead of the person's hard deny. Three repeats still block, and every other command keeps its one-thumb block.
