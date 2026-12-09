---
"thumbgate": patch
---

The claim gate now holds a report that a PR is done, approved or ready unless the same turn read that PR's review threads and policy checks (`gh pr view`, the pulls API, check runs). Any other tool call no longer covers it.
