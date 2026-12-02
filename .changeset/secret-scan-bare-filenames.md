---
"thumbgate": patch
---

Secret guard: a file named without a directory prefix (`cat id_rsa`, `head key.pem`, `cat config.js` after `cd` into its folder) is scanned like `cat ./id_rsa`. Bare operands were never treated as paths, so known secret filenames and secret-bearing files in the working directory were allowed.
