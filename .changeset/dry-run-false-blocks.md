---
'thumbgate': patch
---

Stop blocking dry runs: `git clean -n`, `kubectl delete --dry-run=client|server` and `aws s3 rm --dryrun` are no longer denied. The real commands are still blocked.
