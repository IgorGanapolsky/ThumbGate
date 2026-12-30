---
"thumbgate": patch
---

A deploy now fails loudly if the saved connector sign-ins are gone or the sign-in store is not durable afterwards, instead of leaving people signed out without notice. The public health page gains a yes/no `hasSignIns`.
