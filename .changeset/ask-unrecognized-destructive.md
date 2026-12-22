---
"thumbgate": patch
---

Ask a person before a delete or reset command that no specific rule recognises (`tg-sec-unrecognized-delete`), and before `truncate` or `find -delete` aimed at database files (`tg-sec-data-file-wipe`). Both only ask, never deny, and stay silent when another rule already judged the command.
