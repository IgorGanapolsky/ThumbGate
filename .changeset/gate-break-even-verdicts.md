---
'thumbgate': patch
---

`thumbgate effect` now says which blocking gates may cost more than they save. A gate with fewer than 5 blocks is called an early signal with no verdict. Past that, a gate that is overridden more often than its break-even rate (50% when a wrong allow and a wrong block cost the same) is flagged for review. Report only: no gate changes behavior.
