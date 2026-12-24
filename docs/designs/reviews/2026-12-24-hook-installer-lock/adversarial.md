---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-hook-installer-lock.md
doc_sha256: b8e361c714aa4e77e2ed4fe38b023541a5f129d0bbed87ee83176459ab11a01d
reviewer_run: ab6cb83c9cab28240
verdict: GO
blockers: 0
---

# Adversarial review

The reviewer was a general-purpose subagent given the `design_critic` persona, the feature spec standard, the document and the linked code. Verdict: GO, no Blocker.

What it confirmed: `strace` shows the lock opened with `O_WRONLY|O_CREAT|O_EXCL`; the stub `mkdir` test fails on the old shim and passes on the new one; the quoting in the template is right; folders from old shims behave as described; six hooks together gave 0 double installs in 25 clean rounds and in 40 rounds with a stale lock. What it could not check: bash 3.2, BSD `find`, WSL, uutils itself, and the measured figures, because no run was linked.

## Major

1. **The second lock does not give the stated guarantee.** It is itself expired without protection, and `find -exec rm` checks the age and then starts `rm`. With a stale lock, a stale second lock and six hooks: 0 of 120 double installs with the normal `rm`, 16 of 80 with a slow `rm` on the PATH; the old shim, which uses `rmdir`, 0 of 80. The old design has the same logical hole. Resolved: `find -delete` in one process, as the reviewer proposed (0 of 80 in its test); the remaining gap is a risk.
2. **The 10 minute risk is understated.** The three downloads can each retry for about 6 minutes, and `prebuild-install` has no limit. A live installer can lose its lock, and its cleanup then removes the next hook's lock. Resolved: goal and risk corrected; an owner mark or a refreshed lock is recorded as an accepted trade-off with the reason.
3. **Rollback is understated.** An old shim with a leftover lock file exits 2 at once and blocks the tool call, and never expires the file. Resolved: the lock has a new name, so an older shim does not meet it.

## Nit

4. "The other two" `mkdirSync` locks: there are more. Resolved: worded for all of them.
5. 300 clean rounds prove little at 1 in 400; run the old shim under the same load and link the runs. Resolved: today's shim failed 11 of 300 rounds with six hooks; runs linked.
6. WSL is a goal but untested. Resolved: listed as a risk.
7. noclobber refuses only regular files. Resolved: one sentence under Risks.
8. The `node` alternative is rejected on weak grounds. Resolved: the timing reason is dropped.
9. The older design still calls the `mkdir` lock atomic. Resolved here: this document says that it replaces that sentence. The older document has a review stamp and is not edited.
