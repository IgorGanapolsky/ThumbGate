---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-11-shim-tarball-first-run.md
doc_sha256: e7da3ffb976373e687311b86de96964f38e9c7175d9d24c464beaa43191fe4ce
reviewer_run: a699cee1178260906
verdict: GO
blockers: 0
---

# Comprehension Goldfish review (revision 1 of the doc)

The reviewer read only the design doc. No Blockers. Verdict: GO.

Majors reported, and how each was resolved in later revisions:

1. "Hook" and "gate" undefined, stdout contract unstated. Resolved: a Terms paragraph defines hook, shim, runtime, channel and gate; stdout is kept clean (curl and npm output discarded, stdin closed).
2. Step 5 race handling unclear. Resolved: the Plan now describes the lock, the wait, the absent-path rename, and what the loser does.
3. Contradiction in the better-sqlite3 limit. Resolved: the shim now checks that the native module loads before moving anything into place and otherwise falls back to npx; the contradicting sentence was removed.
4. Runtime path layout undefined. Resolved: `<stage>/rt` is renamed to the runtime dir, so `node_modules/.bin/thumbgate` sits where the fast path expects it; shown by the clean-home run.
5. Verification claim not backed up. Resolved: the Verification section and test list now enumerate the tests and the real clean-home runs.

Nits (links for AGENT-3842 and channel-github, opt-out wording, `rd /s` jargon, the 30 second claim, .sha256 format, base URL override, npx URL integrity, same-origin hashes) were addressed in the Terms, Trust and Plan text.

Blockers: none. Verdict: GO
