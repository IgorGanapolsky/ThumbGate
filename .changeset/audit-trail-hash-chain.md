---
"thumbgate": minor
---

The audit log is now a hash chain: every new line in audit-trail.jsonl carries prevHash and entryHash. `thumbgate audit-verify` re-walks it and exits 1 if a line was edited, deleted, inserted or reordered. Honest limits: truncating the end of the file, or rewriting the whole file with a fresh valid chain, is not detected. Lines written before this version are skipped as legacy.
