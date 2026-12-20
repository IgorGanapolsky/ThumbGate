---
"thumbgate": patch
---

Security baseline: deny the SANDWORM_MODE home-directory shred dead switch (`find ~ ... | xargs shred`), deny `pull_request_target` workflows that check out and run pull request head code, and ask when written code or dependency files import a look-alike package such as `pandas2` (CrowdStrike Cyber Superintelligence Lab research).
