---
"thumbgate": patch
---

Extend the npm package-admin security gate to ask before `npm`/`pnpm token create|revoke` and Yarn Berry `yarn npm deprecate|unpublish|tag add|remove`, while keeping read-only forms and explicit local filesystem paths silent.
