---
'thumbgate': patch
---

The Cursor plugin hooks no longer block work when ThumbGate is slow. They use the installed runtime first (npx only as a last resort, with --prefer-offline, so no npm registry check on every call), give each call a 4 second budget, and on no answer allow everything except catastrophic commands.
