---
'thumbgate': minor
---

A learned rule now also catches the same command written another way: flag order, `yarn x` for `npm run x`, `cd dir && node f.js`, `npx` and `sudo` wrappers, quoting and case, `-a` for `--app`, `del` for `delete`. A match needs every token of the learned command, so a different branch or environment never matches. On the repeat-mistake benchmark, rewordings noticed went from 2/20 to 14/20 with 0 false alarms; they still warn unless `THUMBGATE_THUMBS_DOWN_BLOCKS=1`.
